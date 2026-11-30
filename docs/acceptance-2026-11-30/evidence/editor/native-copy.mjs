import {readFile, writeFile} from 'node:fs/promises'
import {fileURLToPath} from 'node:url'
import {chromium,request} from 'playwright-core'
import assert from 'node:assert/strict'
import {diagram} from '../../../../tests/e2e/manual.mjs'
const path=name=>fileURLToPath(new URL(name,import.meta.url))
const primary=JSON.parse(await readFile(path('observations.json'))),id=primary.copy.id,origin=process.env.E2E_ORIGIN
const api=await request.newContext({baseURL:origin,extraHTTPHeaders:{origin}})
await api.post('/api/login',{data:{username:process.env.E2E_USER,password:process.env.E2E_PASSWORD}})
const browser=await chromium.launch({executablePath:'/usr/bin/chromium',args:['--no-sandbox','--disable-dev-shm-usage']})
const c=await browser.newContext({baseURL:origin,viewport:{width:1440,height:900},storageState:await api.storageState(),permissions:['clipboard-read','clipboard-write']})
const p=await c.newPage();p.setDefaultTimeout(3500);await p.goto('/p/'+id)
const ed=p.locator('.tiptap[contenteditable=true]'),btn=name=>p.getByRole('button',{name,exact:true})
await ed.waitFor()
const block=id=>ed.locator('[data-id="'+id+'"]').first()
const anchor=await ed.locator('p').first().getAttribute('data-id')
const result={copyId:id,source:primary.source,events:[]}
async function plus(anchor,name){
 await block(anchor).hover({position:{x:4,y:5}});await btn('在块后插入').click()
 await p.getByRole('textbox',{name:'搜索内容块'}).fill(name)
 return p.getByRole('option').filter({hasText:name}).first()
}
async function para(anchor,label=''){
 await (await plus(anchor,'正文')).click()
 await p.waitForFunction(()=>!!document.activeElement?.closest('.tiptap'))
 if(label)await p.keyboard.insertText(label)
 return await p.evaluate(()=>getSelection().anchorNode.parentElement.closest('p')?.dataset.id ?? getSelection().anchorNode.dataset.id)
}
async function menu(blockId,item){
 await block(blockId).hover({position:{x:4,y:5}});await btn('块操作与拖动').click()
 await p.getByRole('menuitem',{name:item,exact:true}).click()
}
const texts=['图文粘贴左侧观察','图文粘贴右侧观察']
const list=()=>ed.evaluate(e=>Array.from(e.children,el=>({tag:el.tagName,id:el.dataset.id,text:el.textContent.slice(0,30),src:el.getAttribute('src')})))
try{
 const a=await para(anchor,texts[0]),b=await para(a,texts[1])
 const upload=await plus(a,'图片'),choosing=p.waitForEvent('filechooser')
 await upload.click();await (await choosing).setFiles({name:'图文原生联合复制.png',mimeType:'image/png',buffer:diagram(73)})
 const img=ed.getByAltText('图文原生联合复制.png');await img.waitFor()
 const sourceSrc=await img.getAttribute('src'),imgId=await img.getAttribute('data-id')
 await img.evaluate(i=>i.decode())
 // Scroll the first paragraph into the upper viewport, like scrolling to the selection start.
 await block(a).evaluate(el=>el.scrollIntoView({block:'start'}))
 const aa=await block(a).boundingBox(),bb=await block(b).boundingBox()
 await p.mouse.move(aa.x+1,aa.y+aa.height/2);await p.mouse.down()
 await p.mouse.move(bb.x+bb.width-2,bb.y+bb.height/2,{steps:35});await p.mouse.up()
 const selection=await p.evaluate(()=>getSelection().toString())
 await p.keyboard.press('Control+c')
 const clip=await p.evaluate(async()=>{const item=(await navigator.clipboard.read())[0];return {types:item.types,text:await (await item.getType('text/plain')).text(),html:await (await item.getType('text/html')).text()}})
 assert(clip.html.includes('图文原生联合复制.png')&&clip.text.includes(texts[0])&&clip.text.includes(texts[1]))
 const before=await list()
 await para(b);await p.keyboard.press('Control+v')
 await p.waitForFunction(text=>Array.from(document.querySelectorAll('.tiptap > p')).filter(p=>p.textContent===text).length===2,texts[1])
 const after=await list(),pictures=after.filter(n=>n.src===sourceSrc)
 const blockInfo=after.filter(n=>texts.includes(n.text)||n.src===sourceSrc)
 result.events.push({operation:'可见编辑区内鼠标跨两段和一张图选择→Ctrl+C→加号创建空段→Ctrl+V',clipboard:clip,selected:selection,originalIds:[a,imgId,b],sourceSrc,photoCountBefore:before.filter(n=>n.src===sourceSrc).length,photoCountAfter:pictures.length,contentAfter:blockInfo,passed:pictures.length===2&&blockInfo.length===6&&new Set(blockInfo.map(n=>n.id)).size===6})
 await p.screenshot({path:path('internal-native-copy.png')})
 const quick=[]
 for(let i=0;i<3;i++){
  const label='快速撤销原文'+(i+1),src=await para(anchor,label)
  await menu(src,'创建块副本')
  const ids=await ed.locator('p').filter({hasText:label}).evaluateAll(ns=>ns.map(n=>n.dataset.id))
  assert.equal(ids.length,2)
  await menu(ids[1],'删除此块')
  await btn('撤销').click()
  quick.push({ids,afterUndo:(await list()).filter(n=>n.text===label)})
 }
 result.events.push({operation:'创建副本后随即删除副本，立即用工具栏撤销；连续三次',samples:quick,allRestoreDeletedDuplicate:quick.every(run=>run.afterUndo.some(n=>n.id===run.ids[1]))})
} catch(e){result.error=String(e);await p.screenshot({path:path('native-copy-diagnostic.png')})}
finally{await writeFile(path('native-copy.json'),JSON.stringify(result,null,2)+'\n');console.log(result.events.map(e=>[e.operation,e.passed??e.allRestoreDeletedDuplicate]),result.error);await browser.close();await api.dispose()}
