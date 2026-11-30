import assert from 'node:assert/strict'
import {chromium,request} from 'playwright-core'
const baseURL=process.env.E2E_ORIGIN, api=await request.newContext({baseURL})
await api.post('/api/login',{data:{username:process.env.E2E_USER,password:process.env.E2E_PASSWORD}})
const manual=(await(await api.get('/api/pages')).json()).find(p=>p.title==='风管机组装手册')
const browser=await chromium.launch({executablePath:'/usr/bin/chromium',args:['--no-sandbox']})
const result={id:manual.id,cold:[],warm:[],anchorAfterAllImageDecodes:null}
try{
 for(let i=0;i<10;i++){
 const ctx=await browser.newContext({baseURL,storageState:await api.storageState(),viewport:{width:1440,height:900}})
 try{
 const page=await ctx.newPage()
 for(const list of [result.cold,result.warm]){
 const start=performance.now()
 await page.goto('/p/'+manual.id,{waitUntil:'domcontentloaded'})
 const target=page.locator('.tiptap[contenteditable=true] > p').first()
 await target.click()
 await page.locator('.tiptap img').first().evaluate(async el=>el.decode())
 const ready=await target.evaluate(async e=>{
 const y=e.getBoundingClientRect().top;await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))
 return Math.abs(y-e.getBoundingClientRect().top)<1 && document.activeElement?.isContentEditable && e.contains(window.getSelection().anchorNode)
 })
 assert.equal(ready,true);list.push(Math.round(performance.now()-start))
 }
 if(i===0){
 const link=page.getByRole('button',{name:'电控盒安装',exact:true}).last();await link.click()
 const heading=page.locator('.tiptap h2').filter({hasText:'电控盒安装'}).first()
 const before=(await heading.boundingBox()).y
 await page.locator('.tiptap img').evaluateAll(images=>Promise.all(images.map(im=>{im.loading='eager';return im.decode()})))
 await page.waitForTimeout(250);const after=(await heading.boundingBox()).y
 result.anchorAfterAllImageDecodes={before,after,stillVisible:after>=0&&after<900}
 }
 }finally{await ctx.close()}
 }
 console.log(JSON.stringify(result,null,2))
}finally{await browser.close();await api.dispose()}
