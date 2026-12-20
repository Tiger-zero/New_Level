import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import pg from 'pg'
import Fastify from 'fastify'

test('PostgreSQL history retention', {skip: !process.env.TEST_DATABASE_URL && 'set TEST_DATABASE_URL to run PostgreSQL integration tests'}, async t => {
  const admin = new pg.Client({connectionString:process.env.TEST_DATABASE_URL})
  await admin.connect()
  const name = 'retention_test_' + randomUUID().replaceAll('-','')
  await admin.query('CREATE DATABASE ' + name)
  t.after(async () => {
    try { await admin.query('DROP DATABASE ' + name) } finally { await admin.end() }
  })
  // Daily groups must stay in UTC even when the NAS uses a different timezone.
  await admin.query("ALTER DATABASE " + name + " SET timezone='Asia/Shanghai'")
  const uri = new URL(process.env.TEST_DATABASE_URL)
  uri.pathname = '/' + name
  process.env.DATABASE_URL = uri.href
  const {pool,migrate} = await import('../server/db.mjs')
  const {default:routes} = await import('../server/routes.mjs')
  const {runDueRetention,startRetention} = await import('../server/retention.mjs')
  const app = Fastify()
  try {
    // Seed a pre-retention database with a page old enough to be pruned.
    await pool.query('CREATE TABLE schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())')
    for (const file of ['001_core.sql', '002_sessions.sql']) {
      await pool.query(await readFile(new URL('../migrations/' + file, import.meta.url), 'utf8'))
      await pool.query('INSERT INTO schema_migrations(name) VALUES ($1)', [file])
    }
    const {rows:[legacy]} = await pool.query(`WITH account AS (
        INSERT INTO users(username,password_hash) VALUES ('legacy','test') RETURNING id
      ), page AS (
        INSERT INTO pages(owner_id,title,position,head_version) SELECT id,'旧手册',1,53 FROM account RETURNING id,owner_id
      ), versions AS (
        INSERT INTO page_versions(page_id,version,doc,created_at)
        SELECT id,n,'{"type":"doc","content":[]}',now()-interval '60 days' FROM page,generate_series(1,53) n
      ) SELECT id,owner_id FROM page`)
    await migrate()
    await migrate()
    const [owner,other] = (await pool.query("INSERT INTO users(username,password_hash) VALUES ('one','test'),('two','test') RETURNING id")).rows.map(row=>row.id)
    app.addHook('onRequest', async req => { req.user={id:req.headers.actor} })
    await app.register(routes)
    startRetention(app)
    async function call(method,url,payload,status=200,actor=owner) {
      const res = await app.inject({method,url,payload,headers:{actor}})
      assert.equal(res.statusCode,status,res.body)
      return res.json()
    }
    const policy = '/api/retention', defaults = {enabled:false,fullHours:24,hourlyDays:30}
    const preview = (body={},status,actor)=>call('POST',policy+'/preview',body,status,actor)
    const run = (body={confirm:true},status)=>call('POST',policy+'/run',body,status)
    const {id:page,instanceId:baseInstanceId} = await call('POST','/api/pages',{title:'手册'},201)
    const base = '/api/pages/'+page, history = base+'/history'
    const versions = async () => (await call('GET',history)).map(item=>item.version)
    const pin = (version,pinned,status,actor) => call('PATCH',history+'/'+version,{pinned},status,actor)
    await t.test('upgrading an existing workspace preserves its owner and every old snapshot',async()=>{
      assert.equal((await pool.query('SELECT 1 FROM pending_setup')).rowCount,0)
      assert.deepEqual(await call('GET',policy,undefined,200,legacy.owner_id),defaults)
      assert.equal((await preview({},200,legacy.owner_id)).count,52)
      await runDueRetention(app.log)
      const url = '/api/pages/'+legacy.id+'/history'
      const first = await call('GET',url+'?limit=50',undefined,200,legacy.owner_id)
      const last = await call('GET',url+'?before='+first.at(-1).version,undefined,200,legacy.owner_id)
      assert.deepEqual(first.concat(last).map(v=>v.version),Array.from({length:53},(_,i)=>53-i))
    })
    const {rows:[asset]} = await pool.query(`INSERT INTO assets(owner_id,name,mime,size,sha256)
      VALUES ($1,'note','text/plain',1,repeat('0',64)) RETURNING id`, [owner])
    const save = version => ({
      key:'save-'+version, baseVersion:version-1, baseInstanceId,
      doc:{type:'doc',content:[version === 4
        ? {type:'attachment',attrs:{assetId:asset.id,name:'note'}}
        : {type:'paragraph',content:[{type:'text',text:'正文'+version}]}]}
    })
    const restore = status => call('POST',history+'/1/restore',{baseVersion:4,baseInstanceId,key:'restore-5'},status)
    for (let v=2;v<=8;v++) {
      if (v===5) await restore()
      else await call('PUT',base+'/content',save(v))
    }
    // v1–3 share a UTC day. v4–5 share an hour and a timestamp. v6 is in
    // a separate hour on that same day. v7–8 are inside the full window.
    await pool.query(`UPDATE page_versions SET created_at=date_trunc('day',now(),'UTC') +
      CASE version WHEN 1 THEN interval '-40 days 03:00'
                   WHEN 2 THEN interval '-40 days 04:00'
                   WHEN 3 THEN interval '-40 days 22:00'
                   WHEN 6 THEN interval '-3 days 12:00'
                   ELSE interval '-3 days 11:00' END
      WHERE page_id=$1 AND version<=6`,[page])

    await t.test('validates the saved policy, explicit confirmation and custom previews',async()=>{
      assert.deepEqual(await call('GET',policy),defaults)
      for (const invalid of [{enabled:1},{fullHours:0},{fullHours:721},{hourlyDays:366},{hourlyDays:1.5},{fullHours:25,hourlyDays:1}])
        await call('PUT',policy,{...defaults,...invalid},400)
      await preview({fullHours:1},400)
      await run({},400)
      await run({confirm:'true'},400)
      assert.equal((await preview()).count,3)
      assert.equal((await preview({fullHours:24,hourlyDays:1})).count,4)
      assert.deepEqual(await call('GET',policy),defaults)
      await run({confirm:true,fullHours:24,hourlyDays:1},409)
      assert.deepEqual(await versions(),[8,7,6,5,4,3,2,1])
    })

    await t.test('protects marked versions and restricts account and trash scope',async()=>{
      assert.deepEqual(await pin(2,true),{version:2,pinned:true})
      await pin(3,'false',400)
      await pin(2,false,404,other)
      await pin(100,true,404)
      assert.equal((await call('GET',history+'/2')).pinned,true)
      assert.deepEqual(await preview({},200,other),{count:0,bytes:0})
      await call('DELETE',base)
      await pin(2,false,404)
      assert.deepEqual(await run(),{count:0,bytes:0})
      await call('POST',base+'/restore')
      assert.deepEqual((await call('GET',history+'?limit=2')).map(row=>row.version),[8,7])
      assert.deepEqual((await call('GET',history+'?before=7&limit=2')).map(row=>row.version),[6,5])
      await call('GET',history+'?limit=201',undefined,400)
      await call('GET',history+'?before=0',undefined,400)
    })

    await t.test('manual runs serialize, preserve idempotency receipts, and unlink only removed snapshots',async()=>{
      const estimate = await preview()
      assert.equal(estimate.count,2)
      assert.ok(typeof estimate.bytes==='number' && estimate.bytes>0)
      await runDueRetention(app.log)
      const results = await Promise.all([run({confirm:true,...defaults}),run()])
      assert.deepEqual(results.sort((a,b)=>b.count-a.count),[estimate,{count:0,bytes:0}])
      assert.deepEqual(await versions(),[8,7,6,5,3,2])
      const tail=await call('GET',history+'?before=5&limit=50')
      assert.deepEqual(tail.map(row=>[row.version,row.pinned]),[[3,false],[2,true]])
      assert.equal((await pool.query('SELECT 1 FROM version_assets WHERE page_id=$1',[page])).rowCount,0)
      assert.equal((await pool.query('SELECT 1 FROM assets WHERE id=$1',[asset.id])).rowCount,1)
      await call('GET',history+'/4',undefined,404)
      // Lost response followed by a long offline period. Preserve the local
      // draft through the same conflict path as any other divergent save.
      const retry = await call('PUT',base+'/content',save(4),409)
      assert.equal(retry.version,8)
      assert.deepEqual(retry.doc,(await call('GET',base)).doc)
      assert.match(retry.message,/v4 已被清理/)
      await call('PUT',base+'/content',{...save(4),doc:save(5).doc},400)
      assert.equal((await call('GET',base)).version,8)
    })

    await t.test('automatic runs respect opt-in, cooldown, unpinning and head protection',async()=>{
      const enabled = {...defaults,enabled:true,hourlyDays:1}
      assert.deepEqual(await call('PUT',policy,enabled),enabled)
      assert.deepEqual(await call('GET',policy,undefined,200,other),defaults)
      await Promise.all([runDueRetention(app.log),runDueRetention(app.log)])
      assert.deepEqual(await versions(),[8,7,6,3,2])
      // Both source and result were pruned. Never repeat the restore.
      const retry = await restore(409)
      assert.equal(retry.version,8)
      assert.match(retry.message,/v5 已被清理/)
      await pin(2,false)
      await runDueRetention(app.log)
      assert.equal((await preview()).count,1)
      // Simulate a clock change. Even an older head must never be removed.
      await pool.query(`UPDATE page_versions SET created_at=date_trunc('day',now(),'UTC') +
        CASE version WHEN 8 THEN interval '-40 days 01:00' ELSE interval '-40 days 12:00' END
        WHERE page_id=$1 AND version IN (7,8)`,[page])
      await pool.query('UPDATE users SET retention_next_run=now() WHERE id=$1',[owner])
      await runDueRetention(app.log)
      assert.deepEqual(await versions(),[8,6,3])
      assert.equal((await call('GET',base)).version,8)
      assert.deepEqual(await call('PUT',policy,defaults),defaults)
    })
  } finally {
    await app.close()
    await pool.end()
  }
})
