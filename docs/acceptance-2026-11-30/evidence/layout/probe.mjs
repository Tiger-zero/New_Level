// Run against the isolated audit database after the performance run. Adds a single retained test copy.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {writeFile} from 'node:fs/promises'
import {fileURLToPath} from 'node:url'
import {chromium,request} from 'playwright-core'

const directory = fileURLToPath(new URL('.',import.meta.url))
const origin = process.env.E2E_ORIGIN, id=process.env.AUDIT_PAGE
if (!id || !origin) throw Error('AUDIT_PAGE and E2E_ORIGIN are required')
const api = await request.newContext({baseURL:origin,extraHTTPHeaders:{origin}})
async function json(response){if(!response.ok())throw Error('HTTP '+response.status()+' '+(await response.text()).slice(0,200));return response.json()}
await json(await api.post('/api/login',{data:{username:process.env.E2E_USER,password:process.env.E2E_PASSWORD}}))
const original=await json(await api.get('/api/pages/'+id))
const first=await json(await api.get('/api/pages/'+id+'/history/1'))
const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH||'/usr/bin/chromium',args:['--no-sandbox','--disable-dev-shm-usage']})
const shared={baseURL:origin,storageState:await api.storageState(),locale:'zh-CN',deviceScaleFactor:1}
const desktop=await browser.newContext({...shared,viewport:{width:1440,height:900}})
const mobile=await browser.newContext({...shared,viewport:{width:390,height:844},isMobile:true,hasTouch:true})
const tab=await desktop.newPage(), phone=await mobile.newPage()
tab.setDefaultTimeout(5000);phone.setDefaultTimeout(5000)
const records=[], environment={start:new Date().toISOString(),commit:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),browser:browser.version(),origin,main:id,sourceVersion:original.version,desktop:{width:1440,height:900},mobile:{width:390,height:844,touch:true,isMobile:true},unit:'CSS px，原点为 viewport 左上角'}
async function report(){await writeFile(directory+'layout.json',JSON.stringify({environment,records},null,2)+'\n')}
const b=(p,label)=>p.getByRole('button',{name:label,exact:true})
const node=(p,id)=>p.locator('.tiptap [data-id="'+id+'"]')
const head=(p,id)=>p.locator('[data-outline-id="'+id+'"]')
const titleOf=n=>n.content?.map(t=>t.text||'').join('')||''
const headings=original.doc.content.filter(n=>n.type==='heading')
const sec=headings.findIndex(n=>titleOf(n)==='电控盒安装')
const parent=await json(await api.get('/api/pages/'+original.parentId))
const imgs=[]
async function shot(p,name){const file=name+'.png';await p.screenshot({path:directory+file,animations:'disabled'});imgs.push(file);return file}
async function test(name,p,run){const evidence={}, at=imgs.length;let status='通过',error
  try{await run(evidence)}catch(e){status='失败';error=String(e).slice(0,1000);await shot(p,'issue-'+String(records.length+1)).catch(()=>{});await p.keyboard.press('Escape').catch(()=>{})}
  records.push({name,status,evidence,images:imgs.slice(at),error});await report();console.log(status,name,error||'')
}
async function go(p,pageId){await p.goto('/p/'+pageId);await p.locator('.tiptap h2').first().waitFor()}
async function box(locator){const r=await locator.boundingBox();return r&&Object.fromEntries(Object.entries(r).map(([k,v])=>[k,Math.round(v*10)/10]))}
async function frame(p){
  return p.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))))
}
const visible = (r,h) => r && r.y+r.height>50 && r.y<h
async function geom(p){const g={}
  for(const [k,s] of Object.entries({left:'.ws-sidebar',main:'.ws-main',prose:'.editor-paper',outline:'.editor-outline',top:'.ws-topbar',heading:'.ws-doc-heading h1',editor:'.tiptap',scroller:'.ws-document'}))g[k]=await box(p.locator(s))
  g.viewport=await p.evaluate(()=>({width:innerWidth,height:innerHeight,documentWidth:document.documentElement.scrollWidth}))
  return g
}
async function caret(p){return p.evaluate(()=>{
  const sel=getSelection(),el=sel?.anchorNode?.parentElement?.closest('[data-id]'), sc=document.querySelector('.ws-document')
  return {block:el?.dataset.id||null,offset:sel?.anchorOffset??null,editorFocused:!!document.activeElement?.closest('.tiptap'),scrollTop:sc.scrollTop,blockTop:el?.getBoundingClientRect().top}
})}
const authRead=()=>api.get('/api/pages/'+id).then(json)
try {
  await go(tab,id)
  await test('桌面默认三栏、页面名、阅读区宽度和边距',tab,async e=>{
    e.geometry=await geom(tab);e.title=await tab.locator('.ws-doc-heading').innerText()
    const {main,prose,outline,editor}=e.geometry
    e.separations={leftToText:prose.x-main.x,textToOutline:outline.x-(prose.x+prose.width)}
    assert(e.title===original.title && prose.width<=805 && prose.width>=750 && editor.width===prose.width)
    assert(e.geometry.left && e.separations.leftToText>30 && e.separations.textToOutline>30)
    await shot(tab,'01-desktop')
  })
  await test('顶栏面包屑、保存状态、历史与更多',tab,async e=>{
    e.crumb=await tab.locator('.ws-crumb').innerText();e.saved=await tab.locator('.ws-status').innerText()
    e.top=await box(tab.locator('.ws-topbar'));e.more=await box(b(tab,'更多操作'));e.history=await box(b(tab,'版本历史'))
    assert(e.crumb.includes(parent.title)&&e.crumb.includes(original.title)&&e.saved.includes('已保存到服务器'))
    await b(tab,'版本历史').click();await tab.locator('.ws-dialog .ws-list button').first().waitFor();e.versions=await tab.locator('.ws-dialog .ws-list button').count();assert(e.versions>=1);await tab.keyboard.press('Escape')
    await b(tab,'更多操作').click();e.actions=await tab.locator('.ws-topbar .ws-menu button').allTextContents();assert(e.actions.includes('宽版正文'));await tab.keyboard.press('Escape')
  })
  await test('宽版正文、居中与恢复默认宽度',tab,async e=>{
    await tab.setViewportSize({width:1600,height:900});await frame(tab)
    e.default=await geom(tab)
    await b(tab,'更多操作').click();await b(tab,'宽版正文').click();await frame(tab);e.wide=await geom(tab)
    await shot(tab,'02-wide')
    await b(tab,'更多操作').click();await b(tab,'标准宽度').click();e.restored=await geom(tab)
    assert(e.default.prose.width===800 && e.wide.prose.width>e.default.prose.width+60 && e.restored.prose.width===800)
    await tab.setViewportSize({width:1440,height:900})
  })
  await test('左树顶底入口、当前页与悬停行内入口',tab,async e=>{
    const side=tab.locator('.ws-sidebar'),row=tab.locator('.ws-row.chosen')
    e.controls={}
    for(const label of ['搜索工作区','新建页面','设置','回收站']){
      const item=side.getByRole('button',{name:new RegExp(label)}).first();e.controls[label]=await box(item);assert(e.controls[label])
    }
    assert(e.controls['设置'].y>700 && e.controls['回收站'].y>700 && e.controls['搜索工作区'].y<120)
    e.active=await row.locator('.ws-page-link').innerText();e.activeBg=await row.evaluate(el=>getComputedStyle(el).backgroundColor)
    await tab.mouse.move(900,10)
    e.before=await row.locator('.ws-actions').isVisible();await row.hover();e.hover=await row.locator('.ws-actions').isVisible()
    e.add=await box(b(row,'在「'+original.title+'」下新建子页'));await b(row,'管理「'+original.title+'」').click()
    e.menu=await row.locator('.ws-menu button').allTextContents();await shot(tab,'03-tree-actions');await tab.keyboard.press('Escape')
    assert(e.active===original.title && e.hover && !e.before && e.add && e.menu.includes('重命名')&&e.menu.includes('移动到…')&&e.menu.includes('移到回收站'))
  })
  await test('左树展开状态及最近文档',tab,async e=>{
    const parentRow=tab.locator('.ws-row').filter({has:b(tab,parent.title)})
    e.recent=await tab.locator('.ws-recents button').allTextContents();assert(e.recent.includes(original.title))
    await b(parentRow,'折叠 '+parent.title).click();assert.equal(await tab.locator('.ws-row.chosen').count(),0)
    await b(tab,'切换页面树').click();await b(tab,'切换页面树').click()
    e.stillCollapsed=await b(parentRow,'展开 '+parent.title).isVisible()
    await b(parentRow,'展开 '+parent.title).click();e.current=await tab.locator('.ws-row.chosen .ws-page-link').innerText();assert(e.stillCollapsed&&e.current===original.title)
  })
  await test('大纲源与层级缩进',tab,async e=>{
    const rows=await tab.locator('.editor-outline-row').evaluateAll(rows=>rows.map(r=>({id:r.dataset.outlineId,text:r.querySelector('.editor-outline-link').textContent,indent:parseFloat(getComputedStyle(r).paddingLeft)})))
    e.total=rows.length;e.level2=rows[sec];e.level3=rows[sec+1];e.inDocOrder=rows.map(r=>r.id).join()===headings.map(n=>n.attrs.id).join()
    assert(rows.length===100&&e.inDocOrder&&e.level3.indent>e.level2.indent)
  })
  await test('大纲点击定位、正文滚动后更新当前章节',tab,async e=>{
    const initial=headings[sec+1].attrs.id,target=headings[51].attrs.id
    await head(tab,initial).locator('.editor-outline-link').click({position:{x:12,y:9}});await frame(tab)
    e.clicked={target:initial,hash:new URL(tab.url()).hash,at:await box(node(tab,initial)),current:await tab.locator('.editor-outline-row.active').getAttribute('data-outline-id')}
    assert(e.clicked.hash==='#b-'+initial&&e.clicked.current===initial&&visible(e.clicked.at,900))
    await node(tab,target).evaluate(el=>el.scrollIntoView({block:'start'}));await frame(tab)
    await tab.waitForFunction(id=>document.querySelector('.editor-outline-row.active')?.dataset.outlineId===id,target,{timeout:1500})
    e.scroll={target,current:await tab.locator('.editor-outline-row.active').getAttribute('data-outline-id'),at:await box(node(tab,target))};await shot(tab,'04-scroll-current')
  })
  await test('折叠后搜索子标题、展开祖先并跳转',tab,async e=>{
    const pr=headings[sec],sub=headings[sec+1],key=titleOf(sub)
    await head(tab,pr.attrs.id).hover();await b(head(tab,pr.attrs.id),'折叠章节').click()
    e.fold={source:pr.attrs.id,sub:sub.attrs.id,hidden:!await node(tab,sub.attrs.id).isVisible()}
    await b(tab,'搜索').click();await tab.getByRole('searchbox').fill(key)
    const result=tab.locator('.ws-results button').filter({has:tab.getByText(original.title,{exact:true})}).filter({hasText:key}).first()
    e.query=key;e.result=await result.innerText()
    await result.click();await tab.waitForFunction(id=>location.hash==='#b-'+id,sub.attrs.id,{timeout:2500});await frame(tab)
    e.after={hash:new URL(tab.url()).hash,at:await box(node(tab,sub.attrs.id)),visible:await node(tab,sub.attrs.id).isVisible()}
    assert(e.fold.hidden && e.after.visible && visible(e.after.at,900))
    await shot(tab,'05-search-expanded')
  })
  await test('桌面/手机断点和侧栏、中栏宽度',tab,async e=>{
    e.byWidth={}
    for(const w of [1280,1001,1000,761,760,390]){
      await tab.setViewportSize({width:w,height:900});await frame(tab);e.byWidth[w]=await geom(tab)
    }
    const g=e.byWidth
    assert(g[1001].left.width===244&&g[1000].left.width===206&&g[761].left&&g[761].outline&&!g[760].left&&!g[760].outline)
    await tab.setViewportSize({width:1440,height:900});await frame(tab)
  })
  await go(phone,id)
  await test('手机点击页面树抽屉、当前页、触屏搜索',phone,async e=>{
    e.default=await geom(phone);e.contentEditable=await phone.locator('.tiptap').getAttribute('contenteditable');assert(!e.default.left&&!e.default.outline&&e.contentEditable==='false')
    await b(phone,'切换页面树').tap();e.drawer=await box(phone.locator('.ws-sidebar'));assert(e.drawer.width<390)
    e.current=await phone.locator('.ws-row.chosen .ws-page-link').innerText();await shot(phone,'06-mobile-tree')
    await phone.locator('.ws-row.chosen .ws-page-link').tap();e.closed=!await phone.locator('.ws-sidebar').isVisible()
    await b(phone,'搜索').tap();await phone.getByRole('searchbox').fill(titleOf(headings[sec+1]))
    const hit=phone.locator('.ws-results button').filter({has:phone.getByText(original.title,{exact:true})}).filter({hasText:titleOf(headings[sec+1])}).first()
    await hit.tap();await frame(phone)
    e.search={hash:new URL(phone.url()).hash,at:await box(node(phone,headings[sec+1].attrs.id))};assert(e.closed&&e.search.hash==='#b-'+headings[sec+1].attrs.id&&visible(e.search.at,844))
  })
  await test('手机触屏打开大纲、跳转及自动收起',phone,async e=>{
    await phone.locator('.ws-document').evaluate(el=>el.scrollTop=0);await frame(phone)
    await b(phone,'显示大纲').tap();e.drawer=await box(phone.locator('.editor-outline.is-open'));assert(e.drawer.width<390)
    await shot(phone,'07-mobile-outline');const target=headings[sec].attrs.id
    await head(phone,target).locator('.editor-outline-link').tap();await frame(phone)
    e.closed=!await phone.locator('.editor-outline').isVisible();e.hash=new URL(phone.url()).hash;e.at=await box(node(phone,target));assert(e.closed&&e.hash==='#b-'+target&&visible(e.at,844))
  })
  // Work needing writes uses its own page with remapped block IDs and shared original asset IDs.
  const doc=structuredClone(first.doc)
  function remap(n){if(n.attrs?.id)n.attrs.id=randomUUID();n.content?.forEach(remap)}remap(doc)
  const cols=20, row=i=>({type:'tableRow',attrs:{id:randomUUID()},content:Array.from({length:cols},(_,j)=>({type:i===0?'tableHeader':'tableCell',attrs:{id:randomUUID(),colspan:1,rowspan:1,colwidth:[130]},content:[{type:'paragraph',attrs:{id:randomUUID()},content:[{type:'text',text:i===0?'工序参数 '+(j+1):'装配测量记录 '+(i+1)+'–'+(j+1)}]}]}))})
  const wideTable={type:'table',attrs:{id:randomUUID()},content:[row(0),row(1),row(2)]}
  doc.content.splice(2,0,wideTable)
  const title='布局验收副本 · 风管机组装手册 · 超长页面名称用于检查左侧树的省略显示以及手机页面正文换行与横向滚动边界'
  let clone=process.env.AUDIT_COPY
  if(clone) {
    const extant=await json(await api.get('/api/pages/'+clone+'/history/1'));doc.content=extant.doc.content;wideTable.attrs.id=doc.content[2].attrs.id
  } else clone=(await json(await api.post('/api/pages',{data:{title,doc,parentId:original.parentId}}))).id
  environment.copy={id:clone,title,addedTableId:wideTable.attrs.id,columns:cols,colWidth:130,baseline:1}
  await go(tab,clone)
  await test('长页名省略、完整提示与最近页切换',tab,async e=>{
    const row=tab.locator('.ws-row.chosen .ws-page-link')
    e.name=await row.getAttribute('title')
    e.clip=await row.locator('span').evaluate(el=>({width:el.clientWidth,content:el.scrollWidth,mode:getComputedStyle(el).textOverflow,wrap:getComputedStyle(el).whiteSpace}))
    e.header=await tab.locator('.ws-doc-heading h1').innerText();assert(e.name===title && e.header===title && e.clip.width<e.clip.content && e.clip.mode==='ellipsis')
    const recent=tab.locator('.ws-recents');e.recent=await recent.locator('button').allTextContents();await recent.getByRole('button',{name:original.title,exact:true}).click()
    await tab.locator('.ws-doc-heading h1').getByText(original.title,{exact:true}).waitFor()
    assert(new URL(tab.url()).pathname==='/p/'+id);await recent.getByRole('button',{name:title,exact:true}).click()
    await tab.locator('.ws-doc-heading h1').getByText(title,{exact:true}).waitFor()
    await shot(tab,'08-long-title')
  })
  const copyHead=doc.content.filter(n=>n.type==='heading')[45]
  async function prepareCaret(){await head(tab,copyHead.attrs.id).locator('.editor-outline-link').click({position:{x:12,y:9}});await tab.keyboard.press('End');await frame(tab);return caret(tab)}
  await test('收放左树保持光标、可见编辑位置和输入',tab,async e=>{
    e.before=await prepareCaret();await b(tab,'切换页面树').click();await frame(tab);e.closed=await caret(tab)
    await b(tab,'切换页面树').click();await frame(tab);e.after=await caret(tab)
    assert(e.before.editorFocused&&[e.closed,e.after].every(sel=>sel.editorFocused&&sel.offset===e.before.offset&&sel.block===e.before.block && sel.blockTop>-80 && sel.blockTop<900))
    const marker='（收放左栏后续写验证）';await tab.keyboard.insertText(marker);await tab.waitForFunction(([id,s])=>document.querySelector('.tiptap [data-id="'+id+'"]').textContent.includes(s),[e.before.block,marker])
    e.typed=marker
  })
  await test('F8 专注模式隐藏双栏、恢复状态并续写',tab,async e=>{
    e.before=await prepareCaret();await tab.keyboard.press('F8');await frame(tab)
    e.focus=await geom(tab);e.anchor=await caret(tab);e.exit=await box(b(tab,'退出专注模式'));await shot(tab,'09-focus')
    assert(!e.focus.left&&!e.focus.outline&&e.exit&&e.anchor.block===e.before.block&&e.anchor.offset===e.before.offset)
    await tab.keyboard.press('F8');await frame(tab);e.after=await geom(tab);e.resume=await caret(tab)
    assert(e.after.left&&e.after.outline&&e.resume.editorFocused&&e.resume.block===e.before.block&&e.resume.offset===e.before.offset)
    const marker='（退出专注后续写验证）';await tab.keyboard.insertText(marker);await frame(tab)
    e.text=await node(tab,e.before.block).innerText();assert(e.text.includes(marker))
  })
  await test('独立收起再展开右侧大纲后直接续写',tab,async e=>{
    e.before=await prepareCaret();await b(tab,'收起大纲').click();e.closed=!await tab.locator('.editor-outline').isVisible();await frame(tab)
    e.afterClose=await caret(tab);await b(tab,'显示大纲').click();await frame(tab);e.afterOpen=await caret(tab)
    const marker='（切换右栏后续写验证）';await tab.keyboard.insertText(marker);e.typed=(await node(tab,e.before.block).innerText()).includes(marker)
    e.visible=await box(node(tab,e.before.block));assert(e.closed&&e.typed&&e.afterOpen.editorFocused&&visible(e.visible,900))
  })
  await go(phone,clone)
  await test('手机长页名换行、页树省略',phone,async e=>{
    e.title=await phone.locator('.ws-doc-heading h1').evaluate(el=>({text:el.textContent,width:el.clientWidth,scrollWidth:el.scrollWidth,height:el.clientHeight,line:parseFloat(getComputedStyle(el).lineHeight),screen:innerWidth}))
    await b(phone,'切换页面树').tap();e.nav=await phone.locator('.ws-row.chosen .ws-page-link span').evaluate(el=>({text:el.textContent,width:el.clientWidth,scrollWidth:el.scrollWidth,mode:getComputedStyle(el).textOverflow}))
    await phone.locator('.ws-row.chosen .ws-page-link').tap();await shot(phone,'10-mobile-title')
    assert(e.title.height>e.title.line*1.8 && e.title.width===e.title.scrollWidth&&e.nav.mode==='ellipsis'&&e.nav.text===title&&e.nav.width<e.nav.scrollWidth)
  })
  await test('手机 20 列宽表，触屏水平滑动应限于表格',phone,async e=>{
    const tbl=phone.locator('.tiptap table').first()
    await tbl.evaluate(el=>el.scrollIntoView({block:'center'}));await frame(phone)
    const geometry=()=>tbl.evaluate(el=>{
      const ancestors=[];let n=el
      do {const r=n.getBoundingClientRect();ancestors.push({tag:n.tagName,class:n.className,width:n.clientWidth,scrollWidth:n.scrollWidth,scrollLeft:n.scrollLeft,x:r.x,y:r.y,height:r.height,overflowX:getComputedStyle(n).overflowX});n=n.parentElement}while(n)
      const cols=Array.from(el.rows[0].cells).map(c=>({x:c.getBoundingClientRect().x,width:c.clientWidth,text:c.textContent}))
      return {ancestors,cols}
    })
    e.before=await geometry();await shot(phone,'11-mobile-table-before')
    const r=await box(tbl),top=Math.min(740,Math.max(90,r.y+30))
    const cdp=await mobile.newCDPSession(phone)
    await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:340,y:top}]})
    for(let x=310;x>40;x-=25){await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x,y:top}]});await phone.waitForTimeout(16)}
    await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});await phone.waitForTimeout(200);await cdp.detach()
    e.gesture={from:[340,top],to:[60,top],device:'Chromium CDP touch'};e.after=await geometry();await shot(phone,'12-mobile-table-after')
    e.tableScrolled=e.after.ancestors.some((v,i)=>v.class.includes('tableWrapper')&&v.scrollLeft>e.before.ancestors[i].scrollLeft)
    e.pageMoved=e.after.ancestors.some((v,i)=>['ws-document','ws-main','ws-app'].some(cls=>v.class.split(' ').includes(cls))&&v.scrollLeft!==e.before.ancestors[i].scrollLeft)
    assert(e.tableScrolled&&!e.pageMoved)
  })
  environment.mainVersionAfter=(await authRead()).version
  environment.copyVersionAfter=(await json(await api.get('/api/pages/'+clone))).version
} finally {
  environment.end=new Date().toISOString();await report();await browser.close();await api.dispose()
}

if(records.some(item=>item.status==='失败')) process.exitCode=1
