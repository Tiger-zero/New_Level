import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import pg from 'pg'
import Fastify from 'fastify'

// Exit in a separate application process so neither catch nor finally can
// record an error. Run a real pg_dump, truncating its output in the second case.
function interrupt(phase) {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { syncBuiltinESMExports } from 'node:module'
    import cp from 'node:child_process'
    import fs from 'node:fs/promises'
    import { writeFileSync } from 'node:fs'
    const phase = process.argv[1]
    const { spawn } = cp, { rename } = fs
    cp.spawn = (command, args, options) => {
      if (command !== 'pg_dump') throw new Error(command)
      if (phase === 'before') process.exit(70)
      if (phase === 'during') {
        const [,archive] = args.splice(args.indexOf('--file'),2)
        const dump = spawn(command,args,{...options,stdio:['ignore','pipe','inherit']})
        dump.stdout.once('data',chunk => {
          writeFileSync(archive,chunk.subarray(0,5))
          process.exit(70)
        })
        return dump
      }
      return spawn(command,args,options)
    }
    fs.rename = async (from,to) => {
      await rename(from,to)
      if (phase === 'published') process.exit(70)
    }
    syncBuiltinESMExports()
    const {runDueBackup} = await import('./server/backups.mjs')
    await runDueBackup()
  `, phase], {encoding:'utf8',timeout:20_000})
  assert.equal(result.status,70,result.stderr || result.error?.message)
}

test('interrupted scheduled backups', {skip: !process.env.TEST_DATABASE_URL && 'set TEST_DATABASE_URL'}, async t => {
  const admin = new pg.Client({connectionString:process.env.TEST_DATABASE_URL})
  await admin.connect()
  const major = Math.floor(Number((await admin.query('SHOW server_version_num')).rows[0].server_version_num)/10000)
  const {stdout} = spawnSync('pg_dump',['--version'],{encoding:'utf8'})
  if (Number(stdout?.match(/PostgreSQL\) (\d+)/)?.[1]) !== major) {
    await admin.end()
    return t.skip('install matching pg_dump')
  }
  const root = await mkdtemp(join(tmpdir(),'new-level-interrupt-'))
  const name = 'interrupt_'+randomUUID().replaceAll('-','')
  await admin.query('CREATE DATABASE '+name)
  const uri = new URL(process.env.TEST_DATABASE_URL)
  uri.pathname = '/'+name
  process.env.DATABASE_URL = uri.href
  process.env.BACKUP_DIR = join(root,'backups')
  process.env.ASSET_DIR = join(root,'assets')
  const {pool,migrate} = await import('../server/db.mjs')
  const {backupSession,registerBackups,runDueBackup} = await import('../server/backups.mjs')
  const app = Fastify()
  t.after(async () => {
    await app.close()
    await pool.end()
    try { await admin.query('DROP DATABASE '+name) }
    finally { await admin.end(); await rm(root,{recursive:true,force:true}) }
  })
  await migrate()
  const {rows:[owner]} = await pool.query("INSERT INTO users(username,password_hash) VALUES ('owner','test') RETURNING id")
  app.addHook('onRequest',async req => { req.user = owner })
  registerBackups(app)
  async function api(method='GET',path='/status') {
    const res = await app.inject({method,url:'/api/backups'+path})
    assert.equal(res.statusCode,200,res.body)
    return res.json()
  }
  const nextDay = () => pool.query("UPDATE backup_settings SET attempted_on=NULL,enabled=true,scheduled_time='00:00'")
  const claimed = async () => (await pool.query(
    'SELECT attempted_on=(now() AT TIME ZONE time_zone)::date AS claimed FROM backup_settings'
  )).rows[0].claimed
  await nextDay()
  const old = await runDueBackup()
  await pool.query("UPDATE backup_runs SET finished_at=now()-interval '8 days' WHERE id=$1",[old.id])

  await t.test('a failed journal insert rolls back the date claim',async () => {
    await nextDay()
    await pool.query('ALTER TABLE backup_runs ADD CONSTRAINT reject_running CHECK (finished_at IS NOT NULL)')
    await assert.rejects(runDueBackup(),{code:'23514'})
    assert.equal(await claimed(),null)
    await pool.query('ALTER TABLE backup_runs DROP CONSTRAINT reject_running')
  })

  for (const phase of ['before','during','published']) {
    const point = phase === 'published' ? 'after directory publication' : phase+' pg_dump'
    await t.test('process exits '+point,async () => {
      await nextDay()
      interrupt(phase)
      await pool.query('SELECT pg_advisory_xact_lock(792616)') // wait for exited connection to close
      assert.equal(await claimed(),true)
      const {rows:[run]} = await pool.query('SELECT id FROM backup_runs WHERE finished_at IS NULL')
      assert(run)
      await backupSession(async () => {
        assert.equal(await runDueBackup(),undefined)
        assert.equal((await api()).last.running,true,'another worker still holds the lock')
      })
      if (phase === 'during') await pool.query('UPDATE backup_settings SET enabled=false')
      await Promise.all([runDueBackup(),runDueBackup()])
      const {last,items} = await api('GET','')
      assert.equal(last.running,false)
      assert.equal(last.ok,phase==='published')
      assert.match(last.message,/中断/)
      assert.deepEqual((await api()).last,last)
      assert(items.some(item=>item.id===old.id),'recovery must not trigger expiry')
      assert.equal(items.some(item=>item.id===run.id),last.ok)
      assert.equal(await runDueBackup(),undefined)
      assert.deepEqual((await api()).last,last,'repeated ticks must not rerun or overwrite the result')
      if (last.ok) {
        assert.equal(last.id,run.id)
        assert.equal((await api('POST','/'+run.id+'/verify')).id,run.id)
      } else {
        assert.match(last.message,/立即备份/)
        const manual = await api('POST','')
        assert.equal((await api()).last.id,manual.id)
        assert.equal(await claimed(),true)
      }
    })
  }
  await nextDay()
  const result = await runDueBackup()
  assert.equal((await api()).last.id,result.id)
  assert(!(await readdir(process.env.BACKUP_DIR)).includes(old.id))
  assert.equal((await pool.query('SELECT 1 FROM backup_runs WHERE expired_at IS NOT NULL')).rowCount,1)
})
