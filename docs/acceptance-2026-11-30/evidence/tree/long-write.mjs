import { chromium,request } from 'playwright-core'
import assert from 'node:assert/strict'
const baseURL=process.env.E2E_ORIGIN, api=await request.newContext({baseURL})
assert.ok((await api.post('/api/login',{data:{username:process.env.E2E_USER,password:process.env.E2E_PASSWORD}})).ok())
const manual=(await (await api.get('/api/pages')).json()).find(x=>x.title==='风管机组装手册')
const doc=(await (await api.get('/api/pages/'+manual.id+'/history/1')).json()).doc
function remap(n){if(n.attrs?.id)n.attrs.id=crypto.randomUUID();n.content?.forEach(remap)}remap(doc)
const page=await api.post('/api/pages',{data:{title:'按键草稿写量检查',doc}});assert.equal(page.status(),201);const {id}=await page.json()
const browser=await chromium.launch({executablePath:'/usr/bin/chromium',args:['--no-sandbox']})
const ctx=await browser.newContext({baseURL,storageState:await api.storageState()})
await ctx.addInitScript(()=>{
 window.observedPuts=[]
 const original=IDBObjectStore.prototype.put
 IDBObjectStore.prototype.put=function(value,key){
  if(typeof key==='string'&&key.includes('/draft/'))window.observedPuts.push([value.seq,value.doc?.content?.length,JSON.stringify(value.doc).length])
  return original.apply(this,arguments)
 }
})
try{
 const p=await ctx.newPage();await p.goto('/p/'+id);const first=p.locator('.tiptap > p').first();await first.click();await p.keyboard.press('End')
 for (const ch of ['甲','乙','丙']) await p.keyboard.insertText(ch)
 await p.waitForTimeout(1300);console.log('page',id,'top-level blocks',doc.content.length,'IDB writes [seq,top-level blocks,serialized size in UTF-16 code units]',await p.evaluate(()=>window.observedPuts))
 await p.goto('/');await p.waitForURL('**/p/'+id);console.log('PASS / 重开最近当前页',id)
}finally{await browser.close();await api.dispose()}
