import { chromium,request } from 'playwright-core'
import assert from 'node:assert/strict'
import {randomUUID as uuid} from 'node:crypto'
const baseURL=process.env.E2E_ORIGIN
const http=await request.newContext({baseURL})
assert.ok((await http.post('/api/login',{data:{username:process.env.E2E_USER,password:process.env.E2E_PASSWORD}})).ok())
async function get(path){return (await http.get('/api/'+path)).json()}
const prefix='层级-'+uuid().slice(0,6)
const name=s=>prefix+s
async function make(s,parentId=null,body){
 const res=await http.post('/api/pages',{data:{title:name(s),parentId,doc:body}})
 assert.equal(res.status(),201);return (await res.json()).id
}
const lead=uuid(), target=uuid(), header=uuid()
const para=(id,text)=>({type:'paragraph',attrs:{id},content:[{type:'text',text}]})
const old=await make('资料'),dest=await make('归档'), main=await make('手册',old,{type:'doc',content:[para(lead,'序言'),{type:'heading',attrs:{id:header,level:2},content:[{type:'text',text:'安装步骤'}]},para(target,'定位记录'+prefix+'电控盒测试')]})
const removed=await make('预先单删',main),live=await make('在用附录',main)
const browser=await chromium.launch({executablePath:'/usr/bin/chromium',args:['--no-sandbox']})
const ctx=await browser.newContext({baseURL,storageState:await http.storageState(),viewport:{width:1440,height:900}})
const page=await ctx.newPage(); page.setDefaultTimeout(5000)
const rows=s=>page.locator('.ws-row').filter({has:page.locator('.ws-page-link').getByText(name(s),{exact:true})})
const btn=(s,root=page)=>root.getByRole('button',{name:s,exact:true})
const dlg=page.getByRole('dialog')
async function menu(s,act){const r=rows(s);await r.hover();await btn('管理「'+name(s)+'」',r).click();await btn(act,r).click()}
async function drop(s){await menu(s,'移到回收站');const message=await dlg.locator('p').innerText();await btn('移到回收站',dlg).click();await dlg.waitFor({state:'hidden'});console.log('删除提示',message)}
async function restore(s){await btn('回收站',page.locator('.ws-sidebar')).click();await btn('恢复页面',dlg.locator('.ws-list > div').filter({has:page.getByText(name(s),{exact:true})})).click();await dlg.getByText(name(s),{exact:true}).waitFor({state:'hidden'});await btn('关闭',dlg).click()}
const getAll=()=>get('pages')
const orig='/p/'+main+'#b-'+target
try {
 await page.goto(orig);await page.locator('.tiptap [data-id="'+target+'"]').waitFor()
 await menu('手册','重命名');await page.getByLabel('页面名称').fill(name('修订'));await btn('确定',dlg).click()
 await menu('修订','移动到…'); await page.getByLabel('上级页面').selectOption(dest);await btn('确定',dlg).click();await dlg.waitFor({state:'hidden'})
 await page.goto(orig);await page.locator('.ws-doc-heading h1').getByText(name('修订')).waitFor()
 assert.equal((await get('pages/'+main)).parentId,dest)
 console.log('PASS 旧书签',orig,'改名+跨父级移动，目标可见',await page.locator('.tiptap [data-id="'+target+'"]').isVisible())
 await menu('修订','移动到…');const options=await dlg.locator('option').evaluateAll(nodes=>nodes.map(n=>n.value));assert(!options.includes(main)&&!options.includes(live));await btn('取消',dlg).click()
 console.log('PASS 移动目标排除自身及后代')
 const ids=async()=> (await getAll()).filter(x=>x.parentId===main&&!x.deletedAt).sort((a,b)=>a.position-b.position).map(x=>x.id)
 assert.deepEqual(await ids(),[removed,live]);await menu('在用附录','上移');await page.waitForTimeout(200);assert.deepEqual(await ids(),[live,removed]);await page.reload();await rows('在用附录').waitFor();console.log('PASS 排序按钮后端顺序+刷新')
 const row=rows('在用附录'), peer=rows('预先单删');await row.dragTo(peer,{targetPosition:{x:90,y:26}});await page.waitForTimeout(250)
 console.log('拖动后',await ids(),'两行高度',await peer.evaluate(e=>e.clientHeight),'实际 parent',(await get('pages/'+live)).parentId)
 async function search(q){await btn('搜索',page.locator('.ws-topbar')).click();const input=page.getByLabel('搜索页名或正文');await input.fill('');await input.fill(q)}
 for(const q of ['盒','电控','电控盒']){
   await search(q);const hit=dlg.locator('.ws-results button').filter({hasText:'定位记录'+prefix});await hit.click();const b=page.locator('.tiptap [data-id="'+target+'"]');await b.waitFor();await page.waitForTimeout(60)
   assert.equal(new URL(page.url()).hash,'#b-'+target);assert.ok(await b.evaluate(e=>e.getBoundingClientRect().top>=0&&e.getBoundingClientRect().top<innerHeight));console.log('PASS 搜索点击',q,target)
 }
 await drop('预先单删');await drop('修订')
 const state=await getAll();assert(state.find(x=>x.id===removed).deletedAt);assert(state.find(x=>x.id===live).deletedAt)
 await search('定位记录'+prefix);await dlg.getByText('未找到相关页面').waitFor();await btn('关闭',dlg).click();console.log('PASS 回收站排除')
 await restore('修订');const restored=await getAll();assert(restored.find(x=>x.id===removed).deletedAt);assert(!restored.find(x=>x.id===live).deletedAt);assert.equal(restored.find(x=>x.id===main).parentId,dest)
 console.log('PASS 批次恢复不含先单删子页，父级保留')
 await drop('修订');await restore('在用附录');assert.equal((await get('pages/'+live)).parentId,null);await restore('修订');console.log('PASS 父仍在回收站时恢复子页归根')
 await page.goto('/p/'+main+'#b-'+uuid());await page.locator('.tiptap').waitFor();await page.waitForTimeout(250)
 console.log('不存在的块书签：',await page.locator('main').innerText(), '告警',await page.locator('[role=alert]').allTextContents())
}finally{await browser.close();await http.dispose()}
