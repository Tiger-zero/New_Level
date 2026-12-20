import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import pg from 'pg'
import Fastify from 'fastify'

// Supply a test server URL with CREATEDB. This suite creates and removes only its own database.
test('PostgreSQL page API', {skip: !process.env.TEST_DATABASE_URL && 'set TEST_DATABASE_URL to run PostgreSQL integration tests'}, async t => {
  const admin = new pg.Client({connectionString:process.env.TEST_DATABASE_URL})
  await admin.connect()
  const name = 'new_level_test_'+randomUUID().replaceAll('-','')
  await admin.query('CREATE DATABASE '+name)
  const uri = new URL(process.env.TEST_DATABASE_URL)
  uri.pathname = '/'+name
  process.env.DATABASE_URL = uri.href
  process.env.ASSET_DIR = await mkdtemp(join(tmpdir(),'new-level-assets-'))
  const temp = process.env.ASSET_DIR
  t.after(()=>rm(temp,{recursive:true,force:true}))
  const {pool,migrate,rebuildIndexes} = await import('../server/db.mjs')
  const {default:routes} = await import('../server/routes.mjs')
  const app = Fastify()
  let actor
  app.addHook('onRequest',async request=>{ request.user={id:actor} })
  const call = (method,url,payload) => app.inject({method,url,payload})
  let a,b
  try {
    await migrate()
    await migrate()
    ;[a,b] = (await pool.query("INSERT INTO users(username,password_hash) VALUES ('one','test'),('two','test') RETURNING id")).rows.map(row=>row.id)
    actor=a
    await app.register(routes)
    const id=randomUUID(), text=t=>({type:'text',text:t})
    const doc=(value)=>({type:'doc',content:[{type:'heading',attrs:{id,level:2},content:[text(value)]}]})
    const create=async(title,parentId=null,content)=>{
      const res=await call('POST','/api/pages',{title,parentId,doc:content})
      assert.equal(res.statusCode,201,res.body)
      return res.json().id
    }
    const page=await create('手册',null,doc('装配须知'))
    const base='/api/pages/'+page
    const {instanceId:baseInstanceId} = (await call('GET',base)).json()
    assert.ok(baseInstanceId)
    const save=(baseVersion,key,doc)=> call('PUT',base+'/content',{baseVersion,baseInstanceId,key,doc})
    await t.test('unknown or restored instances cannot save or restore the same version',async()=>{
      for (const instance of [undefined,randomUUID()]) {
        const body={baseVersion:1,baseInstanceId:instance,key:randomUUID(),doc:doc('旧草稿')}
        for (const [method,path] of [['PUT','/content'],['POST','/history/1/restore']]) {
          const res=await call(method,base+path,body)
          assert.equal(res.statusCode,409,res.body)
          assert.equal(res.json().version,1)
          assert.equal(res.json().instanceId,baseInstanceId)
          assert.deepEqual(res.json().doc,doc('装配须知'))
        }
      }
      assert.equal((await call('GET',base+'/history')).json().length,1)
    })
    await t.test('concurrent saves, idempotent replay, restore and Chinese search',async()=>{
      const requests = [doc('电控盒甲_%'),doc('电控盒乙_%')]
      const results = await Promise.all(requests.map((body,i)=>save(1,'save'+i,body)))
      const win=results.findIndex(r=>r.statusCode===200)
      assert.ok(win>=0,results.map(r=>r.body).join('\n'))
      const loser=results[1-win]
      assert.equal(loser.statusCode,409,loser.body)
      assert.deepEqual(loser.json().doc,requests[win])
      assert.equal(loser.json().version,2)
      assert.deepEqual((await save(1,'save'+win,requests[win])).json(),{version:2})
      const replay = await call('PUT',base+'/content',{baseVersion:1,baseInstanceId:randomUUID(),key:'save'+win,doc:requests[win]})
      assert.equal(replay.statusCode,409,'a replay from a different instance must never acknowledge an offline draft')
      assert.equal((await save(1,'save'+win,requests[1-win])).statusCode,400)
      for (const q of ['盒','电控','电控盒','_%']) {
        const hits=(await call('GET','/api/search?q='+encodeURIComponent(q))).json()
        assert.ok(hits.some(h=>h.blockId===id && h.pageId===page))
      }
      const invalid=doc('不应保存');invalid.content.push(invalid.content[0])
      assert.equal((await save(2,'duplicate',invalid)).statusCode,400)
      const restored=await call('POST',base+'/history/1/restore',{baseVersion:2,baseInstanceId,key:'restore'})
      assert.equal(restored.json().version,3,restored.body)
      const head=(await call('GET',base)).json()
      assert.deepEqual(head.doc,doc('装配须知'))
      assert.deepEqual(head.outline,[{id,level:2,text:'装配须知'}])
      const history=(await call('GET',base+'/history')).json()
      assert.deepEqual(history.map(r=>r.version),[3,2,1])
      assert.deepEqual((await call('GET',base+'/history/2')).json().doc,requests[win])
    })
    await t.test('malformed content rejected before head version or block indexes change',async()=>{
      const invalid = [
        {type:'table',content:[{type:'paragraph'}]},
        {type:'paragraph',content:[{type:'heading',attrs:{level:2}}]},
        {type:'taskList',content:[{type:'taskItem',content:[{type:'blockquote',content:[{type:'paragraph'}]}]}]},
        {type:'paragraph',content:[{type:'text',text:'正文',marks:[{type:'unsupported'}]}]},
        {type:'codeBlock',content:[{type:'text',text:'正文',marks:[{type:'bold'}]}]},
        {type:'paragraph',content:[{type:'text',text:'正文',marks:[{type:'link',attrs:{href:'/p/invalid'}}]}]},
        {type:'image',attrs:{assetId:['not-uuid']}}
      ]
      for (const block of invalid) {
        const res=await save(3,randomUUID(),{type:'doc',content:[block]})
        assert.equal(res.statusCode,400,res.body)
      }
      assert.equal((await call('GET',base)).json().version,3)
      assert.equal((await call('GET','/api/search?q='+encodeURIComponent('装配'))).json()[0].blockId,id)
    })
    await t.test('asset owner, hash, historical reference and atomic index rebuild',async()=>{
      const boundary='newLevelTest'
      const upload=await app.inject({method:'POST',url:'/api/assets',headers:{'content-type':'multipart/form-data; boundary='+boundary},
        payload:'--'+boundary+'\r\nContent-Disposition: form-data; name="file"; filename="note.txt"\r\nContent-Type: text/plain\r\n\r\n记录\r\n--'+boundary+'--\r\n'})
      assert.equal(upload.statusCode,201,upload.body)
      const asset=upload.json()
      const file=(await call('GET','/api/assets/'+asset.id))
      assert.equal(file.body,'记录')
      assert.equal(file.headers['x-asset-type'],'text/plain')
      const body=doc('附件')
      body.content.push({type:'attachment',attrs:{id:randomUUID(),assetId:asset.id,name:asset.name}})
      assert.equal((await save(3,'attach',body)).json().version,4)
      actor=b
      assert.equal((await call('GET','/api/assets/'+asset.id)).statusCode,404)
      assert.equal((await call('GET',base)).statusCode,404)
      const illegal=await call('POST','/api/pages',{title:'非法附件',doc:{type:'doc',content:[body.content[1]]}})
      assert.equal(illegal.statusCode,400,illegal.body)
      actor=a
      assert.equal((await save(4,'detach',doc('检验通过'))).json().version,5)
      const links=await pool.query('SELECT version,asset_id FROM version_assets WHERE page_id=$1',[page])
      assert.deepEqual(links.rows,[{version:4,asset_id:asset.id}])
      await pool.query('DELETE FROM blocks')
      assert.equal(await rebuildIndexes(),1)
      assert.equal((await call('GET','/api/search?q='+encodeURIComponent('检验'))).json()[0].blockId,id)
    })
    await t.test('tree operations and soft deletion preserve pre-deleted descendants',async()=>{
      const child=await create('配件',page)
      const grandchild=await create('表格',child)
      assert.equal((await call('PATCH',base,{parentId:grandchild})).statusCode,400)
      assert.equal((await call('PATCH',base,{title:'总册'})).statusCode,200)
      await call('DELETE','/api/pages/'+grandchild)
      assert.equal((await call('DELETE',base)).json().deleted,2)
      assert.deepEqual((await call('GET','/api/search?q='+encodeURIComponent('检验'))).json(),[])
      assert.equal((await call('POST',base+'/restore')).json().restored,2)
      assert.equal((await call('GET','/api/pages/'+grandchild)).statusCode,404)
      assert.equal((await call('GET',base)).json().title,'总册')
      assert.equal((await call('GET',base)).json().outline[0].id,id)
    })
  } finally {
    await app.close()
    await pool.end()
    try { await admin.query('DROP DATABASE IF EXISTS '+name) } finally { await admin.end() }
  }
})
