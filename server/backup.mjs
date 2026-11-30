// Offline administrator commands. Every application writer takes the shared
// counterpart of this advisory lock before mutating either SQL or attachments.
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, mkdir, mkdtemp, open, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import pg from 'pg'

const assetRoot = path.resolve(process.env.ASSET_DIR || '/data/assets')
const backupRoot = path.resolve(process.env.BACKUP_DIR || '/backups')
const shaPattern = /^[0-9a-f]{64}$/
const maintenanceLock = 792614

async function digest(file) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

async function syncPath(file) {
  const handle = await open(file, 'r')
  try { await handle.sync() } finally { await handle.close() }
}

function blob(root, hash) {
  if (!shaPattern.test(hash)) throw new Error('附件哈希格式错误')
  return path.join(root, hash.slice(0, 2), hash.slice(2))
}

async function checkedCopy(source, target, hash, size) {
  await mkdir(path.dirname(target), { recursive: true })
  await copyFile(source, target)
  if ((await stat(target)).size !== Number(size) || await digest(target) !== hash) {
    throw new Error(`附件完整性检查失败 ${hash}`)
  }
  await syncPath(target)
  await syncPath(path.dirname(target))
}

async function pgCommand(program, args) {
  const url = new URL(process.env.DATABASE_URL)
  const password = decodeURIComponent(url.password)
  url.password = ''
  const child = spawn(program, [...args, '--dbname', url.href], {
    stdio: ['ignore', 'inherit', 'inherit'],
    env: { ...process.env, PGPASSWORD: password }
  })
  await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (status, signal) => {
      if (status === 0) resolve()
      else reject(new Error(`${program} 失败 ${signal || status}`))
    })
  })
}

async function listAssets(client) {
  return (await client.query('SELECT DISTINCT sha256, size FROM assets ORDER BY sha256, size')).rows
}

async function backup(client) {
  await mkdir(backupRoot, { recursive: true })
  const staged = await mkdtemp(path.join(backupRoot, '.incomplete-'))
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
    const snapshot = (await client.query('SELECT pg_export_snapshot() AS id')).rows[0].id
    const archive = path.join(staged, 'database.dump')
    await pgCommand('pg_dump', ['--format=custom', '--no-owner', '--no-acl', '--snapshot', snapshot, '--file', archive])
    const assets = await listAssets(client)
    for (const { sha256, size } of assets) {
      await checkedCopy(blob(assetRoot, sha256), blob(path.join(staged, 'assets'), sha256), sha256, size)
    }
    const id = new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID().slice(0, 8)
    const manifest = { format: 1, id, databaseSha256: await digest(archive), assets }
    await writeFile(path.join(staged, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 })
    await syncPath(archive)
    if (assets.length) await syncPath(path.join(staged, 'assets'))
    await syncPath(path.join(staged, 'manifest.json'))
    await syncPath(staged)
    await client.query('COMMIT')
    await rename(staged, path.join(backupRoot, id))
    await syncPath(backupRoot)
    console.log(id)
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    await rm(staged, { recursive: true, force: true })
  }
}

function backupPath(id) {
  if (!id || !/^[a-zA-Z0-9][0-9A-Za-z_-]+$/.test(id)) throw new Error('请提供完整备份目录名')
  return path.join(backupRoot, id)
}

async function databaseEmpty(client) {
  const objects = await client.query(`
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname NOT IN ('information_schema', 'pg_catalog') AND n.nspname NOT LIKE 'pg_%' LIMIT 1
  `)
  return objects.rowCount === 0
}

async function restore(client, id) {
  const source = backupPath(id)
  const manifest = JSON.parse(await readFile(path.join(source, 'manifest.json'), 'utf8'))
  const archive = path.join(source, 'database.dump')
  if (manifest.format !== 1 || manifest.id !== id || !Array.isArray(manifest.assets)
      || await digest(archive) !== manifest.databaseSha256) throw new Error('备份清单或数据库哈希无效')
  if (!await databaseEmpty(client)) throw new Error('目标数据库非空，请使用全新的数据库卷')
  await mkdir(assetRoot, { recursive: true })
  if ((await readdir(assetRoot)).length) throw new Error('目标附件目录非空，请使用全新的附件卷')
  const staged = await mkdtemp(path.join(assetRoot, '.restore-'))
  const published = []
  let importStarted = false
  let committed = false
  try {
    for (const { sha256, size } of manifest.assets) {
      await checkedCopy(blob(path.join(source, 'assets'), sha256), blob(staged, sha256), sha256, size)
    }
    for (const prefix of await readdir(staged)) {
      const final = path.join(assetRoot, prefix)
      await rename(path.join(staged, prefix), final)
      published.push(final)
    }
    // Asset files are ready before the database becomes visible. Failed SQL
    // restores roll back in one transaction. The target app must remain stopped.
    await syncPath(assetRoot)
    importStarted = true
    await pgCommand('pg_restore', ['--single-transaction', '--exit-on-error', '--no-owner', '--no-acl', archive])
    committed = true
    const restoredAssets = await listAssets(client)
    if (JSON.stringify(restoredAssets) !== JSON.stringify(manifest.assets)) {
      throw new Error('恢复库的附件清单不一致，保留现场，请勿启动此目标实例')
    }
    console.log(`已恢复 ${id}（${restoredAssets.length} 个独立附件文件）`)
  } finally {
    // A lost connection may hide a successful SQL commit. Only remove files
    // if import never started, or SQL proves the target is still empty.
    if (!committed && (!importStarted || await databaseEmpty(client).catch(() => false))) {
      for (const target of published) await rm(target, { recursive: true, force: true })
    }
    await rm(staged, { recursive: true, force: true })
  }
}

const [command, id] = process.argv.slice(2)
if (!['backup', 'restore'].includes(command)) {
  console.error('用法：node server/backup.mjs backup | restore <备份目录名>')
  process.exitCode = 2
} else {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL })
  try {
    await client.connect()
    await client.query('SELECT pg_advisory_lock($1)', [maintenanceLock])
    if (command === 'backup') await backup(client)
    else await restore(client, id)
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  } finally {
    // Releasing the connection also leaves maintenance mode on every error.
    await client.end()
  }
}
