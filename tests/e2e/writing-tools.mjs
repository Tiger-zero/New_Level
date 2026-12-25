// Real editor, picker and local preferences with a disposable HTTP fixture.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { menuOptions, tableSize } from '../../web/editor/commands.ts'

const options = query => menuOptions({kind:'slash', query, start:0}, new Map())
for (const [key, aliases] of Object.entries({
  date: ['date','today','rq'], time: ['time','sj'], week: ['week','xq'], now: ['xz','xianzai','now'],
  bullet: ['wxlb'], table: ['table','simpletable','jdbg'],
})) {
  for (const alias of aliases) assert.equal(options(alias)[0].key, key)
}
for (const query of ['0x3','4x0','11x2','10*11','2.5x2','5x2x1']) assert.equal(options(query).length,0)
assert.deepEqual(tableSize('10×10'), {cols:10, rows:10})
assert.deepEqual(tableSize('1X1'), {cols:1, rows:1})

const dist = new URL('../../dist/', import.meta.url)
const pageId = randomUUID()
const meta = {id:pageId, title:'旅行备忘', parentId:null, version:1, position:1, deletedAt:null}
const node = (type, content, attrs) => ({type, attrs:{id:randomUUID(), ...attrs}, content})
const paragraph = text => node('paragraph', text ? [{type:'text', text}] : [])
const tasks = node('taskList', [
  node('taskItem', [
    paragraph('出发'),
    node('taskList', [node('taskItem',[paragraph('带 水')], {checked:true})]),
  ], {checked:false}),
])
const state = {...meta, instanceId:randomUUID(), doc:{type:'doc', content:[tasks, ...Array.from({length:6}, () => paragraph())]}}
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
  args: ['--no-sandbox','--disable-dev-shm-usage'],
})
try {
  const page = await browser.newPage({baseURL:'http://127.0.0.1', timezoneId:'Asia/Shanghai', serviceWorkers:'block'})
  page.setDefaultTimeout(8000)
  const errors = []
  page.on('pageerror', e => errors.push(e))
  await page.clock.setFixedTime(new Date('2026-03-03T16:07:08Z'))
  await page.route('**/*', route => {
    const req = route.request()
    const path = new URL(req.url()).pathname
    if (path === '/api/me') return route.fulfill({json:{id:'writer', username:'测试'}})
    if (path === '/api/pages') return route.fulfill({json:[meta]})
    if (path === '/api/backups/status') return route.fulfill({json:{last:null}})
    if (path === '/api/pages/'+pageId) return route.fulfill({json:state})
    if (path === '/api/pages/'+pageId+'/share') return route.fulfill({json:{mode:'off',version:state.version}})
    if (path === '/api/pages/'+pageId+'/content' && req.method() === 'PUT') {
      state.doc = req.postDataJSON().doc
      return route.fulfill({json:{version:++state.version}})
    }
    const file = new URL(path === '/p/'+pageId ? 'index.html' : '.'+path, dist)
    if (!file.href.startsWith(dist.href)) return route.abort()
    return route.fulfill({path:fileURLToPath(file)}).catch(() => route.abort())
  })
  await page.goto('/p/'+pageId)
  const body = page.locator('.ws-document .tiptap')
  const details = page.locator('.editor-page-details')
  const lock = page.getByRole('button', {name:'开启编辑保护'})
  const unlock = page.getByRole('button', {name:'解除编辑保护'})
  await details.getByText('4 字 · 7 个块').waitFor()
  await details.getByText('待办 1/2').waitFor()
  await page.keyboard.press('Control+Shift+l')
  await page.locator('.editor-outline').waitFor({state:'hidden'})
  await page.keyboard.press('Control+Shift+l')
  await page.waitForFunction(() => !document.querySelector('.editor-manuscript')?.classList.contains('outline-closed'))
  await page.keyboard.press('Control+Shift+u')
  assert.equal(await body.locator(':scope > p').first().evaluate(el => getComputedStyle(el).outlineStyle),'dashed')
  await page.keyboard.press('Control+Shift+u')
  await page.keyboard.press('Control+Alt+n')
  await page.getByRole('dialog',{name:'新建页面'}).waitFor()
  await page.keyboard.press('Escape')
  await page.keyboard.press('Control+Backslash')
  await page.locator('.ws-sidebar').waitFor({state:'hidden'})
  await page.keyboard.press('Control+Backslash')
  await page.locator('.ws-sidebar').waitFor()
  await lock.click()
  await page.locator('.tiptap[contenteditable=false]').waitFor()
  await body.getByRole('checkbox').first().click({force:true})
  await page.reload()
  await unlock.waitFor()
  assert.equal(await body.getAttribute('contenteditable'), 'false')
  assert.equal(await body.getByRole('checkbox').first().isChecked(), false)
  assert.equal(state.version, 1)
  await page.keyboard.press('Control+Shift+c')
  await page.locator('.tiptap[contenteditable=true]').waitFor()
  await body.getByRole('checkbox').first().check()
  await details.getByText('待办 2/2').waitFor()
  await body.getByText('带 水',{exact:true}).click()
  await page.keyboard.press('Control+Enter')
  await details.getByText('待办 1/2').waitFor()
  assert.equal(await body.getByRole('checkbox').first().isChecked(), true)
  assert.equal(await body.getByRole('checkbox').last().isChecked(), false)
  console.log('PASS 编辑保护经刷新保留、不改正文，快捷键解锁后统计含子任务的进度')
  const paragraphs = body.locator(':scope > p')
  const run = async (target, command) => {
    await target.click()
    await page.keyboard.type(command)
    await page.locator('.editor-option.selected').waitFor()
    await page.keyboard.press('Enter')
  }
  for (const [index, [command, value]] of [
    ['/rq','2026-03-04'], ['/time','00:07:08'], ['/week','星期三'], ['/xz','2026-03-04 00:07:08'],
  ].entries()) {
    await run(paragraphs.nth(index), command)
    assert.equal(await paragraphs.nth(index).textContent(), value)
  }
  await details.getByText('43 字 · 7 个块').waitFor()
  console.log('PASS 斜杠命令以本地跨日后的日期、时间和星期填入正文，字数不计空格')
  for (const [command, cols, rows] of [['/5x2',5,2], ['/2*3',2,3]]) {
    await run(paragraphs.nth(4), command)
    const table = body.locator('table').last()
    assert.equal(await table.locator('tr').count(), rows)
    assert.equal(await table.locator('th').count(), cols)
    assert.equal(await table.locator('td').count(), cols*(rows-1))
  }
  assert.deepEqual(errors, [])
  console.log('PASS 表格命令按列数、行数插入两个尺寸的表格，超过 10 行或 10 列不生成选项')
} finally {
  await browser.close()
}
