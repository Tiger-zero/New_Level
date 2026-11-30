import assert from 'node:assert/strict'
import {randomUUID,createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {readFile,writeFile,mkdir,mkdtemp} from 'node:fs/promises'
import {fileURLToPath} from 'node:url'
import {join} from 'node:path'
import {chromium,request} from 'playwright-core'
const root=fileURLToPath(new URL('./',import.meta.url)),out=join(root,'offline-'+new Date().toISOString().replaceAll(':','-'))
await mkdir(out,{recursive:true})
const project='jiance-audit-db',baseURL='http://127.0.0.1:18122'
assert.equal(process.env.COMPOSE_PROJECT_NAME,project)
const compose=(...args)=>execFileSync('docker',['compose','-p',project,...args],{encoding:'utf8'}).trim()
const pgHead=id=>Number(compose('exec','-T','postgres','psql','-XAt','-U','postgres','-d','longdoc','-c',"SELECT head_version FROM pages WHERE id='"+id+"'"))
const profile=await mkdtemp('/tmp/newlevel-storage-profile-')
const launch=()=>chromium.launchPersistentContext(profile,{executablePath:'/usr/bin/chromium',headless:true,baseURL,locale:'zh-CN',viewport:{width:1280,height:800},args:['--no-sandbox','--disable-dev-shm-usage']})
const sleep=ms=>new Promise(r=>setTimeout(r,ms)), records=[]
const put=()=>writeFile(join(out,'results.json'),JSON.stringify({profile,records},null,2))
const result=async r=>{assert(r.ok(),r.status()+' '+(await r.text()).slice(0,80));return r.json()}
const api=await request.newContext({baseURL})
await result(await api.post('/api/login',{data:{username:process.env.E2E_USER,password:process.env.E2E_PASSWORD}}))
const {id}=await result(await api.post('/api/pages',{data:{title:'离线、配额与重启验收 '+randomUUID().slice(0,8)}}))
const path='/p/'+id
let ctx,tab,stopped=false
const p=()=>tab.locator('.tiptap > p').first()
async function input(text){await p().click();await tab.keyboard.press('End');await tab.keyboard.insertText(text)}
async function local(){
 return tab.evaluate(async()=>{
   const d=await new Promise((res,rej)=>{const r=indexedDB.open('manual-workspace');r.onsuccess=()=>res(r.result);r.onerror=()=>rej(r.error)})
   const items=await new Promise((res,rej)=>{const r=d.transaction('items').objectStore('items').getAll();r.onsuccess=()=>res(r.result);r.onerror=()=>rej(r.error)})
   d.close()
   return items.filter(v=>v?.seq&&v.doc&&JSON.stringify(v.doc).includes('重启验收')).map(v=>({version:v.version,seq:v.seq,session:v.session,doc:v.doc}))
 })
}
async function screen(){
 return tab.evaluate(async()=>{
   let probe
   try{const r=await fetch('/api/health',{cache:'no-store',signal:AbortSignal.timeout(2500)});probe='HTTP '+r.status}catch(e){probe=e.name+': '+e.message}
   return {navigatorOnline:navigator.onLine,apiProbe:probe,swControlled:!!navigator.serviceWorker?.controller,
    status:document.querySelector('.ws-status')?.textContent,editor:document.querySelector('.tiptap')?.textContent,notices:Array.from(document.querySelectorAll('.ws-notice'),e=>e.textContent),url:location.pathname}
 })
}
const push=async(event,data)=>{records.push({at:new Date().toISOString(),event,id,...data});await put();console.log(event,JSON.stringify(data).slice(0,250))}
const launchPid=()=>execFileSync('ps',['-eo','pid,args'],{encoding:'utf8'}).split('\n').filter(l=>l.includes('--user-data-dir='+profile)&&!l.includes('--type=')&&!l.includes('ps -eo')).map(l=>Number(l.trim().split(' ')[0]))
async function test(name,fn){try{await fn();await push(name,{passed:true})}catch(e){await push(name,{passed:false,error:String(e),stack:e.stack})}}
try{
 ctx=await launch();await ctx.addCookies((await api.storageState()).cookies)
 tab=ctx.pages()[0];tab.setDefaultTimeout(6500);await tab.goto(path);await p().waitFor()
 await input('初始在线。')
 await tab.waitForFunction(()=>document.querySelector('.ws-status')?.textContent?.includes('已保存到服务器'))
 await tab.evaluate(()=>navigator.serviceWorker.ready);await tab.reload();await p().waitFor()
 const v=pgHead(id)
 await push('preconditions',{v,browserPid:launchPid(),screen:await screen()})
 await test('真实离线与禁用HTTP缓存重载',async()=>{
   await ctx.setOffline(true)
   compose('stop','-t','4','app');stopped=true
   await input('【重启验收：已写本机】')
   await tab.getByRole('status').filter({hasText:'草稿已存本机'}).waitFor()
   const before=await screen();await push('before-reload',{...before,pgHead:pgHead(id),draft:await local()})
   const cdp=await ctx.newCDPSession(tab)
   try {
     // The app origin is stopped independently of any browser emulation.
     await cdp.send('Network.enable');await cdp.send('Network.setCacheDisabled',{cacheDisabled:true})
     await tab.reload({waitUntil:'domcontentloaded'});await p().waitFor()
     const after=await screen();await push('network-cache-disabled-reload',{...after,pgHead:pgHead(id),draft:await local()})
     assert(after.apiProbe.includes('Error'));assert(after.editor.includes('重启验收'));assert.equal(pgHead(id),v)
     await tab.screenshot({path:join(out,'offline-reload.png')})
   }finally{await cdp.detach()}
 })
 await test('Chromium显式ignoreCache强制重载',async()=>{
   const cdp=await ctx.newCDPSession(tab)
   try {
     await cdp.send('Page.reload',{ignoreCache:true});await sleep(1500)
     const snap=await screen();await push('ignoreCache-result',snap)
     assert(snap.editor?.includes('重启验收')&&snap.apiProbe.includes('Error'),'忽略缓存重载后没有打开离线正文')
   }finally{await cdp.detach()}
 })
 await test('浏览器进程退出后离线恢复',async()=>{
   const old=launchPid()
   await ctx.close();ctx=await launch();await ctx.setOffline(true)
   tab=ctx.pages()[0];tab.setDefaultTimeout(7000)
   const next=launchPid()
   assert(old.length&&next.length&&old[0]!==next[0])
   await tab.goto(path,{waitUntil:'domcontentloaded'});await p().waitFor()
   const after=await screen(),draft=await local()
   assert(after.apiProbe.includes('Error'));assert(draft.some(d=>JSON.stringify(d.doc).includes('重启验收')))
   const found=tab.getByRole('button',{name:'找回其他草稿'})
   assert((after.editor||'').includes('重启验收')||await found.count())
   if(await found.count()){await found.click();assert(await tab.getByRole('dialog').getByRole('button',{name:'另存为新页'}).count()>0)}
   await tab.screenshot({path:join(out,'browser-restart-recovery.png')})
   await push('browser-restart',{oldPid:old,newPid:next,screen:after,draft,pgHead:pgHead(id)})
 })
 if(stopped){compose('start','app');stopped=false}
 await ctx.setOffline(false)
 for(let i=0;i<50;i++){try{if((await api.get('/api/health')).ok())break}catch{}await sleep(150)}
 await test('找回草稿后恢复到服务器',async()=>{
   let recover=tab.getByRole('dialog').getByRole('button',{name:'另存为新页'})
   if(!await recover.count()){
     const found=tab.getByRole('button',{name:'找回其他草稿'});if(await found.count())await found.click()
   }
   if(await recover.count()){await recover.first().click();await tab.waitForURL(u=>u.pathname.startsWith('/p/')&&u.pathname!==path)}
   const actual=new URL(tab.url()).pathname.slice(3)
   const after=await result(await api.get('/api/pages/'+actual))
   assert(JSON.stringify(after.doc).includes('重启验收'))
   await push('draft-recovered',{originalId:id,actual,version:after.version,doc:after.doc})
 })
 await test('IndexedDB配额故障与应急草稿下载',async()=>{
   const {id:qid}=await result(await api.post('/api/pages',{data:{title:'浏览器草稿配额验收'}}))
   await tab.goto('/p/'+qid);await p().waitFor();await ctx.setOffline(true)
   const cdp=await ctx.newCDPSession(tab)
   let mode='真实浏览器测试配额（CDP 限制为 1 字节）'
   try{
     await cdp.send('Storage.overrideQuotaForOrigin',{origin:baseURL,quotaSize:1})
     await input('【配额测试】'+'汉字'.repeat(16384))
     try {await tab.getByRole('button',{name:'下载草稿',exact:true}).waitFor({timeout:2200})}
     catch{
       mode='写入故障注入 DOMException QuotaExceededError'
       await tab.evaluate(()=>{const orig=IDBObjectStore.prototype.put;IDBObjectStore.prototype.put=function(value,key){if(String(key).includes('/draft/'))throw new DOMException('测试配额耗尽','QuotaExceededError');return orig.call(this,value,key)}})
       await input('【注入配额失败】')
     }
     const emergency=tab.getByRole('button',{name:'下载草稿',exact:true})
     await emergency.waitFor()
     const title=await tab.locator('.ws-status').innerText()
     const words=await tab.locator('.ws-notice').allTextContents()
     assert(words.some(t=>t.includes('本机存储失败')))
     assert(!title.includes('已保存到服务器'));assert.equal(pgHead(qid),1)
     const down=tab.waitForEvent('download');await emergency.click()
     const file=await down;await file.saveAs(join(out,'quota-draft.json'))
     const bytes=await readFile(join(out,'quota-draft.json'))
     const recovered=JSON.parse(bytes.toString())
     const visible=await p().textContent()
     assert.equal(recovered.doc.content[0].content[0].text,visible)
     await tab.screenshot({path:join(out,'quota-failure.png')})
     await push('quota-failure',{mode,qid,status:title,notices:words,download:file.suggestedFilename(),bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex'),pgHead:pgHead(qid)})
   }finally{await cdp.send('Storage.overrideQuotaForOrigin',{origin:baseURL}).catch(()=>{});await cdp.detach();await ctx.setOffline(false)}
 })
}finally{
 if(stopped)compose('start','app')
 await ctx?.close();await api.dispose();await put()
}
if(records.some(r=>r.passed===false))process.exitCode=1
