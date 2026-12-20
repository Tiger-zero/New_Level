import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, lstat, mkdir, mkdtemp, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fail, uuid } from './db.mjs'

const assetRoot = path.resolve(process.env.ASSET_DIR || '/data/assets')
const backupRoot = path.resolve(process.env.BACKUP_DIR || '/backups')
const shaPattern = /^[0-9a-f]{64}$/
const idPattern = /^[0-9a-zA-Z][0-9a-zA-Z_-]{1,127}$/

export function checkBackupId(id) {
  if (typeof id !== 'string' || !idPattern.test(id)) throw fail(400,'请提供完整备份目录名')
}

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
  if (typeof hash !== 'string' || !shaPattern.test(hash)) throw new Error('附件哈希格式错误')
  return path.join(root, hash.slice(0, 2), hash.slice(2))
}

async function checkFile(file) {
  const info = await lstat(file)
  if (!info.isFile()) throw new Error('备份文件类型错误')
  return info
}
async function checkDir(dir) {
  const info = await lstat(dir)
  if (!info.isDirectory()) throw new Error('备份目录无效')
  return info
}

async function checkedCopy(source, target, hash, size) {
  await checkDir(path.dirname(source))
  await checkFile(source)
  await mkdir(path.dirname(target), { recursive: true })
  await copyFile(source, target)
  if ((await checkFile(target)).size !== Number(size) || await digest(target) !== hash)
    throw new Error('附件完整性检查失败')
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

// Only publish a complete, fsynced directory. The caller owns the maintenance lock.
export async function createPackage(client, id, instanceId, automatic) {
  checkBackupId(id)
  await mkdir(backupRoot, { recursive:true })
  await checkDir(backupRoot)
  const staged = await mkdtemp(path.join(backupRoot, '.incomplete-'))
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
    const snapshot = (await client.query('SELECT pg_export_snapshot() AS id')).rows[0].id
    const archive = path.join(staged, 'database.dump')
    // Sessions are specific to the live site. Keep the table, never the logins.
    await pgCommand('pg_dump', ['--format=custom', '--no-owner', '--no-acl',
      '--exclude-table-data=public.auth_sessions', '--snapshot', snapshot, '--file', archive])
    const assets = await listAssets(client)
    if (assets.length) await checkDir(assetRoot)
    for (const {sha256,size} of assets)
      await checkedCopy(blob(assetRoot,sha256), blob(path.join(staged,'assets'),sha256), sha256, size)
    const manifest = {format:2,id,createdAt:new Date().toISOString(),instanceId,automatic,databaseSha256:await digest(archive),assets}
    const file = path.join(staged,'manifest.json')
    await writeFile(file, JSON.stringify(manifest,null,2)+'\n', {mode:0o600})
    const hash = await digest(file)
    await writeFile(path.join(staged,'manifest.sha256'),hash+'\n',{mode:0o600})
    await syncPath(archive)
    if (assets.length) await syncPath(path.join(staged,'assets'))
    await syncPath(file)
    await syncPath(path.join(staged,'manifest.sha256'))
    await syncPath(staged)
    await client.query('COMMIT')
    await rename(staged,path.join(backupRoot,id))
    await syncPath(backupRoot)
    return hash
  } catch (error) {
    await client.query('ROLLBACK').catch(()=>{})
    throw error
  } finally {
    await rm(staged,{recursive:true,force:true})
  }
}

async function inspect(id) {
  checkBackupId(id)
  const dir = path.join(backupRoot,id)
  let info
  try {
    await checkDir(backupRoot)
    info = await checkDir(dir)
  } catch (err) {
    if (err.code === 'ENOENT') throw fail(404,'备份不存在')
    throw fail(422,'备份目录无效')
  }
  const file = path.join(dir,'manifest.json')
  await checkFile(file)
  const raw = await readFile(file)
  const hash = createHash('sha256').update(raw).digest('hex')
  const manifest = JSON.parse(raw)
  if (![1,2].includes(manifest.format) || manifest.id !== id || !Array.isArray(manifest.assets) ||
      typeof manifest.databaseSha256 !== 'string' || !shaPattern.test(manifest.databaseSha256))
    throw new Error('备份清单无效')
  if (manifest.format === 2) {
    const checksum = path.join(dir,'manifest.sha256')
    await checkFile(checksum)
    if ((await readFile(checksum,'utf8')).trim() !== hash || typeof manifest.automatic !== 'boolean' ||
        typeof manifest.instanceId !== 'string' || !uuid.test(manifest.instanceId) ||
        new Date(manifest.createdAt).toISOString() !== manifest.createdAt)
      throw new Error('备份清单校验失败')
  }
  const archive = path.join(dir,'database.dump')
  let bytes = (await checkFile(archive)).size
  const seen = new Set()
  for (const {sha256,size} of manifest.assets) {
    if (typeof sha256 !== 'string' || !shaPattern.test(sha256) || seen.has(sha256) ||
        !['string','number'].includes(typeof size) || !/^[0-9]+$/.test(size) ||
        !Number.isSafeInteger(Number(size))) throw new Error('附件清单无效')
    seen.add(sha256)
    bytes += Number(size)
  }
  const createdAt = manifest.format === 2 ? manifest.createdAt : info.mtime.toISOString()
  const item = {id,createdAt,automatic:manifest.format === 2 && manifest.automatic,bytes,assets:seen.size}
  return {dir,archive,manifest,hash,item}
}

export async function listPackages() {
  const items = []
  try { await checkDir(backupRoot) } catch (err) {
    if (err.code === 'ENOENT') return items
    throw err
  }
  for (const entry of await readdir(backupRoot,{withFileTypes:true})) {
    if (!entry.isDirectory() || !idPattern.test(entry.name)) continue
    try { items.push((await inspect(entry.name)).item) }
    catch { /* Unknown or incomplete directories are never published as valid packages. */ }
  }
  return items.sort((a,b)=>b.createdAt.localeCompare(a.createdAt))
}

export async function verifyPackage(id, expectedHash) {
  try {
    const data = await inspect(id)
    const {manifest,dir,archive,hash} = data
    if ((expectedHash && hash !== expectedHash) || await digest(archive) !== manifest.databaseSha256)
      throw new Error('数据库或清单校验失败')
    const root = path.join(dir,'assets')
    if (manifest.assets.length) await checkDir(root)
    for (const {sha256,size} of manifest.assets) {
      const file = blob(root,sha256)
      await checkDir(path.dirname(file))
      if ((await checkFile(file)).size !== Number(size) || await digest(file) !== sha256)
        throw new Error('附件校验失败')
    }
    return data
  } catch (err) {
    if (err.statusCode) throw err
    throw fail(422,'备份清单、数据库或附件校验失败')
  }
}

// Refuse even valid packages if the directory contains unrelated files. Move an
// expired package out of the public namespace before removing its contents.
export async function removeExpiredPackage(id, instanceId, expectedHash) {
  const {dir,manifest} = await verifyPackage(id,expectedHash)
  if (manifest.format !== 2 || manifest.instanceId !== instanceId || !manifest.automatic)
    throw new Error('备份来源不符')
  const expected = new Set(['database.dump','manifest.json','manifest.sha256'])
  for (const {sha256} of manifest.assets) {
    expected.add('assets')
    expected.add('assets/'+sha256.slice(0,2))
    expected.add(blob('assets',sha256))
  }
  const actual = await readdir(dir,{recursive:true,withFileTypes:true})
  for (const entry of actual) {
    const relative = path.relative(dir,path.join(entry.parentPath,entry.name))
    if (entry.isSymbolicLink() || !expected.delete(relative)) throw new Error('备份目录含未知文件')
  }
  if (expected.size) throw new Error('备份目录不完整')
  const retired = path.join(backupRoot,'.expired-'+randomUUID())
  await rename(dir,retired)
  await rm(retired,{recursive:true})
  await syncPath(backupRoot)
}

async function databaseEmpty(client) {
  const objects = await client.query(`
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname NOT IN ('information_schema', 'pg_catalog') AND n.nspname NOT LIKE 'pg_%' LIMIT 1
  `)
  return objects.rowCount === 0
}

export async function restore(client, id) {
  const {dir:source,archive,manifest} = await verifyPackage(id)
  if (!await databaseEmpty(client)) throw new Error('目标数据库非空，请使用全新的数据库卷')
  await mkdir(assetRoot, { recursive: true })
  await checkDir(assetRoot)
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
    await syncPath(assetRoot)
    // pg_restore commits on its own connection. Persist a startup barrier first,
    // so a crash after that commit cannot reactivate old sessions or the source
    // instance ID. An empty schema allows retry if the import rolled back.
    await client.query('CREATE SCHEMA IF NOT EXISTS jiance_restore_in_progress')
    importStarted = true
    await pgCommand('pg_restore', ['--single-transaction', '--exit-on-error', '--no-owner', '--no-acl', archive])
    committed = true
    const restoredAssets = await listAssets(client)
    if (JSON.stringify(restoredAssets) !== JSON.stringify(manifest.assets)) {
      throw new Error('恢复库的附件清单不一致，保留现场，请勿启动此目标实例')
    }
    await client.query('BEGIN')
    try {
      // Older archives include active logins. Earlier schemas may predate
      // sessions or backup settings and will receive those tables at startup.
      const {rows:[tables]} = await client.query(`SELECT
        to_regclass('public.auth_sessions') AS sessions,
        to_regclass('public.backup_settings') AS settings`)
      if (tables.sessions) await client.query('TRUNCATE TABLE public.auth_sessions')
      if (tables.settings) {
        const result = await client.query(`UPDATE public.backup_settings
          SET instance_id=gen_random_uuid(),enabled=false,attempted_on=NULL`)
        if (result.rowCount !== 1) throw new Error('恢复库的备份设置不完整')
      }
      await client.query('DROP SCHEMA jiance_restore_in_progress')
      await client.query('COMMIT')
    } catch (err) {
      await client.query('ROLLBACK').catch(()=>{})
      throw err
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
