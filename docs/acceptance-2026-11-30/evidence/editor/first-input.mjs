import {chromium,request} from 'playwright-core'
import {readFile,writeFile} from 'node:fs/promises'
import {fileURLToPath} from 'node:url'
const path=name=>fileURLToPath(new URL(name,import.meta.url)),primary=JSON.parse(await readFile(path('observations.json')))
const baseURL=process.env.E2E_ORIGIN,api=await request.newContext({baseURL,extraHTTPHeaders:{origin:baseURL}})
await api.post('/api/login',{data:{username:process.env.E2E_USER,password:process.env.E2E_PASSWORD}})
const browser=await chromium.launch({executablePath:'/usr/bin/chromium',args:['--no-sandbox','--disable-dev-shm-usage']})
const ctx=await browser.newContext({baseURL,viewport:{width:1440,height:900},storageState:await api.storageState()})
const p=await ctx.newPage(),result={id:primary.copy.id,runs:[]}
try{
 await p.goto('/p/'+primary.copy.id)
 const editor=p.locator('.tiptap[contenteditable=true]'),anchor=editor.locator(':scope > p').first()
 await anchor.waitFor()
 await p.evaluate(()=>{
   const identify=el=>el?.closest('.tiptap')?'正文':el?.tagName||''
   window.inputAudit=[]
   document.addEventListener('click',e=>{if(e.target.closest('.editor-option'))window.inputAudit.push({type:'choose',time:performance.now(),focus:identify(document.activeElement)})},true)
   for(const type of ['beforeinput','focusin'])document.addEventListener(type,e=>window.inputAudit.push({type,time:performance.now(),el:identify(e.target),text:e.data||undefined}),true)
 })
 for(let i=0;i<12;i++){
   const text=i<8?'快'+i:'稳'+i,waitForFocus=i>=8
   const before=await editor.locator('h2').evaluateAll(ns=>ns.map(n=>n.dataset.id))
   await anchor.hover({position:{x:5,y:5}})
   await p.getByRole('button',{name:'在块后插入'}).click()
   await p.getByRole('textbox',{name:'搜索内容块'}).fill('二级标题')
   await p.evaluate(()=>window.inputAudit=[])
   await p.getByRole('option').click()
   if(waitForFocus)await p.waitForFunction(()=>!!document.activeElement?.closest('.tiptap'))
   await p.keyboard.insertText(text)
   await p.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
   const inserted=await editor.locator('h2').evaluateAll((ns,before)=>ns.filter(n=>!before.includes(n.dataset.id)).map(n=>({id:n.dataset.id,text:n.textContent})),before)
   result.runs.push({text,waitForFocus,inserted,events:await p.evaluate(()=>window.inputAudit)})
 }
}finally{await writeFile(path('first-input.json'),JSON.stringify(result,null,2)+'\n');console.log(result.runs.map(r=>[r.text,r.inserted[0]?.text]));await browser.close();await api.dispose()}
