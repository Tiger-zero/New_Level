import {chromium,request} from 'playwright-core'
import {readFile,writeFile} from 'node:fs/promises'
import {fileURLToPath} from 'node:url'
const path=name=>fileURLToPath(new URL(name,import.meta.url)),primary=JSON.parse(await readFile(path('observations.json')))
const baseURL=process.env.E2E_ORIGIN,api=await request.newContext({baseURL,extraHTTPHeaders:{origin:baseURL}})
await api.post('/api/login',{data:{username:process.env.E2E_USER,password:process.env.E2E_PASSWORD}})
const browser=await chromium.launch({executablePath:'/usr/bin/chromium',args:['--no-sandbox','--disable-dev-shm-usage']})
const ctx=await browser.newContext({baseURL,viewport:{width:390,height:844},hasTouch:true,isMobile:true,storageState:await api.storageState()})
const p=await ctx.newPage(),result={id:primary.copy.id,viewport:{width:390,height:844},hasTouch:true}
try{
 await p.goto('/p/'+primary.copy.id)
 await p.getByRole('button',{name:'显示大纲'}).tap()
 const row=p.locator('.editor-outline.is-open [data-outline-id]').filter({has:p.getByRole('button',{name:'电控盒安装',exact:true})})
 await row.scrollIntoViewIfNeeded()
 const toggle=row.getByRole('button',{name:'折叠章节'})
 const b=await toggle.boundingBox();result.headingId=await row.getAttribute('data-outline-id')
 result.preTap=await toggle.evaluate(el=>{
  const r=el.getBoundingClientRect(),hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)
  return {owner:hit?.closest('button')?.className,toggleOpacity:getComputedStyle(el.parentElement).opacity,togglePointerEvents:getComputedStyle(el.parentElement).pointerEvents}
 })
 await p.screenshot({path:path('mobile-fold-before.png')})
 await p.touchscreen.tap(b.x+b.width/2,b.y+b.height/2)
 result.afterTap={drawerOpen:await p.locator('.editor-outline.is-open').count(),folded:await p.locator('.tiptap [data-id="'+result.headingId+'"]').getAttribute('data-folded'),hash:await p.evaluate(()=>location.hash)}
 const trace=await p.evaluate(()=>({width:innerWidth,height:innerHeight,touch:navigator.maxTouchPoints}))
 result.browser=trace
}finally{await writeFile(path('mobile-fold.json'),JSON.stringify(result,null,2)+'\n');console.log(result);await browser.close();await api.dispose()}
