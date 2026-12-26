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
const button = (name, root = page) => root.getByRole('button',{name, exact:true})
const body = tab => tab.locator('.editor-prose[contenteditable=true]').first()
const p = text => ({type:'paragraph',content:text ? [{type:'text',text}] : []})
const name = randomUUID().slice(0,8)
const create = async (title,...content) => (await api('pages',{title:title + name, doc:{type:'doc',content}})).id
const task = label => ({type:'taskList',content:[{type:'taskItem',attrs:{checked:false},content:[p(label + name)]}]})
const plan=page.getByRole('dialog',{name:'安排待办'})
const tasks=page.getByRole('dialog',{name:'我的待办'})
const row=tasks.locator('.tf-task-row')
try {
  await api('login',{username,password})
  const main=await create('计划',task('采购'),task('准备'))
  await create('月结',task('甲'.repeat(300)+'报销凭证'))
  const live=await create('共享',task('采购共享'))
  const {token}=await api('pages/'+live+'/share',{mode:'write'},'PUT')
  await page.goto('/p/'+main)
  await body(page).waitFor()
  await button('安排待办 · 未开始',body(page)).first().click()
  await plan.getByLabel('待办状态').selectOption('cancelled')
  await plan.getByLabel('截止日期').fill('2028-02-29')
  await button('保存安排',plan).click()
  await button('安排待办 · 已取消 · 2028-02-29',body(page)).waitFor()
  await page.getByText('待办 0/1').waitFor()
  await page.locator('.editor-page-details').getByRole('button',{name:/个块/}).click()
  await page.locator('.editor-page-details').getByText('已取消 1').waitFor()
  await guest.goto('/share#'+token)
  await body(guest).waitFor()
  await button('我的待办').click()
  const search=tasks.getByRole('searchbox')
  await search.fill('报销凭证'+name)
  for(const view of ['列表','看板','周历']) {
    await button(view,tasks).click()
    await row.getByText('报销凭证'+name).waitFor()
    assert.equal(await row.count(),1)
  }
  await search.fill('')
  for (const view of ['周历','看板','列表']) {
    await button(view,tasks).click()
    await row.getByText('甲'.repeat(300),{exact:true}).waitFor()
    await row.getByText('采购共享'+name,{exact:true}).waitFor()
  }
  await search.fill('月结'+name)
  await row.getByText('甲'.repeat(300),{exact:true}).waitFor()
  console.log('PASS 三种待办视图能搜到第 300 字以后的正文，来源页名搜索仍显示原摘要')
  await search.fill('采购共享'+name)
  await button('安排待办 · 未开始 · 无日期',row).click()
  await plan.getByLabel('仅提醒我').fill('2020-01-01T08:00')
  await button('保存安排',plan).click()
  await button('已知晓',row).click()
  await button('已知晓',row).waitFor({state:'hidden'})
  assert(!(await api('tasks')).find(t=>t.pageId===live).remindAt)
  await button('看板',tasks).click()
  await row.dragTo(tasks.locator('section[aria-label="进行中"]'))
  await button('安排待办 · 进行中',body(guest)).waitFor()
  await button('周历',tasks).click()
  await row.dragTo(tasks.locator('section[aria-label^="周五"]'))
  await body(guest).locator('button[aria-label^="安排待办 · 进行中 · 20"]').waitFor()
  const result=(await api('tasks')).find(t=>t.pageId===live)
  assert.equal(result.taskState,'doing')
  assert.equal(new Date(result.taskDate+'T12:00').getDay(),5)
  await body(guest).locator('button[aria-label^="安排待办"]').click()
  assert.equal(await guest.getByLabel('仅提醒我').count(),0)
  await guest.getByLabel('待办状态').selectOption('todo')
  await button('保存安排',guest).click()
  // Check the local edit before reading the live acknowledgement for this save.
  await button('安排待办 · 未开始 · '+result.taskDate,body(guest)).waitFor()
  await guest.locator('.live-bar[data-saved=true]').waitFor()
  // Check the first request itself so a later 8 s poll cannot hide a stale read.
  const [refresh]=await Promise.all([
    page.waitForRequest(r=>r.method()==='GET' && new URL(r.url()).pathname==='/api/tasks'),
    button('刷新',tasks).click(),
  ])
  const response=await refresh.response()
  assert(response?.ok(),'刷新待办失败')
  const updated=(await response.json()).find(t=>t.pageId===live && t.id===result.id)
  assert.equal(updated?.taskState,'')
  assert.equal(updated.checked,false)
  assert.equal(updated.taskDate,result.taskDate)
  await tasks.locator('button[aria-label^="安排待办 · 未开始 · 20"]').waitFor()
  assert.deepEqual(errors,[])
  console.log('PASS 待办统计、私人提醒、看板和周历拖放、访客双向同步')
} finally {
  await browser.close()
}
