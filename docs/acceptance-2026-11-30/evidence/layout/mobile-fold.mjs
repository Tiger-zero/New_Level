import {chromium,request} from 'playwright-core'
import {writeFile} from 'node:fs/promises'
import {fileURLToPath} from 'node:url'

const out=fileURLToPath(new URL('.',import.meta.url))
const baseURL=process.env.E2E_ORIGIN,id=process.env.AUDIT_PAGE
const api=await request.newContext({baseURL,extraHTTPHeaders:{origin:baseURL}})
if(!(await api.post('/api/login',{data:{username:process.env.E2E_USER,password:process.env.E2E_PASSWORD}})).ok())throw Error('login failed')
const start=await (await api.get('/api/pages/'+id)).json()
const headings=start.doc.content.filter(n=>n.type==='heading')
const target=headings.findIndex(n=>n.content?.map(t=>t.text).join('')==='电控盒安装')
if(target<0)throw Error('missing target')
const parent=headings[target].attrs.id,child=headings[target+1].attrs.id
const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH||'/usr/bin/chromium',args:['--no-sandbox','--disable-dev-shm-usage']})
const storageState=await api.storageState()
const result={startedAt:new Date().toISOString(),browser:browser.version(),id,preVersion:start.version,parent,child,attempts:[]}
async function typography(p){
  const cdp=await p.context().newCDPSession(p)
  await cdp.send('DOM.enable');await cdp.send('CSS.enable')
  const root=(await cdp.send('DOM.getDocument')).root.nodeId
  const rows={}
  for(const [label,selector] of Object.entries({pageTitle:'.ws-doc-heading h1',paragraph:'.tiptap > p',h2:'.tiptap h2',h3:'.tiptap h3',outline:'.editor-outline-link',tree:'.ws-page-link span'})){
    const v=await p.locator(selector).first().evaluate(el=>{
      const c=getComputedStyle(el)
      return {text:el.textContent.slice(0,22),family:c.fontFamily,fontSize:c.fontSize,lineHeight:c.lineHeight,weight:c.fontWeight,ratio:parseFloat(c.lineHeight)/parseFloat(c.fontSize),width:el.getBoundingClientRect().width}
    })
    const {nodeId}=await cdp.send('DOM.querySelector',{nodeId:root,selector})
    const {fonts}=await cdp.send('CSS.getPlatformFontsForNode',{nodeId})
    rows[label]={...v,platformFonts:fonts.filter(f=>f.glyphCount>0).map(f=>({family:f.familyName,glyphs:f.glyphCount}))}
  }
  await cdp.detach()
  return rows
}
try {
  const desk=await browser.newContext({baseURL,storageState,locale:'zh-CN',viewport:{width:1440,height:900}})
  const page=await desk.newPage();await page.goto('/p/'+id);await page.locator('.tiptap > p').first().waitFor()
  result.desktopTypography=await typography(page)
  await desk.close()
  const phone=await browser.newContext({baseURL,storageState,locale:'zh-CN',viewport:{width:390,height:844},isMobile:true,hasTouch:true,deviceScaleFactor:1})
  const p=await phone.newPage();await p.goto('/p/'+id);await p.locator('.tiptap h2').first().waitFor()
  result.input=await p.evaluate(()=>({hoverNone:matchMedia('(hover:none)').matches,coarse:matchMedia('(pointer:coarse)').matches,maxTouchPoints:navigator.maxTouchPoints,viewport:[innerWidth,innerHeight]}))
  await p.evaluate(()=>{
    window.auditTouchLog=[]
    for(const type of ['pointerdown','pointerup','click'])document.addEventListener(type,e=>{
      const button=e.target.closest('button')
      window.auditTouchLog.push({type,pointer:e.pointerType||null,label:button?.getAttribute('aria-label')||button?.textContent?.trim()?.slice(0,35),row:e.target.closest('[data-outline-id]')?.dataset.outlineId})
    },true)
  })
  const drawer=p.locator('.editor-outline'),row=p.locator('[data-outline-id="'+parent+'"]'),sub=p.locator('.tiptap [data-id="'+child+'"]')
  async function state(){
    const result={drawer:await drawer.isVisible(),bodyChildVisible:await sub.isVisible(),hash:new URL(p.url()).hash}
    if(!result.drawer)return result
    Object.assign(result,await row.evaluate(el=>{
      const button=el.querySelector('.editor-outline-actions button'),actions=button.parentElement,r=button.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2,hit=document.elementFromPoint(x,y)?.closest('button')
      return {rowHover:el.matches(':hover'),rowFocusWithin:el.matches(':focus-within'),actionsOpacity:getComputedStyle(actions).opacity,pointerEvents:getComputedStyle(actions).pointerEvents,label:button.getAttribute('aria-label'),buttonRect:{x:r.x,y:r.y,width:r.width,height:r.height},tap:{x,y},hit:hit?.getAttribute('aria-label')||hit?.textContent?.trim()}
    }));return result
  }
  const shot=(name)=>p.screenshot({path:out+name+'.png',animations:'disabled'})
  for(let k=1;k<=3;k++){
    if(!await drawer.isVisible())await p.getByRole('button',{name:'显示大纲',exact:true}).tap()
    await row.waitFor();await p.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))))
    if(k===1){result.mobileTypography=await typography(p);await shot('15-touch-before-first-tap')}
    const before=await state()
    if(!(before.tap.y>0&&before.tap.y<844))throw Error('target outside screen')
    await p.touchscreen.tap(before.tap.x,before.tap.y)
    await p.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))))
    const after=await state()
    result.attempts.push({k,before,after})
    await shot('16-touch-after-tap-'+k)
    if(!after.bodyChildVisible)break
  }
  // Repeat from the drawer after folding, then use the visible title rather than the hidden action.
  if(result.attempts.some(a=>!a.after.bodyChildVisible)){
    if(!await drawer.isVisible())await p.getByRole('button',{name:'显示大纲',exact:true}).tap()
    const before=await state()
    await p.touchscreen.tap(before.tap.x,before.tap.y)
    await p.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))))
    result.expand={before,after:await state()}
    if(!await drawer.isVisible())await p.getByRole('button',{name:'显示大纲',exact:true}).tap()
    const titleBox=await row.locator('.editor-outline-link').boundingBox()
    await p.touchscreen.tap(titleBox.x+18,titleBox.y+titleBox.height/2)
    await p.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))))
    result.visibleTitle={tap:[titleBox.x+18,titleBox.y+titleBox.height/2],after:await state()}
    await p.getByRole('button',{name:'切换页面树',exact:true}).tap()
    result.mobileTypography.tree=(await typography(p)).tree
  }
  result.domEvents=await p.evaluate(()=>window.auditTouchLog)
  result.postVersion=(await (await api.get('/api/pages/'+id)).json()).version
  result.foldSucceeded=result.attempts.some(a=>a.after.bodyChildVisible===false)
  result.endedAt=new Date().toISOString()
  await writeFile(out+'mobile-fold.json',JSON.stringify(result,null,2)+'\n')
  console.log(JSON.stringify({input:result.input,attempts:result.attempts,events:result.domEvents,desk:result.desktopTypography,phone:result.mobileTypography},null,1))
  if(!result.foldSucceeded)process.exitCode=1
} finally{await browser.close();await api.dispose()}
