import {chromium,request} from 'playwright-core'
import {fileURLToPath} from 'node:url'
import {writeFile} from 'node:fs/promises'
const dir=fileURLToPath(new URL('.',import.meta.url)),origin=process.env.E2E_ORIGIN,id=process.env.AUDIT_COPY
const api=await request.newContext({baseURL:origin,extraHTTPHeaders:{origin}})
const auth=await api.post('/api/login',{data:{username:process.env.E2E_USER,password:process.env.E2E_PASSWORD}})
if(!auth.ok())throw Error('Login failed')
const browser=await chromium.launch({executablePath:'/usr/bin/chromium',args:['--no-sandbox','--disable-dev-shm-usage']})
try {
 const page=await browser.newPage({baseURL:origin,storageState:await api.storageState(),viewport:{width:1440,height:900}})
 await page.goto('/p/'+id)
 const row=page.locator('[data-outline-id]').nth(45),key=await row.getAttribute('data-outline-id')
 await row.locator('.editor-outline-link').click({position:{x:11,y:9}})
 await page.keyboard.press('End')
 const snap=()=>page.evaluate(k=>{
   const sel=getSelection(),target=document.querySelector('.tiptap [data-id="'+k+'"]'),toggle=document.querySelector('.editor-outline-toggle')
   const active=document.activeElement
   return {focus:{tag:active.tagName,label:active.getAttribute('aria-label'),class:active.className},block:sel.anchorNode?.parentElement?.closest('[data-id]')?.dataset.id,offset:sel.anchorOffset,scrollTop:document.querySelector('.ws-document').scrollTop,blockY:target.getBoundingClientRect().y,existingText:target.textContent,toggleY:toggle.getBoundingClientRect().y}
 },key)
 const evidence={id,key,before:await snap()}
 await page.getByRole('button',{name:'收起大纲',exact:true}).click()
 evidence.closed=await snap()
 await page.screenshot({path:dir+'13-deep-after-close.png'})
 await page.getByRole('button',{name:'显示大纲',exact:true}).click()
 evidence.opened=await snap()
 await page.screenshot({path:dir+'14-back-to-top.png'})
 const typed='layout-focus-'+Date.now()
 await page.keyboard.type(typed)
 evidence.afterTyping=await snap();evidence.normalKeysInserted=evidence.afterTyping.existingText.includes(typed)
 await writeFile(dir+'right-outline.json',JSON.stringify(evidence,null,2)+'\n')
 console.log(JSON.stringify(evidence))
}finally{await api.dispose();await browser.close()}
