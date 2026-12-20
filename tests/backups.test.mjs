import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFile, spawnSync } from 'node:child_process'
import { promisify } from 'node:util'
import pg from 'pg'
import Fastify from 'fastify'

test('whole-site backups', {skip: !process.env.TEST_DATABASE_URL && 'set TEST_DATABASE_URL for PostgreSQL integration tests'}, async t => {
  const root = await mkdtemp(join(tmpdir(),'new-level-backups-'))
  const backups = process.env.BACKUP_DIR = join(root,'backups')
  const assets = process.env.ASSET_DIR = join(root,'assets')
  const admin = new pg.Client({connectionString:process.env.TEST_DATABASE_URL})
  await admin.connect()
  const databases = []
  async function emptyDatabase() {
    const name = 'backup_test_'+randomUUID().replaceAll('-','')
    await admin.query('CREATE DATABASE '+name)
    databases.push(name)
    const uri = new URL(process.env.TEST_DATABASE_URL)
    uri.pathname = '/'+name
    return uri.href
  }
  process.env.DATABASE_URL = await emptyDatabase()
  const {pool,migrate} = await import('../server/db.mjs')
  const {registerBackups,startBackups,runDueBackup,backupSession} = await import('../server/backups.mjs')
  const app = Fastify()
  t.after(async () => {
    await app.close()
    await pool.end()
    try { for (const name of databases) await admin.query('DROP DATABASE '+name) }
    finally { await admin.end(); await rm(root,{recursive:true,force:true}) }
  })
  await migrate()
  const add = async name => (await pool.query("INSERT INTO users(username,password_hash) VALUES ($1,'test') RETURNING id",[name])).rows[0].id
  const owner = await add('first'), other = await add('second')
  app.addHook('onRequest',async req => { req.user={id:req.headers.actor} })
  registerBackups(app)
  startBackups(app)
  async function api(method='GET',path='',payload,status=200,actor=owner) {
    const res = await app.inject({method,url:'/api/backups'+path,payload,headers:{actor}})
    assert.equal(res.statusCode,status,res.body)
    return res.json()
  }
  const policy = {enabled:false,time:'03:00',timeZone:'Asia/Shanghai',keepDays:7}
  const schedule = {...policy,enabled:true,time:'00:00',timeZone:'UTC'}
  const verify = (id,status)=>api('POST','/'+id+'/verify',undefined,status)
  const last = async ()=>(await api('GET','/status')).last
  const cli = (args,env={})=>promisify(execFile)(process.execPath,['server/backup.mjs',...args],{env:{...process.env,...env}})

  await t.test('permissions, validation and mutual exclusion',async()=>{
    assert.deepEqual(await api(),{policy,items:[],last:null})
    for (const [method,path] of [['GET',''],['GET','/status'],['POST',''],['POST','/unknown/verify'],['PUT','']])
      await api(method,path,undefined,403,other)
    for (const invalid of [{time:'24:00'},{timeZone:'Bad/Zone'},{keepDays:366},{keepDays:1.5},{enabled:'true'}])
      await api('PUT','',{...policy,...invalid},400)
    await verify('unknown',404)
    await verify('bad%2Fpath',400)
    await backupSession(async () => { await api('POST','',undefined,409) })
    assert.equal(await runDueBackup(),undefined)
    assert.equal(await last(),null)
  })

  const major = Math.floor(Number((await pool.query('SHOW server_version_num')).rows[0].server_version_num)/10000)
  const pgTools = ['pg_dump','pg_restore'].every(tool=>{
    const {stdout} = spawnSync(tool,['--version'],{encoding:'utf8'})
    return Number(stdout?.match(/PostgreSQL\) (\d+)/)?.[1])===major
  })
  const tool = promisify(execFile)
  async function inspectArchive(file, sessions) {
    const {stdout} = await tool('pg_restore',['--list',file])
    assert.match(stdout,/ TABLE public auth_sessions /)
    assert.equal(/ TABLE DATA public auth_sessions /.test(stdout),sessions)
  }
  await t.test('legacy recovery revokes all sessions and blocks startup on cleanup failure', {
    skip: !pgTools && `install PostgreSQL ${major} client utilities for archive checks`
  },async()=>{
    await pool.query(`INSERT INTO auth_sessions(token_hash,user_id,expires_at)
      SELECT gen_random_uuid()::text,id,now()+interval '1 day' FROM users`)
    const page = randomUUID()
    const doc = {type:'doc',content:[{type:'paragraph',content:[{type:'text',text:'保留正文'}]}]}
    await pool.query(`WITH p AS (
      INSERT INTO pages(id,owner_id,title,position) VALUES($1,$2,'旧版页面',1) RETURNING id
    ) INSERT INTO page_versions(page_id,version,doc) SELECT id,1,$3 FROM p`,[page,owner,doc])
    // Reproduce an older export containing both active sessions, independently
    // of the new pg_dump options. Only synthetic records are used here.
    async function legacyArchive(id) {
      const directory = join(backups,id)
      await mkdir(directory,{recursive:true})
      const archive = join(directory,'database.dump')
      const url = new URL(process.env.DATABASE_URL)
      const password = decodeURIComponent(url.password)
      url.password = ''
      await tool('pg_dump',['--format=custom','--no-owner','--no-acl','--file',archive,'--dbname',url.href],
        {env:{...process.env,PGPASSWORD:password}})
      await inspectArchive(archive,true)
      const databaseSha256 = createHash('sha256').update(await readFile(archive)).digest('hex')
      await writeFile(join(directory,'manifest.json'),JSON.stringify({format:1,id,assets:[],databaseSha256}))
      return {DATABASE_URL:await emptyDatabase(),ASSET_DIR:join(root,id+'-assets')}
    }
    const target = await legacyArchive('with-sessions')
    // A failed pg_restore transaction may be retried on the same empty target.
    const invalid = join(backups,'invalid-archive')
    const broken = Buffer.from('invalid pg_dump archive')
    await mkdir(invalid)
    await writeFile(join(invalid,'database.dump'),broken)
    await writeFile(join(invalid,'manifest.json'),JSON.stringify({
      format:1,id:'invalid-archive',assets:[],databaseSha256:createHash('sha256').update(broken).digest('hex')
    }))
    await assert.rejects(cli(['restore','invalid-archive'],target),/pg_restore 失败/)
    await cli(['restore','with-sessions'],target)
    const restored = new pg.Client({connectionString:target.DATABASE_URL})
    await restored.connect()
    try {
      assert.equal((await restored.query('SELECT * FROM auth_sessions')).rowCount,0)
      assert.equal((await restored.query('SELECT * FROM users')).rowCount,2)
      assert.deepEqual((await restored.query('SELECT doc FROM page_versions WHERE page_id=$1',[page])).rows[0].doc,doc)
      assert.equal((await restored.query("SELECT to_regnamespace('jiance_restore_in_progress') AS marker")).rows[0].marker,null)
    } finally { await restored.end() }

    await pool.query(`CREATE FUNCTION reject_cleanup() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION '模拟会话清理失败'; END $$;
      CREATE TRIGGER reject_cleanup BEFORE TRUNCATE ON auth_sessions
      FOR EACH STATEMENT EXECUTE FUNCTION reject_cleanup()`)
    let failed
    try { failed = await legacyArchive('failed-cleanup') }
    finally { await pool.query('DROP TRIGGER reject_cleanup ON auth_sessions; DROP FUNCTION reject_cleanup()') }
    await assert.rejects(cli(['restore','failed-cleanup'],failed),/模拟会话清理失败/)
    // Repeated starts must refuse a database where pg_restore committed but
    // the post-import transaction did not.
    for (let i=0;i<2;i++) {
      await assert.rejects(tool(process.execPath,['server/main.mjs'],{
        env:{...process.env,...failed,BIND_HOST:'127.0.0.1',PORT:'0'},timeout:8000
      }),/整站恢复未完成/)
    }
    assert.equal((await pool.query('SELECT * FROM auth_sessions')).rowCount,2)
  })

  await t.test('manual and automatic exports, verification, recovery, and safe expiry', {
    skip: !pgTools && `install PostgreSQL ${major} client utilities for archive checks`
  },async()=>{
    const body = '附件内容'
    const sha = createHash('sha256').update(body).digest('hex')
    const asset = dir => join(dir,sha.slice(0,2),sha.slice(2))
    await mkdir(join(assets,sha.slice(0,2)),{recursive:true})
    await writeFile(asset(assets),body)
    await pool.query(`INSERT INTO assets(owner_id,name,mime,size,sha256)
      VALUES ($1,'note','text/plain',$2,$3)`,[owner,Buffer.byteLength(body),sha])
    const {id} = await api('POST')
    await inspectArchive(join(backups,id,'database.dump'),false)
    const info = await verify(id)
    assert.equal(info.assets,1)
    assert.ok(info.bytes>Buffer.byteLength(body))
    const listing = await api()
    assert.equal(listing.items[0].bytes,info.bytes)
    assert.equal(listing.items[0].automatic,false)
    assert.equal(listing.last.ok,true)
    assert.equal(listing.last.id,id)
    assert.deepEqual(await last(),listing.last)
    await cli(['verify',id],{DATABASE_URL:''})
    const legacy = join(backups,'legacy')
    await cp(join(backups,id),legacy,{recursive:true})
    const {databaseSha256,assets:refs} = JSON.parse(await readFile(join(legacy,'manifest.json'),'utf8'))
    await writeFile(join(legacy,'manifest.json'),JSON.stringify({format:1,id:'legacy',assets:refs,databaseSha256}))
    await rm(join(legacy,'manifest.sha256'))
    assert.deepEqual(await verify('legacy'),{...info,id:'legacy'})
    const legacyTarget = {DATABASE_URL:await emptyDatabase(),ASSET_DIR:join(root,'legacy-assets')}
    await cli(['restore','legacy'],legacyTarget)
    assert.equal(await readFile(asset(legacyTarget.ASSET_DIR),'utf8'),body)
    await symlink(legacy,join(backups,'link'))
    await verify('link',422)

    assert.deepEqual(await api('PUT','',schedule),schedule)
    const trigger = async () => {
      await pool.query('UPDATE backup_settings SET attempted_on=NULL')
      return (await runDueBackup()).id
    }
    const results = await Promise.all([runDueBackup(),runDueBackup()])
    assert.equal(results.filter(Boolean).length,1)
    assert.equal(await runDueBackup(),undefined)
    const old = results.find(Boolean).id
    const bad = await trigger()
    await writeFile(asset(join(backups,bad,'assets')),'坏')
    await verify(bad,422)
    await assert.rejects(cli(['verify',bad]),/校验/)
    const extra = await trigger()
    await writeFile(join(backups,extra,'unknown.txt'),'保留')
    await pool.query("UPDATE backup_runs SET finished_at=now()-interval '8 days'")
    const newest = await trigger()
    await inspectArchive(join(backups,newest,'database.dump'),false)
    await verify(old,404)
    await verify(newest)
    await verify(id)
    const directories = await readdir(backups)
    for (const key of [newest,id,extra,bad,'link','legacy']) assert.ok(directories.includes(key))
    assert.equal((await api()).items.find(row=>row.id===newest).automatic,true)

    const target = {DATABASE_URL:await emptyDatabase(),ASSET_DIR:join(root,'restored')}
    await cli(['restore',newest],target)
    await assert.rejects(cli(['restore',newest],target),/目标数据库非空/)
    assert.equal(await readFile(asset(target.ASSET_DIR),'utf8'),body)
    const restored = new pg.Client({connectionString:target.DATABASE_URL})
    await restored.connect()
    try {
      assert.equal((await restored.query('SELECT * FROM auth_sessions')).rowCount,0)
      const source = (await pool.query('SELECT * FROM backup_settings')).rows[0]
      const copy = (await restored.query('SELECT * FROM backup_settings')).rows[0]
      assert.equal(copy.enabled,false)
      assert.equal(copy.admin_id,owner)
      assert.notEqual(copy.instance_id,source.instance_id)
    } finally { await restored.end() }

    await writeFile(join(backups,id,'database.dump'),'损坏')
    await verify(id,422)
    await rename(asset(assets),join(root,'missing'))
    await assert.rejects(trigger())
    assert.equal(await runDueBackup(),undefined)
    assert.equal((await last()).ok,false)
    assert.ok(!(await readdir(backups)).some(name=>name.startsWith('.incomplete-')))
  })

  await t.test('upgrades never choose a random administrator',async()=>{
    async function upgrade() {
      await pool.query(`DROP TRIGGER first_admin ON users; DROP FUNCTION assign_first_admin();
        DROP TABLE backup_settings,backup_runs;
        DELETE FROM schema_migrations WHERE name IN ('005_backups.sql','006_backup_progress.sql')`)
      await migrate()
    }
    await upgrade()
    await api('GET','',undefined,403,owner)
    await api('GET','',undefined,403,other)
    await pool.query('DELETE FROM users WHERE id=$1',[other])
    await api('GET','',undefined,403,owner)
    await upgrade()
    assert.deepEqual((await api()).policy,policy)
  })
})
