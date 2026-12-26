// Run on a disposable installation with the live service enabled.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chromium } from 'playwright-core'

const { E2E_ORIGIN: baseURL, E2E_USER: username, E2E_PASSWORD: password } = process.env
assert(baseURL && username && password)
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
  args: ['--no-sandbox','--disable-dev-shm-usage'],
})
const options = { baseURL, viewport:{width:1400,height:950}, serviceWorkers:'block' }
const page = await browser.newPage(options), guest = await browser.newPage(options)
const errors = []
for (const tab of [page,guest]) {
  tab.setDefaultTimeout(12000)
  tab.on('pageerror',error => { errors.push(error.message); console.error(error.message) })
}
const api = async (path, data, method = data ? 'POST' : 'GET') => {
  const res = await page.request.fetch('/api/' + path, { method,data })
  assert(res.ok(), path + ' HTTP ' + res.status())
  return res.json()
}
const dialog = page.getByRole('dialog')
const button = (name, root = page) => root.getByRole('button',{name, exact:true})
const body = tab => tab.locator('.editor-prose[contenteditable=true]').first()
const p = text => ({type:'paragraph',content:text ? [{type:'text',text}] : []})
const name = randomUUID().slice(0,8)
const create = async (title,...content) => (await api('pages',{title:title + name, doc:{type:'doc',content}})).id
const task = label => ({type:'taskList',content:[{type:'taskItem',attrs:{checked:false},content:[p(label + name)]}]})
const taskBox = label => dialog.getByRole('checkbox',{name:label + name})
const changetask = async label => {
  await taskBox(label).click()
  await dialog.locator('.ws-list[aria-busy=false]').waitFor()
  assert.equal(await dialog.getByRole('alert').count(),0,await dialog.innerText())
}
let prefs
try {
  await api('login',{username,password})
  const template = await create('模板',task('模板任务'))
  const live = await create('协作清单',p('协作页'),task('协作任务'),{
    type:'table',content:Array.from({length:2},(_,row) => ({
      type:'tableRow',content:[1,2,3].map(col=>({type:row?'tableCell':'tableHeader',content:[p('A'+col)]})),
    })),
  })
  const main = await create('清单',p('核对日志'),p(),task('本页任务'))
  const {token} = await api('pages/'+live+'/share',{mode:'write'},'PUT')
  prefs = await api('daily-settings')
  await page.goto('/p/' + main)
  await body(page).waitFor()
  await button('设置').click()
  await button('今日速记设置',dialog).click()
  await dialog.getByLabel('保存到').selectOption(main)
  await dialog.getByRole('combobox',{name:'速记模板'}).selectOption(template)
  await dialog.locator('.daily-preview').getByText('模板任务'+name,{exact:true}).waitFor()
  await button('保存设置',dialog).click()
  await dialog.waitFor({state:'hidden'})
  assert.deepEqual(await api('daily-settings'),{parentId:main,templateId:template})
  await api('daily-settings',prefs,'PUT')
  prefs = undefined
  console.log('PASS 速记模板预览和账号偏好')
  await body(page).getByText('核对日志',{exact:true}).click()
  await button('块操作与拖动').click()
  await page.getByRole('menuitem',{name:'转换为…'}).click()
  await button('二级标题',dialog).click()
  await body(page).locator('h2:text-is("核对日志")').waitFor()
  await page.keyboard.press('Control+z')
  await body(page).locator('p:text-is("核对日志")').waitFor()
  await body(page).locator(':scope > p').nth(1).click()
  await page.keyboard.insertText('/snippet')
  await page.keyboard.press('Enter')
  await page.getByRole('dialog',{name:'插入常用清单'}).waitFor()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await body(page).getByText('读书摘录',{exact:true}).waitFor()
  await page.keyboard.press('Control+z')
  await body(page).getByText('读书摘录',{exact:true}).waitFor({state:'hidden'})
  await page.keyboard.press('Control+y')
  await body(page).getByText('读书摘录',{exact:true}).waitFor()
  console.log('PASS 块转换、清单键盘插入及撤销')
  await button('我的待办').click()
  await dialog.getByRole('searchbox').fill(name)
  await changetask('本页任务')
  const saved = page.waitForRequest(req =>
    req.method() === 'PUT' && new URL(req.url()).pathname === '/api/pages/' + template + '/content')
  await changetask('模板任务')
  const request = (await saved).postDataJSON()
  assert.equal(request.doc, undefined)
  assert.equal(request.baseVersion, 1)
  assert.ok(request.patch.task.id)
  assert.deepEqual(request.patch.task.set, {checked:true})
  await guest.goto('/share#' + token)
  await body(guest).waitFor()
  await changetask('协作任务')
  await body(guest).locator('[data-checked=true]').waitFor()
  await dialog.getByRole('button',{name:'已完成 3'}).click()
  await dialog.getByRole('button',{name:new RegExp('协作任务'+name)}).click()
  await body(page).getByText('协作页').waitFor()
  assert.equal(await body(page).getByRole('checkbox').isChecked(),true)
  console.log('PASS 跨页勾选、实时协作者同步与原文跳转')
  const table = tab => body(tab).locator('table')
  const head = tab => table(tab).locator('th')
  await head(page).first().click()
  const a = await head(page).first().boundingBox(), b = await head(page).nth(1).boundingBox()
  await page.mouse.move(a.x+15, a.y+12)
  await page.mouse.down()
  await page.mouse.move(b.x+30, b.y+12,{steps:16})
  await page.mouse.up()
  await button('合并单元格').click()
  await table(guest).locator('th[colspan="2"]').waitFor()
  await head(page).first().click()
  await button('拆分单元格').click()
  await table(guest).locator('th[colspan="2"]').waitFor({state:'hidden'})
  assert.equal(await head(guest).count(),3)
  const cell = await head(page).first().boundingBox()
  const x = cell.x + cell.width-1, y = cell.y+10
  await page.mouse.move(x,y)
  await page.locator('.column-resize-handle').first().waitFor()
  await page.mouse.down()
  await page.mouse.move(x+50,y,{steps:8})
  await page.mouse.up()
  await guest.waitForFunction(() => !!document.querySelector('.editor-prose table col')?.style.width)
  const doc = (await api('pages/'+live)).doc
  const width = doc.content.find(n=>n.type==='table').content[0].content[0].attrs.colwidth
  assert(width?.[0] > cell.width)
  // Trigger guest-side validation with the resized cell attributes intact.
  await table(guest).locator('td').last().click()
  await guest.keyboard.press('End')
  await guest.keyboard.insertText('已复核')
  await table(page).getByText('A3已复核',{exact:true}).waitFor()
  await guest.setViewportSize({width:375,height:720})
  const scroll = await body(guest).locator('.tableWrapper').evaluate(el=>el.scrollWidth > el.clientWidth)
  assert(scroll)
  console.log('PASS 合并、拆分和拖动列宽同步，手机横向滚动')
  assert.deepEqual(errors,[])
} finally {
  if (prefs) await api('daily-settings',prefs,'PUT')
  await browser.close()
}
