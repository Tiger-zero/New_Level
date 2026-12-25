// Run against a disposable workspace with the production frontend.
import {chromium} from 'playwright-core'
import {randomUUID} from 'node:crypto'
import assert from 'node:assert/strict'

const {E2E_ORIGIN:baseURL,E2E_USER:username,E2E_PASSWORD:password}=process.env
assert(baseURL && username && password)
const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH||'/usr/bin/chromium',args:['--no-sandbox']})
const tab=await browser.newPage({baseURL,serviceWorkers:'block',viewport:{width:1360,height:860}})
const errors=[]
tab.on('pageerror',e=>errors.push(e.message))
tab.setDefaultTimeout(12000)
const btn=(name,root=tab)=>root.getByRole('button',{name,exact:true})
const dialog=tab.getByRole('dialog')
const editor=tab.locator('.ws-document .editor-paper .editor-prose')
const key=randomUUID().slice(0,8), title='巡检'+key
const api=async (path,data)=>{
  const res=await tab.request.fetch('/api/'+path,{method:data?'POST':'GET',data})
  assert(res.ok(),path+': '+res.status())
  return res.json()
}
const p=(text,marks=[])=>({type:'paragraph',content:text?[{type:'text',text,marks}]:[]})
const select=async block=>{
  await block.click()
  await tab.keyboard.press('End')
  await tab.keyboard.press('Shift+Home')
}
const command=async input=>{
  await tab.keyboard.insertText(input)
  await tab.getByRole('option',{selected:true}).waitFor()
  await tab.keyboard.press('Enter')
}
const ids=[]
try {
  await api('login',{username,password})
  const target=(await api('pages',{title})).id
  ids.push(target)
  const source=(await api('pages',{title:'周报'+key,doc:{type:'doc',content:[
    p(title,[{type:'bold'}]),p('确认备份'),p(),p('最后一段'),
  ]}})).id
  ids.push(source)
  await tab.goto('/p/'+source)
  const line=editor.locator(':scope > p').first()
  await select(line)
  await btn('引用页面').click()
  assert.equal(await dialog.getByRole('searchbox').inputValue(),title)
  await tab.keyboard.press('Escape')
  await dialog.waitFor({state:'hidden'})
  assert.equal(await line.locator('a').count(),0)
  await select(line)
  await btn('引用页面').click()
  await dialog.getByRole('searchbox').press('Enter')
  await line.locator('a[href="/p/'+target+'"]').waitFor()
  assert.equal(await line.locator('strong').innerText(),title)
  await tab.keyboard.press('Control+z')
  await line.locator('a').waitFor({state:'detached'})
  assert.equal(await line.locator('strong').innerText(),title)
  const todo=editor.locator(':scope>p').nth(1)
  await todo.click()
  const id=await todo.getAttribute('data-id')
  await tab.keyboard.press('End')
  await command(' /zhdb')
  const task=editor.locator('li[data-checked] p[data-id="'+id+'"]')
  await task.waitFor()
  assert.equal(await task.textContent(),'确认备份')
  console.log('PASS 选区转为引用、取消和单步撤销，快捷转换保留原段落位置')
  await editor.locator(':scope>p').nth(1).click()
  await command('/page')
  const child='日志'+key
  await dialog.getByLabel('子页面名称').fill(child)
  await dialog.getByLabel('页面模板').selectOption('manual')
  // Simulate the first response getting lost after the page is committed.
  let lost=false
  await tab.route('**/api/pages',async route=>{
    const request=route.request()
    if (!lost && request.method()==='POST' && request.postDataJSON().title===child) {
      const result=await route.fetch()
      assert.equal(result.status(),201)
      lost=true
      await route.abort()
    } else await route.continue()
  })
  await btn('创建并插入',dialog).click()
  await dialog.getByRole('alert').waitFor()
  await btn('创建并插入',dialog).click()
  await dialog.waitFor({state:'hidden'})
  assert.equal(new URL(tab.url()).pathname,'/p/'+source)
  const children=(await api('pages')).filter(p=>p.parentId===source && p.title===child)
  assert.equal(children.length,1)
  await editor.getByText(child,{exact:true}).waitFor()
  assert.equal((await api('pages/'+children[0].id)).doc.content[0].type,'tableOfContents')
  await btn('在右侧打开',tab.locator('.editor-notice')).click()
  await tab.locator('.ws-reference').getByText(child,{exact:true}).first().waitFor()
  await btn('关闭参考页').click()
  console.log('PASS 新建子页保留原文和模板，丢失响应后重试不重复建页，支持右侧查看')
  assert.deepEqual(errors,[])
} finally {
  for (const id of ids.reverse()) await tab.request.delete('/api/pages/'+id)
  await browser.close()
}
