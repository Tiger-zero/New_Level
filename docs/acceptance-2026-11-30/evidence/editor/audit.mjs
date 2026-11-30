/*
 * Re-run against a disposable instance with E2E_ORIGIN, E2E_USER and
 * E2E_PASSWORD set. Pass the ID of the untouched 50,000-character manual.
 * The API only clones the fixture and reads committed results. All edits,
 * uploads, clipboard pastes and undo operations use actual Chromium controls.
 */
import { chromium, request } from 'playwright-core'
import assert from 'node:assert/strict'
import { randomUUID, createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname,join } from 'node:path'
import { diagram } from '../../../../tests/e2e/manual.mjs'
const folder=dirname(fileURLToPath(import.meta.url)), srcId=process.argv[2]
const baseURL=process.env.E2E_ORIGIN
const api=await request.newContext({baseURL,extraHTTPHeaders:{origin:baseURL}})
async function json(response){assert(response.ok(),response.status()+' '+(await response.text()).slice(0,200));return response.json()}
await json(await api.post('/api/login',{data:{username:process.env.E2E_USER,password:process.env.E2E_PASSWORD}}))
const source=await json(await api.get('/api/pages/'+srcId+'/history/1'))
const copy=structuredClone(source.doc), mapping=new Map()
function roam(n,fn){fn(n);(n.content||[]).forEach(c=>roam(c,fn))}
roam(copy,n=>{if(n.attrs?.id){const id=randomUUID();mapping.set(n.attrs.id,id);n.attrs.id=id}})
roam(copy,n=>{for(const m of n.marks||[]){if(m.type==='link')m.attrs.href=m.attrs.href.replace(/#b-([\w-]+)/,(_,id)=>'#b-'+(mapping.get(id)||id))}})
const {id}=await json(await api.post('/api/pages',{data:{title:'验收·块编辑（完整手册副本）',doc:copy}}))
const read=()=>api.get('/api/pages/'+id).then(json)
const browser=await chromium.launch({executablePath:'/usr/bin/chromium',args:['--no-sandbox','--disable-dev-shm-usage'],headless:true})
const context=await browser.newContext({baseURL,locale:'zh-CN',viewport:{width:1440,height:900},storageState:await api.storageState(),permissions:['clipboard-read','clipboard-write']})
const page=await context.newPage()
page.setDefaultTimeout(3000)
await page.goto('/p/'+id)
const ed=page.locator('.tiptap[contenteditable=true]')
await ed.waitFor()
const allIds=()=>ed.locator(':scope > *').evaluateAll(nodes=>nodes.map(n=>n.dataset.id || n.querySelector('[data-id]')?.dataset.id))
const block=id=>ed.locator('[data-id="'+id+'"]').first()
const btn=(n)=>page.getByRole('button',{name:n,exact:true})
const shot=name=>page.screenshot({path:join(folder,name+'.png'),animations:'disabled'})
const status=page.locator('.ws-status')
const srcAssets=copy.content.filter(n=>n.type==='image').map(n=>n.attrs.assetId)
const sha=s=>createHash('sha256').update(s).digest('hex')
const han=doc=>{let count=0;roam(doc,n=>count+=(n.text||'').match(/\p{Script=Han}/gu)?.length||0);return count}
const results={baseline:'253a16e',suite:'块编辑实际入口',started:new Date().toISOString(),browser:browser.version(),viewport:{width:1440,height:900},source:{id:srcId,version:source.version,hash:sha(JSON.stringify(source.doc)),han:han(source.doc),headings:copy.content.filter(n=>n.type==='heading').length,images:srcAssets.length},copy:{id,hash:sha(JSON.stringify(copy)),remappedBlockIds:mapping.size,assetIds:srcAssets,fixture:'正文原样，块 UUID 重分配，附件与原手册共享'},tests:[]}
const resultsPath=join(folder,'observations.json')
async function record(){await writeFile(resultsPath,JSON.stringify(results,null,2)+'\n')}
async function check(name,action){
 const item={name};results.tests.push(item)
 try{item.observed=await action();item.status='通过';console.log('PASS',name)}
 catch(e){item.status='失败';item.error=String(e).slice(0,1150);item.screenshot='failure-'+results.tests.length+'.png';await shot('failure-'+results.tests.length);console.log('FAIL',name,item.error)}
 await record()
 // Close transient menus so an unexpected previous outcome cannot drive the next case.
 await page.keyboard.press('Escape');await page.locator('.ws-doc-heading h1').click({timeout:1500}).catch(()=>{})
}
const first=copy.content.find(n=>n.type==='paragraph').attrs.id
async function hover(id){
 await block(id).scrollIntoViewIfNeeded()
 await block(id).hover({position:{x:6,y:5}})
 await btn('在块后插入').waitFor()
}
async function picker(anchor,label,method='plus'){
 if(method==='plus'){await hover(anchor);await btn('在块后插入').click()}
 else{await block(anchor).click();await btn('插入').click()}
 const search=page.getByRole('textbox',{name:'搜索内容块'})
 await search.fill(label)
 const option=page.getByRole('option').filter({hasText:label}).first()
 return option
}
async function paragraph(marker,anchor=first){
 const option=await picker(anchor,'正文')
 await option.click();await page.waitForFunction(()=>!!document.activeElement?.closest('.tiptap'));await page.keyboard.insertText(marker)
 return await ed.locator('p').filter({hasText:marker}).last().getAttribute('data-id')
}
async function menu(anchor,action){
 await hover(anchor);await btn('块操作与拖动').click();await page.getByRole('menuitem',{name:action,exact:true}).click()
}
async function saved(predicate){
 for(let i=0;i<30;i++){const snapshot=await read();if(predicate(snapshot.doc))return snapshot;await new Promise(r=>setTimeout(r,180))}
 throw Error('服务端在检查窗口内未持久化预期正文；界面状态'+await status.innerText())
}
function find(doc,p){const hits=[];roam(doc,n=>{if(p(n))hits.push(n)});return hits}
function textOf(n){return n?.text||(n?.content||[]).map(textOf).join('')}
const markers=new Map()
for(const [label,type,level] of [['正文','paragraph'],...['一','二','三','四','五','六'].map((s,i)=>[s+'级标题','heading',i+1]),['无序列表','bulletList'],['有序列表','orderedList'],['待办列表','taskList'],['引用','blockquote'],['代码块','codeBlock']]){
 await check('加号菜单插入'+label,async()=>{
   const option=await picker(first,label);await option.click()
   await page.waitForFunction(()=>!!document.activeElement?.closest('.tiptap'))
   const marker='验收'+label+'字符';await page.keyboard.insertText(marker)
   const snap=await saved(doc=>find(doc,n=>n.type===type&&(!level||n.attrs?.level===level)&&textOf(n)===marker).length>0)
   const node=find(snap.doc,n=>n.type===type&&textOf(n)===marker)[0];markers.set(label,node.attrs.id)
   return {label,type:node.type,id:node.attrs.id,level:node.attrs.level??null,text:textOf(node),version:snap.version}
 })
}
await check('待办复选框保存勾选状态',async()=>{
 const task=block(markers.get('待办列表')).getByRole('checkbox')
 await task.check();const snap=await saved(doc=>find(doc,n=>n.type==='taskItem'&&n.attrs?.checked&&textOf(n)==='验收待办列表字符').length)
 return {checked:await task.isChecked(),version:snap.version}
})
await check('工具栏插入普通表格；单元格输入、增删行列',async()=>{
 await block(first).click()
 await btn('插入表格').click()
 const table=ed.locator('table').first(),tid=await table.getAttribute('data-id')
 const shape=()=>table.evaluate(t=>[t.rows.length,t.rows[0].cells.length])
 assert.deepEqual(await shape(),[3,3]);await table.locator('tr').nth(1).locator('td').nth(1).click()
 await page.keyboard.insertText('表格格内编号')
 const history=[await shape()]
 for(const [label,want] of [['增加一行',[4,3]],['增加一列',[4,4]],['删除行',[3,4]],['删除列',[3,3]]]){
   await btn(label).click();history.push(await shape());assert.deepEqual(history.at(-1),want)
 }
 await table.locator('tr').last().locator('td').last().click();await page.keyboard.insertText('表格末格验收')
 const snap=await saved(doc=>find(doc,n=>n.type==='table'&&n.attrs.id===tid&&textOf(n).includes('表格末格验收')).length)
 await shot('table');return {id:tid,shapes:history,version:snap.version,cell:'表格末格验收'}
})
const png=diagram(67)
await check('工具栏插图；真实文件选择、上传与浏览器解码',async()=>{
 const count=await ed.locator('img').count()
 await block(first).click()
 const chosen=page.waitForEvent('filechooser');await btn('插入图片').click()
 await (await chosen).setFiles({name:'验收上传.png',mimeType:'image/png',buffer:png})
 const image=ed.getByAltText('验收上传.png');await image.waitFor()
 await image.evaluate(img=>img.decode())
 assert.equal(await ed.locator('img').count(),count+1)
 const src=await image.getAttribute('src')
 const snap=await saved(doc=>find(doc,n=>n.type==='image'&&n.attrs.src===src).length)
 return {src,dimensions:await image.evaluate(i=>[i.naturalWidth,i.naturalHeight]),version:snap.version,sha256:sha(png)}
})
const fileText='附件验收：这份文件用于检验失败后刷新重试。'
await check('加号菜单插入附件；上传中断后刷新重试、下载逐字节比对',async()=>{
 await page.route('**/api/assets',route=>route.request().method()==='POST'?route.abort('failed'):route.continue())
 try{
  const option=await picker(first,'附件')
  const chosen=page.waitForEvent('filechooser');await option.click()
  await (await chosen).setFiles({name:'附件验收.txt',mimeType:'text/plain',buffer:Buffer.from(fileText)})
  await page.locator('.editor-notice').filter({hasText:'文件尚未插入'}).waitFor()
  await shot('failed-upload')
  await page.reload();await ed.waitFor()
  await page.locator('.editor-uploads').getByText('附件验收.txt').waitFor()
  await shot('pending-after-reload')
 }finally{await page.unroute('**/api/assets')}
 await btn('重试').click()
 const a=ed.getByRole('link',{name:'附件验收.txt'});await a.waitFor()
 const href=await a.getAttribute('href'),response=await context.request.get(href)
 assert.equal(await response.text(),fileText)
 const snap=await saved(d=>find(d,n=>n.type==='attachment'&&n.attrs.name==='附件验收.txt').length)
 return {href,readable:true,sha256:sha(await response.body()),version:snap.version}
})
await check('段首 / 键盘与搜索；方向键、回车、Esc，工具栏插入菜单',async()=>{
 const a=await paragraph('斜杠后续文字')
 await block(a).click();await page.keyboard.press('Home');await page.keyboard.insertText('/')
 const box=page.getByRole('listbox',{name:'插入内容块'});await box.waitFor()
 const selected=()=>box.locator('[aria-selected=true]').innerText()
 const begin=await selected();await page.keyboard.press('ArrowDown');const down=await selected()
 await page.keyboard.press('ArrowUp');assert.equal(await selected(),begin)
 await page.keyboard.press('Escape');assert.equal(await box.count(),0)
 await page.keyboard.press('Backspace');await page.keyboard.insertText('/biaoti')
 const options=await box.getByRole('option').allTextContents();assert(options.length>=3)
 await page.keyboard.press('ArrowDown');await shot('slash-keyboard-search')
 await page.keyboard.press('Enter')
 assert.equal(await ed.locator('h2').filter({hasText:'斜杠后续文字'}).count(),1)
 const option=await picker(a,'引用','toolbar');await option.click()
 const snap=await saved(d=>find(d,n=>n.type==='blockquote'&&textOf(n).includes('斜杠后续文字')).length)
 return {begin,down,searchResults:options,afterEnter:'H2',toolbar:'工具栏→插入→引用',version:snap.version}
})
await check('选区浮动工具栏；选中文字、加粗、斜体、新增链接',async()=>{
 const id=await paragraph('浮动选区验收甲乙丙丁')
 const select=async()=>{await block(id).click();await page.keyboard.press('Home');for(let i=0;i<4;i++) await page.keyboard.press('Shift+ArrowRight')}
 await select();await page.getByRole('toolbar',{name:'选区格式'}).waitFor();await shot('selection-toolbar')
 await btn('选区加粗').click()
 await select();await btn('选区斜体').click()
 await select();await btn('选区链接').click()
 const dialog=page.getByRole('dialog',{name:'编辑链接'})
 await dialog.getByRole('textbox').fill('/p/'+srcId);await dialog.getByRole('button',{name:'应用'}).click()
 const snap=await saved(d=>find(d,n=>n.attrs?.id===id&&n.content?.some(t=>t.marks?.length===3)).length)
 const n=find(snap.doc,n=>n.attrs?.id===id)[0]
 return {id,selectedText:n.content[0].text,marks:n.content[0].marks}
})
await check('块菜单复制链接、创建副本、删除；移除再撤销恢复原 ID',async()=>{
 const a=await paragraph('块操作专用原文')
 await menu(a,'复制块链接')
 const href=await page.evaluate(()=>navigator.clipboard.readText());assert.equal(href,baseURL+'/p/'+id+'#b-'+a)
 await menu(a,'创建块副本')
 const handles=await ed.locator('p').filter({hasText:'块操作专用原文'}).evaluateAll(ns=>ns.map(n=>n.dataset.id))
 assert.equal(handles.length,2);assert.equal(handles[0],a);assert.notEqual(handles[1],a)
 await saved(d=>find(d,n=>n.attrs?.id===handles[1]).length)
 await menu(handles[1],'删除此块');assert.equal(await block(handles[1]).count(),0)
 await btn('撤销').click();await block(handles[1]).waitFor()
 await btn('重做').click();assert.equal(await block(handles[1]).count(),0)
 const snap=await saved(d=>find(d,n=>n.attrs?.id===a).length===1&&!find(d,n=>n.attrs?.id===handles[1]).length)
 return {original:a,duplicate:handles[1],href,version:snap.version}
})
await check('真实拖动；插入线几何、移动原 ID、撤销/重做',async()=>{
 const a=await paragraph('拖动甲起点')
 const b=await paragraph('拖动乙目标',a)
 const previous=await allIds()
 await hover(a)
 const grip=await btn('块操作与拖动').boundingBox(),target=await block(b).boundingBox()
 const x=grip.x+grip.width/2,y=grip.y+grip.height/2
 await page.mouse.move(x,y);await page.mouse.down()
 try{
   await page.mouse.move(x+8,y,{steps:5})
   await page.mouse.move(target.x+20,target.y+target.height*.8,{steps:12})
   await page.mouse.move(target.x+21,target.y+target.height*.82)
   await page.locator('.editor-drop-line').waitFor()
   const line=await page.locator('.editor-drop-line').boundingBox()
   const currentTarget=await block(b).boundingBox()
   const error=Math.abs(line.y-currentTarget.y-currentTarget.height)
   assert(error<4,'落点误差 '+error+'px')
   await shot('drag-valid-target');await page.mouse.up()
   const after=await allIds()
   assert.equal(after.indexOf(a),after.indexOf(b)+1)
   assert.deepEqual(previous.filter(i=>i!==a),after.filter(i=>i!==a))
   await btn('撤销').click();assert.deepEqual(await allIds(),previous)
   await btn('重做').click();assert.deepEqual(await allIds(),after)
   return {from:a,to:b,previousIndex:previous.indexOf(a),newIndex:after.indexOf(a),targetRect:currentTarget,lineRect:line,errorPx:error}
 }finally{await page.mouse.up().catch(()=>{})}
})
async function pasteInto(marker,mimes){
 const a=await paragraph(marker);await block(a).click();await page.keyboard.press('End')
 await page.evaluate(async mimes=>{
   const content={}
   for(const [type,payload] of Object.entries(mimes)){
    if(type==='image/png'){const bytes=Uint8Array.from(atob(payload),c=>c.charCodeAt(0));content[type]=new Blob([bytes],{type})}
    else content[type]=new Blob([payload],{type})
   }
   await navigator.clipboard.write([new ClipboardItem(content)])
 },mimes)
 await page.keyboard.press('Control+v');return a
}
await check('系统剪贴板粘贴多行中文文本',async()=>{
 await pasteInto('纯文本起点',{'text/plain':'第一行剪贴板\n第二行剪贴板'})
 const snap=await saved(d=>find(d,n=>n.type==='paragraph'&&textOf(n)==='第二行剪贴板').length)
 return {version:snap.version,paragraphs:find(snap.doc,n=>n.type==='paragraph'&&textOf(n).includes('行剪贴板')).map(textOf)}
})
await check('系统剪贴板粘贴图像文件',async()=>{
 const count=await ed.locator('img').count();await pasteInto('图像起点',{'image/png':png.toString('base64')})
 const snap=await saved(d=>find(d,n=>n.type==='image').length>count)
 return {before:count,after:find(snap.doc,n=>n.type==='image').length,newAsset:find(snap.doc,n=>n.type==='image'&&n.attrs.alt==='image.png')[0]?.attrs}
})
await check('系统剪贴板 HTML 与文字；标题、粗体及已托管图片',async()=>{
 const cnt=await ed.locator('img').count(),src='/api/assets/'+srcAssets[0]
 await pasteInto('混合结构起点',{'text/plain':'混合普通降级','text/html':'<h3>富文本标题核验</h3><p><strong>混合粗体内容</strong></p><img src="'+src+'" alt="混合内图核验">'})
 const snap=await saved(d=>find(d,n=>n.text?.includes('混合粗体内容')).length)
 const around=snap.doc.content.filter(n=>textOf(n).includes('富文本标题核验')||textOf(n).includes('混合粗体内容')||n.attrs?.alt==='混合内图核验')
 await writeFile(join(folder,'clipboard-html-server-fragments.json'),JSON.stringify({version:snap.version,submittedImage:src,imagesBefore:cnt,imagesAfter:await ed.locator('img').count(),retained:around},null,2)+'\n')
 assert(find(snap.doc,n=>n.type==='image'&&n.attrs.alt==='混合内图核验').length,'已托管图片未随 HTML 粘贴进入正文；实际片段见 clipboard-html-server-fragments.json')
 const text=find(snap.doc,n=>n.type==='text'&&n.text==='混合粗体内容')[0]
 assert(text.marks.some(m=>m.type==='bold'));assert(find(snap.doc,n=>n.type==='heading'&&n.attrs.level===3&&textOf(n).includes('富文本标题核验')).length)
 return {version:snap.version,headings:['富文本标题核验'],bold:text.text,imagesBefore:cnt,imagesAfter:await ed.locator('img').count()}
})
await check('系统剪贴板同时含 HTML、纯文字与本地图片文件',async()=>{
 const count=await ed.locator('img').count(),src='/api/assets/'+srcAssets[0]
 await pasteInto('多类型起点',{'text/plain':'多类型配图说明','text/html':'<p>多类型配图说明</p><img src="'+src+'" alt="多类型原图">','image/png':png.toString('base64')})
 const snap=await saved(d=>find(d,n=>n.type==='image').length>count || find(d,n=>n.text?.includes('多类型配图说明')).length)
 const gotText=JSON.stringify(snap.doc).includes('多类型配图说明'),after=find(snap.doc,n=>n.type==='image').length
 await writeFile(join(folder,'clipboard-three-formats-server.json'),JSON.stringify({version:snap.version,clipboardTypes:['text/plain','text/html','image/png'],expectedText:'多类型配图说明',gotText,imagesBefore:count,imagesAfter:after,retained:snap.doc.content.slice(snap.doc.content.findIndex(n=>textOf(n)==='多类型起点'),snap.doc.content.findIndex(n=>textOf(n)==='多类型起点')+3)},null,2)+'\n')
 await shot('clipboard-three-formats')
 assert(gotText&&after>count,'剪贴板发布 text/html+text/plain+image/png；保存后文本说明存在='+gotText+'，图片 '+count+' → '+after+'，版本 '+snap.version)
 return {gotText,imagesBefore:count,imagesAfter:after,version:snap.version}
})
const final=await read();results.finished=new Date().toISOString()
results.endState={id,version:final.version,docSha256:sha(JSON.stringify(final.doc)),renderedBlocks:await allIds().then(v=>v.length),allIdsUnique:await ed.evaluate(e=>{const all=Array.from(e.querySelectorAll('[data-id]'),n=>n.dataset.id);return new Set(all).size===all.length})}
await record();await browser.close();await api.dispose()
