import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {execFileSync,spawn} from 'node:child_process'
import {writeFile,mkdir} from 'node:fs/promises'
import {fileURLToPath} from 'node:url'
import {join} from 'node:path'
import {chromium,request} from 'playwright-core'

const project='jiance-audit-db',baseURL='http://127.0.0.1:18122'
assert.equal(process.env.COMPOSE_PROJECT_NAME,project)
const dir=join(fileURLToPath(new URL('./',import.meta.url)),'inflight-'+new Date().toISOString().replaceAll(':','-'))
await mkdir(dir,{recursive:true})
const events=[]
const add=async(event,data)=>{events.push({at:new Date().toISOString(),event,...data});await writeFile(join(dir,'events.json'),JSON.stringify(events,null,2));console.log(event)}
const api=await request.newContext({baseURL})
const ok=async r=>{assert(r.ok(),String(r.status()));return r.json()}
await ok(await api.post('/api/login',{data:{username:process.env.E2E_USER,password:process.env.E2E_PASSWORD}}))
const asset=await ok(await api.post('/api/assets',{multipart:{file:{name:'历史备件.txt',mimeType:'text/plain',buffer:Buffer.from('历史恢复引用检查')}}}))
const {id}=await ok(await api.post('/api/pages',{data:{title:'在途保存与历史恢复故障验收',doc:{type:'doc',content:[
  {type:'attachment',attrs:{id:randomUUID(),assetId:asset.id,name:asset.name}},{type:'paragraph',attrs:{id:randomUUID()},content:[{type:'text',text:'基线。'}]}]}}}))
const browser=await chromium.launch({executablePath:'/usr/bin/chromium',args:['--no-sandbox','--disable-dev-shm-usage']})
const ctx=await browser.newContext({baseURL,storageState:await api.storageState(),viewport:{width:1280,height:820},locale:'zh-CN'}),tab=await ctx.newPage()
const pg=['compose','-p',project,'exec','-T','postgres','psql','-XAt','-v','ON_ERROR_STOP=1','-U','postgres','-d','longdoc']
const sql=s=>execFileSync('docker',[...pg,'-c',s],{encoding:'utf8'}).trim()
const state=()=>JSON.parse(sql(`SELECT json_build_object('head',head_version,'versions',(SELECT json_agg(json_build_object('version',version,'doc',doc,'key',request_key) ORDER BY version) FROM page_versions WHERE page_id=p.id),'refs',(SELECT json_agg(version ORDER BY version) FROM version_assets WHERE page_id=p.id AND asset_id='${asset.id}'),'blocks',(SELECT json_agg(body ORDER BY ordinal) FROM blocks WHERE page_id=p.id)) FROM pages p WHERE id='${id}'`))
const wait=ms=>new Promise(r=>setTimeout(r,ms))
async function until(fn,msg){const end=Date.now()+15000;do{if(await fn())return;await wait(100)}while(Date.now()<end);throw Error(msg)}
const status=()=>tab.locator('.ws-status').innerText()
async function append(s){await tab.locator('.tiptap p').click();await tab.keyboard.press('End');await tab.keyboard.insertText(s)}
const hold=()=>{let go;const done=new Promise(r=>go=r);return {go,done}}
let locker
try{
 await tab.goto('/p/'+id);await tab.locator('.tiptap p').waitFor()
 const first=hold(),second=hold(),intercepts=[]
 await tab.route('**/content',async route=>{
   const d=route.request().postDataJSON(),n=intercepts.length
   intercepts.push(d)
   if(n===1)await second.done
   const response=await route.fetch()
   await add('server-committed-before-delivery',{request:d.baseVersion,key:d.key,status:response.status(),body:await response.json(),db:state()})
   if(n===0)await first.done
   await route.fulfill({response})
 })
 await append('【甲】')
 await until(()=>events.length===1,'第一请求未到服务器')
 await append('【乙】')
 assert.equal(state().head,2)
 assert(!(await status()).includes('已保存到服务器'))
 await add('new-edit-while-first-ack-held',{status:await status(),ui:await tab.locator('.tiptap').innerText(),pg:state()})
 first.go()
 await until(()=>intercepts.length===2,'后续新输入未提交')
 const between=state()
 assert.equal(between.head,2)
 assert(!JSON.stringify(between.versions.at(-1).doc).includes('【乙】'))
 assert(!(await status()).includes('已保存到服务器'))
 await add('first-delivered-second-pending',{status:await status(),requests:intercepts,db:between})
 second.go()
 await until(async()=>state().head===3&&(await status()).includes('已保存到服务器'),'第二编辑未获确认')
 await tab.reload();await tab.locator('.tiptap p').waitFor()
 assert((await tab.locator('.tiptap').innerText()).includes('【甲】【乙】'))
 await tab.unroute('**/content')
 await add('inflight-final',{passed:true,status:await status(),pg:state(),ui:await tab.locator('.tiptap').innerText()})
 await tab.getByRole('button',{name:'版本历史'}).click();await tab.getByRole('button',{name:/^v1 ·/}).click()
 const restore=tab.getByRole('button',{name:'将 v1 恢复为新版'})
 const wire=[]
 tab.on('request',r=>{if(r.url().endsWith('/history/1/restore'))wire.push(r.postDataJSON())})
 locker=spawn('docker',pg);let stdout='';locker.stdout.on('data',s=>stdout+=s.toString());locker.stderr.on('data',s=>stdout+=s.toString())
 locker.stdin.write("BEGIN;SELECT id FROM assets WHERE id='"+asset.id+"' FOR UPDATE;\n\\echo locked\n")
 await until(()=>stdout.includes('locked'),'无法拿到附件行锁')
 const prior=state()
 const blocked=tab.waitForResponse(r=>r.url().endsWith('/history/1/restore'))
 await restore.click()
 let pid
 await until(()=>{pid=sql("SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE 'INSERT INTO version_assets%'");return /^\d+$/.test(pid)},'恢复事务未在版本-附件关系的外键校验处受阻')
 // The service has written the new snapshot and updated its search blocks inside this uncommitted transaction.
 assert.deepEqual(state(),prior)
 assert.equal(sql('SELECT pg_cancel_backend('+pid+')'),'t')
 const response=await blocked;assert.equal(response.status(),500);const body=await response.json()
 locker.stdin.end('ROLLBACK;\n');await new Promise(r=>locker.on('exit',r));locker=null
 await tab.getByRole('dialog').getByText(body.message,{exact:false}).waitFor()
 assert.deepEqual(state(),prior)
 await tab.screenshot({path:join(dir,'failed-restore.png')})
 await add('rollback-after-snapshot-before-head-update',{passed:true,lockedStatement:'INSERT INTO version_assets ...',pgPid:pid,response:body,status:response.status(),pgAfter:state(),dialog:await tab.getByRole('dialog').innerText()})
 let forwarded
 const intercept=async route=>{const r=await route.fetch();forwarded=await r.json();assert(r.ok());await route.abort('connectionreset')}
 await tab.route('**/history/1/restore',intercept)
 await restore.click()
 await until(()=>forwarded?.version===4,'历史恢复没有在服务端提交')
 await tab.getByRole('dialog').getByText('Failed to fetch',{exact:false}).waitFor()
 const undelivered=state()
 await add('history-ack-dropped',{serverReply:forwarded,dialog:await tab.getByRole('dialog').innerText(),pg:undelivered})
 await tab.unroute('**/history/1/restore',intercept)
 await restore.click();await tab.getByRole('dialog').waitFor({state:'hidden'})
 await tab.reload();await tab.locator('.tiptap p').waitFor()
 assert.equal(await tab.locator('.tiptap p').innerText(),'基线。')
 assert.deepEqual(state(),undelivered)
 assert.deepEqual(undelivered.versions[3].doc,undelivered.versions[0].doc)
 assert.deepEqual(undelivered.versions.slice(0,-1),prior.versions)
 assert.equal(wire.length,3);assert.equal(new Set(wire.map(r=>r.key)).size,1)
 await add('history-retry',{passed:true,pg:state(),restoreAttempts:wire,reopenedUI:await tab.locator('.tiptap').innerText()})
}catch(e){await add('failure',{error:String(e),stack:e.stack});await tab.screenshot({path:join(dir,'failure.png')}).catch(()=>{});process.exitCode=1}
finally{if(locker)locker.stdin.end('ROLLBACK;\n');await browser.close();await api.dispose()}
