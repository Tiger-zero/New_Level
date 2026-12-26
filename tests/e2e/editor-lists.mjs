// Personal list settings and nested folds in an isolated workspace.
import {chromium} from 'playwright-core'
import {randomUUID} from 'node:crypto'
import assert from 'node:assert/strict'

const {E2E_ORIGIN:baseURL,E2E_USER:username,E2E_PASSWORD:password}=process.env
assert(baseURL && username && password)
const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH||'/usr/bin/chromium',args:['--no-sandbox']})
const tab=await browser.newPage({baseURL,serviceWorkers:'block',viewport:{width:1360,height:860}})
const errors=[]
tab.on('pageerror',e=>errors.push(e.message))
tab.setDefaultTimeout(10000)
const btn=(name,root=tab)=>root.getByRole('button',{name,exact:true})
const dialog=tab.getByRole('dialog')
const editor=tab.locator('.ws-document .editor-paper .editor-prose')
const label='检查'+randomUUID().slice(0,8)
const api=async (path,data)=>{
  const res=await tab.request.fetch('/api/'+path,{method:data?'POST':'GET',data})
  assert(res.ok(),path+': '+res.status())
  return res.json()
}
const p=text=>({type:'paragraph',attrs:{id:randomUUID()},content:text?[{type:'text',text}]:[]})
const child=p('检查磁盘')
const task=(title,checked=false,lists=[])=>({type:'taskList',content:[{type:'taskItem',attrs:{checked},content:[title,...lists]}]})
const command=async input=>{
  await editor.locator(':scope>p').last().click()
  await tab.keyboard.insertText(input)
  await tab.getByRole('option',{selected:true}).waitFor()
  await tab.keyboard.press('Enter')
}
let id
try {
  await api('login',{username,password})
  id=(await api('pages',{title:label,doc:{type:'doc',content:[task(p(label),false,[task(child,true)]),p()]}})).id
  await tab.goto('/p/'+id)
  const nested=editor.locator('[data-id="'+child.attrs.id+'"]')
  await nested.waitFor()
  await btn('折叠子列表').click()
  await nested.waitFor({state:'hidden'})
  await tab.reload()
  await btn('展开子列表 · 1/1').waitFor()
  assert.equal(await nested.isVisible(),false)
  assert.equal((await api('pages/'+id)).version,1)
  await tab.goto('/p/'+id+'#b-'+child.attrs.id)
  await nested.waitFor()
  await nested.click()
  await btn('块操作与拖动').click()
  await tab.getByRole('menuitem',{name:'保存为我的清单'}).click()
  await dialog.getByLabel('清单名称').fill(label)
  await btn('保存清单',dialog).click()
  await dialog.waitFor({state:'hidden'})
  console.log('PASS 折叠子任务保留本机状态，原文跳转展开，操作不改版本')
  await command('/snippet')
  const library=dialog.getByLabel('我的清单')
  await library.selectOption({label})
  await btn('插入个人清单').click()
  await dialog.waitFor({state:'hidden'})
  assert.equal(await editor.locator('li[data-checked]').count(),4)
  assert.equal(await editor.locator('li[data-checked=true]').count(),1)
  const ids=await editor.locator('[data-id]').evaluateAll(nodes=>nodes.map(n=>n.dataset.id))
  assert.equal(ids.length,new Set(ids).size)
  await tab.keyboard.press('Control+z')
  assert.equal(await editor.locator('li[data-checked]').count(),2)
  await editor.locator(':scope>p').last().click()
  await tab.keyboard.press('End')
  await tab.keyboard.press('Shift+Home')
  await tab.keyboard.press('Backspace')
  await command('/snippet')
  await library.selectOption({label})
  tab.once('dialog',d=>d.accept())
  await btn('删除',dialog).click()
  await library.locator('option').filter({hasText:label}).waitFor({state:'detached'})
  await btn('关闭',dialog).click()
  assert.equal((await api('snippets')).lists.some(s=>s.title===label),false)
  console.log('PASS 个人清单插入分配新 ID、重置状态，撤销和模板删除互不影响')
  for (const [typed,title] of [['/search','搜索工作区'],['/network','页面关系图'],['/swdt','大纲思维导图'],['/present','演示模式']]) {
    const line=editor.locator(':scope>p').last()
    if (await line.textContent()) {
      await line.click()
      await tab.keyboard.press('End')
      await tab.keyboard.press('Shift+Home')
      await tab.keyboard.press('Backspace')
    }
    await command(typed)
    await tab.getByRole('dialog',{name:title}).waitFor()
    await tab.keyboard.press('Escape')
    await dialog.waitFor({state:'hidden'})
    assert.equal(await line.textContent(),'')
  }
  assert.deepEqual(errors,[])
  console.log('PASS 搜索、关系图、思维导图与演示快捷命令不残留指令')
} finally {
  if (id) await tab.request.delete('/api/pages/'+id)
  await browser.close()
}
