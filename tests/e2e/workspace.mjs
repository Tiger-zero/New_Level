// Use a disposable account on a running production build.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chromium } from 'playwright-core'

const baseURL = process.env.E2E_ORIGIN || 'http://127.0.0.1:8923'
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
})
const context = await browser.newContext({ baseURL, viewport: { width: 1440, height: 900 } })
const page = await context.newPage()
const label = '页面管理验证 ' + randomUUID().slice(0, 8)
const errors = []
page.on('pageerror', (err) => errors.push(String(err)))
try {
  await page.goto('/')
  await page.getByLabel('账号', { exact: true }).fill(process.env.E2E_USER)
  const password = page.getByLabel('密码', { exact: true })
  assert.equal(await password.getAttribute('type'), 'password')
  await page.getByRole('button', { name: '显示密码' }).click()
  assert.equal(await password.getAttribute('type'), 'text')
  await page.getByRole('button', { name: '隐藏密码' }).click()
  assert.equal(await password.getAttribute('type'), 'password')
  await password.fill(process.env.E2E_PASSWORD)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  const sidebar = page.locator('.ws-sidebar')
  await sidebar.getByRole('button', { name: '新建页面', exact: true }).click()
  await page.getByLabel('页面名称').fill(label)
  await page.getByRole('button', { name: '创建', exact: true }).click()
  await page.locator('.ws-doc-heading').getByText(label, { exact: true }).waitFor()
  const oldURL = page.url()
  const editor = page.locator('.tiptap')
  const tools = page.getByRole('toolbar', { name: '正文工具栏' })
  assert(!(await tools.isVisible()))
  await page.getByRole('button', { name: '固定编辑工具栏', exact: true }).click()
  assert(await tools.isVisible())
  await page.getByRole('button', { name: '取消固定编辑工具栏', exact: true }).click()
  assert(!(await tools.isVisible()))
  const committed = []
  let dropped = false
  await context.route('**/api/pages/*/content', async (route) => {
    if (route.request().method() !== 'PUT') return route.continue()
    committed.push(route.request().postDataJSON().key)
    if (dropped) return route.continue()
    const response = await route.fetch()
    assert.equal(response.status(), 200)
    dropped = true
    await route.abort('failed')
  })
  await editor.click()
  assert(await tools.isVisible())
  const bold = page.getByRole('button', { name: '加粗', exact: true })
  await bold.click()
  assert.equal(await bold.getAttribute('aria-pressed'), 'true')
  await bold.click()
  assert.equal(await bold.getAttribute('aria-pressed'), 'false')
  await page.getByRole('button', { name: '切换页面树' }).click()
  assert(await page.evaluate(() => Boolean(document.activeElement?.closest('.tiptap'))))
  await page.getByRole('button', { name: '切换页面树' }).click()
  await page.keyboard.insertText('组装记录')
  await page.keyboard.press('Enter')
  await page.keyboard.insertText('电控盒的第二段正文。')
  await page.waitForFunction(async () => {
    const id = location.pathname.split('/')[2]
    return JSON.stringify((await (await fetch('/api/pages/' + id)).json()).doc).includes('第二段正文')
  })
  await page.getByRole('button', { name: '重试保存' }).click()
  await page.getByText('已保存到服务器', { exact: true }).waitFor()
  assert.equal(committed.length, 2)
  assert.equal(committed[0], committed[1])
  assert.equal(
    await page.evaluate(
      async () => (await (await fetch('/api/pages/' + location.pathname.split('/')[2])).json()).version,
    ),
    2,
  )
  const findRow = (title) =>
    sidebar.locator('.ws-row').filter({ has: page.getByRole('button', { name: title, exact: true }) })
  let row = findRow(label)
  await row.hover()
  await row.getByRole('button', { name: '管理「' + label + '」' }).click()
  await row.getByRole('button', { name: '重命名' }).click()
  await page.getByLabel('页面名称').fill(label + ' 修订')
  await page.getByRole('button', { name: '确定', exact: true }).click()
  await page
    .locator('.ws-doc-heading')
    .getByText(label + ' 修订', { exact: true })
    .waitFor()
  assert.equal(page.url(), oldURL)
  row = findRow(label + ' 修订')
  await row.hover()
  await row.getByRole('button', { name: '在「' + label + ' 修订」下新建子页' }).click()
  await page.getByLabel('页面名称').fill(label + ' 附录')
  await page.getByRole('button', { name: '创建', exact: true }).click()
  await page
    .locator('.ws-doc-heading')
    .getByText(label + ' 附录', { exact: true })
    .waitFor()
  const childURL = page.url()
  const childRow = findRow(label + ' 附录')
  await row.getByRole('button', { name: '折叠 ' + label + ' 修订', exact: true }).click()
  assert(await row.evaluate(el => el.classList.contains('chosen')))
  assert(!(await childRow.isVisible()))
  assert.equal(page.url(), childURL)
  await sidebar.getByRole('button', { name: '最近文档' }).click()
  await sidebar.locator('.ws-recents').getByText(label + ' 附录', { exact: true }).waitFor()
  await page.keyboard.press('Escape')
  await row.getByRole('button', { name: '展开 ' + label + ' 修订', exact: true }).click()
  assert(await childRow.evaluate(el => el.classList.contains('chosen')))
  await childRow.hover()
  await childRow.getByRole('button', { name: '管理「' + label + ' 附录」' }).click()
  assert(await childRow.locator('.ws-menu').evaluate(menu => {
    const list = menu.closest('.ws-sidebar-scroll').getBoundingClientRect()
    const rect = menu.getBoundingClientRect()
    return rect.top >= list.top && rect.bottom <= list.bottom
  }), '页面管理菜单应完整显示在侧栏内')
  await childRow.getByRole('button', { name: '移动到…' }).click()
  await page.getByLabel('上级页面').selectOption('')
  await page.getByRole('button', { name: '确定', exact: true }).click()
  await page.waitForFunction(
    async () =>
      (await (await fetch('/api/pages/' + location.pathname.split('/')[2])).json()).parentId === null,
  )
  await childRow.hover()
  await childRow.getByRole('button', { name: '管理「' + label + ' 附录」' }).click()
  await childRow.getByRole('button', { name: '移动到…' }).click()
  await page.getByLabel('上级页面').selectOption(oldURL.split('/').at(-1))
  await page.getByRole('button', { name: '确定', exact: true }).click()
  await page.waitForFunction(
    async () =>
      (await (await fetch('/api/pages/' + location.pathname.split('/')[2])).json()).parentId !== null,
  )
  await page.getByRole('button', { name: '进入专注模式' }).click()
  assert(!(await sidebar.isVisible()))
  await page.getByRole('button', { name: '退出专注模式' }).click()
  await row.hover()
  await row.getByRole('button', { name: '管理「' + label + ' 修订」' }).click()
  await row.getByRole('button', { name: '移到回收站' }).click()
  await page.getByRole('dialog').getByRole('button', { name: '移到回收站' }).click()
  await row.waitFor({ state: 'hidden' })
  await sidebar.getByRole('button', { name: '回收站', exact: true }).click()
  await page
    .getByRole('dialog')
    .locator('.ws-list > div')
    .filter({has:page.getByText(label+' 修订',{exact:true})})
    .getByRole('button', { name: '恢复页面' })
    .click()
  await page.getByText(/包含同批删除的 1 个子页/).waitFor()
  await page.getByRole('button',{name:'确认恢复',exact:true}).click()
  await row.waitFor()
  await page.getByRole('dialog').getByRole('button', { name: '关闭', exact: true }).click()
  await page.goto(childURL)
  await page
    .locator('.ws-doc-heading')
    .getByText(label + ' 附录', { exact: true })
    .waitFor()
  await page.goto(oldURL)
  await editor.getByText('电控盒的第二段正文。').waitFor()
  await page.getByRole('button', { name: '版本历史' }).click()
  await page.getByRole('dialog').getByRole('button', { name: /^v1 / }).click()
  await page.getByRole('button', { name: '将 v1 恢复为新版' }).click()
  await page.waitForFunction(
    () =>
      !document.querySelector('dialog') &&
      !document.querySelector('.tiptap')?.textContent?.includes('第二段正文'),
  )
  const parentId = childURL.split('/').at(-1)
  const prefix = label + ' 排序 '
  for (const letter of 'ABCD') {
    const result = await page.request.post('/api/pages', { data: { title: prefix + letter, parentId } })
    assert.equal(result.status(), 201)
  }
  async function order(expected) {
    await page.waitForFunction(({ prefix, expected }) =>
      [...document.querySelectorAll('.ws-sidebar nav .ws-page-link')]
        .map(link => link.title).filter(title => title.startsWith(prefix))
        .map(title => title.slice(prefix.length)).join('') === expected,
    { prefix, expected })
    const siblings = (await (await page.request.get('/api/pages')).json())
      .filter(p => p.parentId === parentId && !p.deletedAt)
    assert.deepEqual(siblings.map(p => p.title), [...expected].map(letter => prefix + letter))
    assert.deepEqual(siblings.map(p => p.position), [...expected].map((_, i) => i + 1))
  }
  async function manage(letter, action) {
    const item = findRow(prefix + letter)
    await item.hover()
    await item.getByRole('button', { name: '管理「' + prefix + letter + '」' }).click()
    await item.getByRole('button', { name: action, exact: true }).click()
  }
  await page.reload()
  await order('ABCD')
  await manage('B', '移到回收站')
  await page.getByRole('dialog').getByRole('button', { name: '移到回收站' }).click()
  await findRow(prefix + 'B').waitFor({ state: 'hidden' })
  await manage('D', '上移')
  await order('ADC')
  await sidebar.getByRole('button', { name: '回收站', exact: true }).click()
  const trash = page.getByRole('dialog')
  await trash.locator('.ws-list > div').filter({ hasText: prefix + 'B' }).getByRole('button', { name: '恢复页面' }).click()
  await trash.getByRole('button',{name:'确认恢复'}).click()
  await order('ABDC')
  await trash.getByRole('button', { name: '关闭', exact: true }).click()
  await manage('C', '上移')
  await order('ABCD')
  await page.reload()
  await order('ABCD')
  console.log('PASS 删除后重排再恢复，侧栏与数据库次序一致，上移一次只移动一位，刷新后仍保留')
  assert.deepEqual(errors, [])
  console.log(
    'PASS 登录、新建、跨段保存、响应丢失后的幂等重试、改名原链接、子页移出与移入、专注模式、子树回收恢复、旧链接与历史恢复',
  )
} finally {
  await browser.close()
}
