import {chromium,request} from 'playwright-core'
import assert from 'node:assert/strict'
const baseURL=process.env.E2E_ORIGIN, http=await request.newContext({baseURL})
await http.post('/api/login',{data:{username:process.env.E2E_USER,password:process.env.E2E_PASSWORD}})
const uid=()=>crypto.randomUUID()
const seed=(type,text,attrs={})=>({type,attrs:{id:uid(),...attrs},content:[{type:'text',text}]})
const para=seed('paragraph','甲乙丙丁'),h=seed('heading','核对方法',{level:2}),list={type:'bulletList',attrs:{id:uid()},content:[{type:'listItem',attrs:{id:uid()},content:[seed('paragraph','第一项')]}]}
const res=await http.post('/api/pages',{data:{title:'回车与块标识验收',doc:{type:'doc',content:[h,para,list]}}})
assert.equal(res.status(),201);const {id}=await res.json(),url='/p/'+id
const browser=await chromium.launch({executablePath:'/usr/bin/chromium',args:['--no-sandbox']})
const ctx=await browser.newContext({baseURL,storageState:await http.storageState()})
const page=await ctx.newPage();const editor=page.locator('.tiptap')
try{
 await page.goto(url);await editor.locator('h2').click();await page.keyboard.press('End');await page.keyboard.press('Enter');await page.keyboard.insertText('标题后的正文')
 assert.equal(await editor.locator(':scope > p').first().innerText(),'标题后的正文')
 const b=editor.locator('[data-id="'+para.attrs.id+'"]');await b.click();await page.keyboard.press('Home');await page.keyboard.press('ArrowRight');await page.keyboard.press('ArrowRight');await page.keyboard.press('Enter')
 let ps=await editor.locator(':scope > p').evaluateAll(ns=>ns.map(n=>[n.dataset.id,n.textContent]));console.log('split',para.attrs.id,ps)
 assert.equal(ps.at(-2)[0],para.attrs.id);assert.equal(ps.at(-2)[1],'甲乙');assert.equal(ps.at(-1)[1],'丙丁')
 const removed=ps.at(-1)[0];await page.keyboard.press('Backspace');assert.equal(await b.innerText(),'甲乙丙丁');assert.equal(await editor.locator('[data-id="'+removed+'"]').count(),0)
 await editor.locator('li p').click();await page.keyboard.press('End');await page.keyboard.press('Enter');assert.equal(await editor.locator('li').count(),2);await page.keyboard.press('Enter');assert.equal(await editor.locator('li').count(),1);await page.keyboard.insertText('列表之后')
 await page.waitForTimeout(1200);await page.reload();await editor.getByText('列表之后',{exact:true}).waitFor()
 await page.goto(url+'#b-'+removed);await page.getByText('这个内容块已移除。').waitFor();console.log('PASS H2 末尾回车转正文，段落拆分与合并 UUID，列表新增/退出，刷新正文及合并后旧书签提示',id)
}finally{await browser.close();await http.dispose()}
