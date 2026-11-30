import assert from 'node:assert/strict'
import { randomUUID, createHash } from 'node:crypto'
import { spawn, execFileSync } from 'node:child_process'
import { writeFile, mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { chromium,request } from 'playwright-core'
import { hash } from '@node-rs/argon2'

const dir=fileURLToPath(new URL('./',import.meta.url))
const project='jiance-audit-db', origin='http://127.0.0.1:18122'
assert.equal(process.env.COMPOSE_PROJECT_NAME,project)
assert.equal(process.env.E2E_ORIGIN,origin)
const label=new Date().toISOString().replaceAll(':','-')
const output=join(dir,label), stamps=[], tests=[], wire=[]
await mkdir(output,{recursive:true})
const log=(event,info={})=>stamps.push({at:new Date().toISOString(),event,...info})
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))
const cmd=(args,opts={})=>execFileSync('docker',['compose','-p',project,...args],{encoding:'utf8',...opts}).trim()
const sql=(statement)=>cmd(['exec','-T','postgres','psql','-XAt','-v','ON_ERROR_STOP=1','-U','postgres','-d','longdoc','-f','-'],{input:statement})
const sqlJson=(statement)=>JSON.parse(sql(statement))
const sha=s=>createHash('sha256').update(s).digest('hex')
const result=async(res)=>{assert(res.ok(),res.status()+' '+(await res.text()).slice(0,200));return res.json()}
const api=await request.newContext({baseURL:origin})
await result(await api.post('/api/login',{data:{username:process.env.E2E_USER,password:process.env.E2E_PASSWORD}}))
const browser=await chromium.launch({executablePath:'/usr/bin/chromium',headless:true,args:['--no-sandbox','--disable-dev-shm-usage']})
const context=await browser.newContext({baseURL:origin,storageState:await api.storageState(),locale:'zh-CN',viewport:{width:1280,height:840}})
const tab=await context.newPage(), routePath='**/api/pages/*/content'
tab.setDefaultTimeout(9000)
const track=page=>{
  page.on('request',r=>{
    if (!r.url().includes('/api/pages/') || !['PUT','POST'].includes(r.method())) return
    const d=r.postDataJSON()
    wire.push({event:'request',at:new Date().toISOString(),url:new URL(r.url()).pathname,baseVersion:d.baseVersion,key:d.key,...(d.doc?{doc:d.doc}:{})})
  })
  page.on('response',async r=>{
    if (!r.url().includes('/api/pages/') || !['PUT','POST'].includes(r.request().method())) return
    wire.push({event:'response',at:new Date().toISOString(),url:new URL(r.url()).pathname,status:r.status(),body:await r.json().catch(()=>null)})
  })
}
track(tab)
let id,heading,asset
const url=()=>'/p/'+id
const get=()=>api.get('/api/pages/'+id).then(result)
const state=()=>sqlJson(`SELECT json_build_object('pageId',p.id,'headVersion',p.head_version,
  'versions',(SELECT json_agg(json_build_object('version',v.version,'key',v.request_key,'created',v.created_at,'schema',v.schema_version,'doc',v.doc) ORDER BY v.version) FROM page_versions v WHERE v.page_id=p.id),
  'index',(SELECT json_agg(json_build_object('id',b.id,'type',b.type,'text',b.body) ORDER BY b.ordinal) FROM blocks b WHERE b.page_id=p.id),
  'references',(SELECT json_agg(json_build_array(a.version,a.asset_id) ORDER BY a.version) FROM version_assets a WHERE a.page_id=p.id))
  FROM pages p WHERE id='${id}';`)
const head=(s)=>s.versions.at(-1)
const write=async(name,data)=>writeFile(join(output,name+'.json'),JSON.stringify(data,null,2))
const shot=async(name,t=tab)=>t.screenshot({path:join(output,name+'.png'),animations:'disabled'})
async function until(fn,msg,ms=12000) {
  const stop=Date.now()+ms
  do { const r=await fn();if(r)return r;await sleep(110) }while(Date.now()<stop)
  throw Error(msg)
}
const saved=async(v,t=tab)=>{
  await until(async()=>(await get()).version>=v,'服务端未到 v'+v)
  await until(async()=>(await t.locator('.ws-status').textContent()).includes('已保存到服务器'),'无已保存提示')
}
const ready=async(t=tab)=>t.locator('.tiptap > h2').first().waitFor()
const edit=async(marker,t=tab)=>{
  await t.locator('.tiptap > p').last().click(); await t.keyboard.press('End');await t.keyboard.insertText(marker)
}
async function reOpen(t=tab){
  await t.reload({waitUntil:'domcontentloaded'});await ready(t)
}
const stash=async()=>write('summary',{commit:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),project,id,heading,asset:asset?.id,origin,chromium:browser.version(),tests,stamps})
async function run(name,fn){
  try{const detail=await fn();tests.push({name,passed:true,detail});console.log('PASS',name)}
  catch(e){tests.push({name,passed:false,error:String(e),stack:e.stack});console.log('FAIL',name,String(e));await shot('failed-'+name).catch(()=>{});await context.setOffline(false).catch(()=>{});await tab.unroute(routePath).catch(()=>{}); await tab.goto(url()).catch(()=>{});await ready().catch(()=>{})}
  await stash();await write('requests',wire)
}
async function lockRow() {
  const p=spawn('docker',['compose','-p',project,'exec','-T','postgres','psql','-XAt','-v','ON_ERROR_STOP=1','-U','postgres','-d','longdoc'])
  let stream=''
  p.stdout.on('data',s=>stream+=s.toString()); p.stderr.on('data',s=>stream+=s.toString())
  p.stdin.write("BEGIN; SELECT id FROM pages WHERE id='"+id+"' FOR UPDATE;\n\\echo ROW_HELD\n")
  await until(()=>stream.includes('ROW_HELD'),'未获得测试行锁 '+stream)
  return async()=>{p.stdin.end('ROLLBACK;\n');await new Promise(resolve=>p.on('close',resolve))}
}
const fixture=Buffer.from('图文审计附件，附件元数据、版本关系与磁盘哈希必须一致。')
try{
  asset=await result(await api.post('/api/assets',{multipart:{file:{name:'装配检查.txt',mimeType:'text/plain',buffer:fixture}}}))
  heading=randomUUID()
  const node=(type,txt,attrs={})=>({type,attrs:{id:randomUUID(),...attrs},...(txt?{content:[{type:'text',text:txt}]}:{})})
  const doc={type:'doc',content:[node('heading','电控盒安装',{id:heading,level:2}),node('attachment',null,{assetId:asset.id,name:asset.name}),node('paragraph','存储验收原文。')]}
  ;({id}=await result(await api.post('/api/pages',{data:{title:'存储验收 '+label,doc}})))
  log('fixture',{id,heading,asset,sha256:sha(fixture)})
  await tab.goto(url());await ready();await tab.evaluate(()=>navigator.serviceWorker.ready)
  await run('pg-schema-and-asset',async()=>{
    const p=sqlJson(`SELECT json_build_object('version',version(),'locale',(SELECT datctype FROM pg_database WHERE datname=current_database()),
    'migrations',(SELECT json_agg(name ORDER BY name) FROM schema_migrations),
    'types',(SELECT json_object_agg(table_name||'.'||column_name,data_type) FROM information_schema.columns WHERE table_schema='public' AND (table_name,column_name) IN (('pages','head_version'),('page_versions','doc'),('page_versions','schema_version'))),
    'indexes',(SELECT json_agg(indexdef ORDER BY indexname) FROM pg_indexes WHERE schemaname='public' AND tablename IN ('page_versions','blocks','pages','version_assets')),
    'constraints',(SELECT json_agg(pg_get_constraintdef(oid)) FROM pg_constraint WHERE conrelid='pages'::regclass),
    'asset',(SELECT json_build_object('id',id,'sha256',sha256,'size',size,'name',name,'mime',mime) FROM assets WHERE id='${asset.id}'));`)
    assert.equal(p.types['page_versions.doc'],'jsonb');assert.equal(p.asset.sha256,sha(fixture))
    const digest=cmd(['exec','-T','app','sha256sum','/data/assets/'+p.asset.sha256.slice(0,2)+'/'+p.asset.sha256.slice(2)])
    assert.equal(digest.split(/\s/)[0],p.asset.sha256)
    const before=state();assert.deepEqual(before.references,[[1,asset.id]])
    await write('postgres-model',{...p,diskDigest:digest,initial:before})
    return {migrations:p.migrations,bytes:p.asset.size,sha256:p.asset.sha256}
  })
  await run('saving-failure-retry-durable',async()=>{
    const start=state(),v=start.headVersion
    const unlock=await lockRow()
    try {
      await edit('【慢写及重试】')
      await tab.getByRole('status').filter({hasText:'正在保存'}).waitFor()
      const waiting=await until(()=>sql("SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE 'SELECT head_version FROM pages%'"),'无受阻的服务端保存事务')
      assert.match(waiting,/^\d+$/)
      assert.equal(state().headVersion,v)
      await shot('01-saving')
      log('saving',{pgBackend:Number(waiting),status:await tab.locator('.ws-status').innerText(),versionWhileBlocked:v})
      assert.equal(sql('SELECT pg_cancel_backend('+waiting+')'),'t')
      await tab.getByRole('status').filter({hasText:'保存失败'}).waitFor()
      await shot('02-save-failure')
      const after=state();assert.deepEqual(start,after)
      assert((await tab.locator('.tiptap').innerText()).includes('【慢写及重试】'))
      const failed=wire.filter(e=>e.event==='response').at(-1)
      assert.equal(failed.status,500)
      log('rollback',{unchangedHead:after.headVersion,versions:after.versions.length,status:await tab.locator('.ws-status').innerText(),message:failed.body.message})
    } finally {await unlock()}
    await tab.getByRole('button',{name:'重试保存'}).click();await saved(v+1)
    const after=state();assert.equal(after.versions.length,start.versions.length+1)
    const reqs=wire.filter(e=>e.event==='request'&&e.url.endsWith('/content'))
    assert.equal(reqs.at(-1).key,reqs.at(-2).key)
    assert.equal(head(after).key,reqs.at(-1).key)
    assert.deepEqual(head(after).doc,reqs.at(-1).doc)
    assert(after.index.some(b=>b.text.includes('【慢写及重试】')))
    assert.deepEqual(after.references.at(-1),[v+1,asset.id])
    await reOpen();assert((await tab.locator('.tiptap').innerText()).includes('【慢写及重试】'))
    await shot('03-save-confirmed');await write('committed-after-retry',after)
    return {before:v,after:after.headVersion,requestKey:head(after).key}
  })
  await run('offline-hard-reload',async()=>{
    const v=(await get()).version
    const cdp=await context.newCDPSession(tab)
    await cdp.send('Network.enable');await cdp.send('Network.setCacheDisabled',{cacheDisabled:true})
    await context.setOffline(true)
    try{
      await edit('【离线刷新】');await tab.getByRole('status').filter({hasText:'草稿已存本机'}).waitFor()
      await shot('04-local-draft')
      await reOpen()
      assert((await tab.locator('.tiptap').innerText()).includes('【离线刷新】'))
      assert.equal((await tab.evaluate(()=>navigator.onLine)),false)
      assert.equal(state().headVersion,v)
      const draft=await tab.evaluate(async id=>{
        const db=await new Promise((res,rej)=>{const r=indexedDB.open('manual-workspace');r.onsuccess=()=>res(r.result);r.onerror=rej})
        const entries=await new Promise((res,rej)=>{const r=db.transaction('items').objectStore('items').getAll();r.onsuccess=()=>res(r.result);r.onerror=rej})
        db.close()
        const d=entries.find(x=>x?.session && x?.doc && JSON.stringify(x.doc).includes('【离线刷新】'))
        return d && {version:d.version,seq:d.seq,session:d.session,doc:d.doc}
      },id)
      assert(draft);await write('offline-indexeddb',{id,versionWhileOffline:v,draft,swControlled:await tab.evaluate(()=>!!navigator.serviceWorker.controller)})
      await shot('05-reloaded-offline')
    }finally{await context.setOffline(false);await cdp.detach()}
    await saved(v+1);await reOpen()
    assert((await tab.locator('.tiptap').innerText()).includes('【离线刷新】'))
    return {before:v,after:state().headVersion}
  })
  await run('same-browser-two-tabs',async()=>{
    const v=(await get()).version
    const b=await context.newPage();track(b)
    try{
      await b.goto(url());await ready(b)
      await edit('【甲先提交】');await saved(v+1)
      await edit('【乙保留草稿】',b)
      await b.getByRole('status').filter({hasText:'保存版本冲突'}).waitFor()
      assert.equal(state().headVersion,v+1);assert(!JSON.stringify(head(state()).doc).includes('【乙保留草稿】'))
      await b.getByRole('button',{name:'查看两个版本'}).click()
      const values=await b.locator('.ws-compare pre').allInnerTexts()
      assert(values[0].includes('【乙保留草稿】')&&!values[0].includes('【甲先提交】'))
      assert(values[1].includes('【甲先提交】')&&!values[1].includes('【乙保留草稿】'))
      await shot('06-conflict-compare',b)
      await b.getByRole('dialog').getByRole('button',{name:'将草稿另存为新页'}).click()
      await b.waitForURL(u=>u.pathname.startsWith('/p/')&&u.pathname!==url())
      await ready(b);const copyId=new URL(b.url()).pathname.slice(3)
      const copy=await result(await api.get('/api/pages/'+copyId))
      assert(JSON.stringify(copy.doc).includes('【乙保留草稿】'))
      return {base:v,committed:v+1,copyId,local:values[0],server:values[1]}
    }finally{await b.close()}
  })
  await run('lost-response-idempotent',async()=>{
    const before=state(),v=before.headVersion
    let committed,key
    const intercept=async route=>{
      key=route.request().postDataJSON().key
      const forwarded=await route.fetch();committed={status:forwarded.status(),body:await forwarded.json()}
      await route.abort('connectionreset')
    }
    await tab.route(routePath,intercept)
    await edit('【响应已丢失】')
    await tab.getByRole('button',{name:'重试保存'}).waitFor()
    const between=state()
    await shot('07-response-lost')
    assert.equal(committed.status,200);assert.equal(between.headVersion,v+1)
    const display=await tab.locator('.ws-status').innerText();assert(!display.includes('已保存到服务器'))
    await tab.unroute(routePath,intercept)
    await tab.getByRole('button',{name:'重试保存'}).click();await saved(v+1)
    const after=state();assert.deepEqual(between,after)
    const repeated=wire.filter(e=>e.event==='request'&&e.key===key);assert.equal(repeated.length,2)
    assert.equal(after.versions.filter(row=>row.key===key).length,1)
    await reOpen();assert((await tab.locator('.tiptap').innerText()).includes('【响应已丢失】'))
    return {before:v,serverCommit:committed,clientBeforeRetry:display,retryKey:key,requests:repeated.length,after:after.headVersion}
  })
  await run('history-restore',async()=>{
    const before=state(),v=before.headVersion
    await tab.getByRole('button',{name:'版本历史'}).click()
    await tab.getByRole('button',{name:/^v1 ·/}).click()
    assert((await tab.locator('.ws-preview').innerText()).includes('存储验收原文'))
    await shot('08-history-preview')
    await tab.getByRole('button',{name:'将 v1 恢复为新版'}).click()
    await saved(v+1);await reOpen()
    const after=state()
    assert.deepEqual(head(after).doc,before.versions[0].doc)
    assert.deepEqual(after.versions.slice(0,-1),before.versions)
    await write('restored-history',after)
    return {restored:1,prior:v,head:after.headVersion,retained:after.versions.length}
  })
  await run('rebuild-derived-index',async()=>{
    const before=state(),marker='索引校验专用预置错误',extra=randomUUID()
    sql(`INSERT INTO blocks(id,page_id,ordinal,type,body) VALUES('${extra}','${id}',1000,'paragraph','${marker}')`)
    const probe=()=>api.get('/api/search',{params:{q:marker}}).then(result)
    assert((await probe()).some(row=>row.blockId===extra))
    const output=cmd(['exec','-T','app','node','server/cli.mjs','reindex'])
    assert(!(await probe()).length)
    const after=state();assert.deepEqual(after,before)
    return {marker,temporaryDerivedRow:extra,cli:output,indexAfter:after.index}
  })
  await run('cache-four-states',async()=>{
    const phases=[],appContainer=cmd(['ps','-q','app'])
    const otherPw=randomUUID(),otherName='审计权限-'+randomUUID()
    const pwHash=await hash(otherPw)
    sql(`INSERT INTO users(username,password_hash) VALUES('${otherName}','${pwHash}')`)
    const denied=await request.newContext({baseURL:origin}),anonymous=await request.newContext({baseURL:origin})
    try{
      await result(await denied.post('/api/login',{data:{username:otherName,password:otherPw}}))
      let prev=null
      for (const mode of ['default','enabled','stopped','restarted']){
        if(mode==='enabled') cmd(['--profile','cache','up','-d','--no-deps','redis'])
        if(mode==='stopped') cmd(['--profile','cache','stop','redis'])
        if(mode==='restarted') cmd(['--profile','cache','start','redis'])
        const services=cmd(['ps','--all','--format','{{.Service}} {{.State}} {{.Health}}'])
        assert.equal(cmd(['ps','-q','app']),appContainer)
        const v=(await get()).version, marker='章节 '+mode
        await tab.locator('.tiptap h2').click()
        await tab.evaluate(()=>{const r=document.createRange();r.selectNodeContents(document.querySelector('.tiptap h2'));const s=getSelection();s.removeAllRanges();s.addRange(r);document.dispatchEvent(new Event('selectionchange'))})
        await tab.keyboard.insertText(marker)
        await saved(v+1)
        const ticks=[]
        for(let i=0;i<12;i++){const start=performance.now(), page=await get();ticks.push(+(performance.now()-start).toFixed(2));assert.equal(page.outline[0].text,marker)}
        const openStart=performance.now();await reOpen();const openMs=+(performance.now()-openStart).toFixed(2)
        const item=tab.locator('[data-outline-id="'+heading+'"] .editor-outline-link')
        assert.equal(await item.innerText(),marker)
        if(prev)assert(!(await tab.locator('.editor-outline').textContent()).includes(prev))
        const jumpStart=performance.now();await item.click()
        const inView=await tab.locator('.tiptap h2').evaluate(h=>{const r=h.getBoundingClientRect();return r.top>=0&&r.top<innerHeight})
        assert(inView)
        const jumpMs=+(performance.now()-jumpStart).toFixed(2)
        const key='outline:v1:'+id+':'+(v+1)
        let ttl=null,entry
        if(mode==='enabled'||mode==='restarted'){
          ttl=await until(async()=>{await get();const t=Number(cmd(['exec','-T','redis','redis-cli','TTL',key]));return t>0&&t},'Redis 未重连生成 key',16000)
          assert(ttl<=600)
          const cached=JSON.parse(cmd(['exec','-T','redis','redis-cli','--raw','GET',key]))
          assert.equal(cached.outline[0].text,marker);entry=cached.outline
        }
        const anonymousCode=(await anonymous.get('/api/pages/'+id)).status()
        const deniedCode=(await denied.get('/api/pages/'+id)).status()
        assert.equal(anonymousCode,401);assert.equal(deniedCode,404)
        ticks.sort((a,b)=>a-b)
        phases.push({mode,version:v+1,label:marker,services,appContainer,openMs,jumpMs,sortedGetMs:ticks,medianMs:ticks[5],p95Ms:ticks[11],key,ttl,entry,anonymousCode,otherUserCode:deniedCode})
        await write('cache-phases',phases);prev=marker
      }
    }finally{await denied.dispose();await anonymous.dispose()}
    return phases
  })
}finally{
  await stash();await write('requests',wire)
  if(id)await write('final-pg-snapshot',state())
  await context.close();await browser.close();await api.dispose()
}
if(tests.some(test=>!test.passed))process.exitCode=1
