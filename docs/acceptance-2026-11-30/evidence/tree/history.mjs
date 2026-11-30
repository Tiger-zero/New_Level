import { chromium,request } from 'playwright-core'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
const baseURL=process.env.E2E_ORIGIN, headers={origin:baseURL}
const http=await request.newContext({baseURL,extraHTTPHeaders:headers})
assert.ok((await http.post('/api/login',{data:{username:process.env.E2E_USER,password:process.env.E2E_PASSWORD}})).ok())
const pages=await (await http.get('/api/pages')).json()
const manual=pages.find(p=>p.title==='风管机组装手册')
const sample=await(await http.get('/api/pages/'+manual.id)).json()
const img=sample.doc.content.filter(n=>n.type==='image').slice(0,2).map(n=>({...n,attrs:{...n.attrs,id:randomUUID()}}))
const pid=randomUUID(),text='相同图注'
const doc=i=>({type:'doc',content:[{type:'paragraph',attrs:{id:pid},content:[{type:'text',text}]},img[i]]})
const created=await http.post('/api/pages',{data:{title:'历史与冲突配图区别验收',doc:doc(0)}})
assert.equal(created.status(),201);const {id}=await created.json()
const browser=await chromium.launch({executablePath:'/usr/bin/chromium',args:['--no-sandbox']})
const ctx=await browser.newContext({baseURL,storageState:await http.storageState()})
const page=await ctx.newPage();page.setDefaultTimeout(5500)
try {
 await page.goto('/p/'+id);await page.locator('.tiptap img').waitFor()
 const change=await http.put('/api/pages/'+id+'/content',{data:{baseVersion:1,key:randomUUID(),doc:doc(1)}});assert.equal(change.status(),200)
 const p=page.locator('.tiptap p').first();await p.click();await page.keyboard.press('End');await page.keyboard.insertText('甲');await page.keyboard.press('Backspace')
 await page.getByRole('button',{name:'查看两个版本'}).click()
 const boxes=await page.locator('.ws-compare pre').allTextContents()
 console.log('conflict page',id,'不同图片 ID：',img.map(n=>n.attrs.assetId||n.attrs.src),'相同图注',boxes,'比较面板图片数',await page.locator('.ws-compare img').count())
 await page.screenshot({path:new URL('comparison.png',import.meta.url).pathname})
 const fresh=await ctx.newPage();await fresh.goto('/p/'+id);await fresh.getByRole('button',{name:'版本历史'}).click()
 for (const v of [1,2]){
 await fresh.getByRole('button',{name:new RegExp('^v'+v+' ')}).click();await fresh.getByRole('button',{name:'将 v'+v+' 恢复为新版'}).waitFor()
 console.log('history v'+v,JSON.stringify(await fresh.locator('.ws-preview').innerText()),'图片数',await fresh.locator('.ws-preview img').count())
 }
 await fresh.getByRole('button',{name:'关闭',exact:true}).click()
 await fresh.getByRole('button',{name:'设置',exact:true}).click();console.log('工作区设置实际可见项：',await fresh.locator('dialog').innerText())
}finally{await browser.close();await http.dispose()}
