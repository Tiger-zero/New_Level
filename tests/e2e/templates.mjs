// Run against a production build with a disposable account. Creates four pages.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chromium } from 'playwright-core'

const { E2E_ORIGIN: baseURL, E2E_USER: username, E2E_PASSWORD: password } = process.env
assert(baseURL && username && password, '需要 E2E_ORIGIN、E2E_USER 和 E2E_PASSWORD')
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
})
const page = await browser.newPage({ baseURL, viewport: { width: 1440, height: 900 } })
const errors = []
page.on('pageerror', error => errors.push(String(error)))
const sidebar = page.locator('.ws-sidebar')
const editor = page.locator('.ws-document .tiptap')
const outline = page.getByLabel('页内大纲')
const button = (root, name) => root.getByRole('button', { name, exact: true })
const link = title => button(sidebar, title)
const opened = async title => {
  await page.locator('.ws-doc-heading').getByText(title, { exact: true }).waitFor()
  await editor.waitFor()
}
async function snapshot(id) {
  const response = await page.request.get('/api/pages/' + id)
  assert.equal(response.status(), 200)
  return response.json()
}
async function create(title, template, parent, source) {
  if (parent) {
    await link(parent).hover()
    await button(sidebar, '在「' + parent + '」下新建子页').click()
  } else await button(sidebar, '新建页面').click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('页面名称').fill(title)
  const select = dialog.getByRole('combobox', { name: '页面模板' })
  assert.equal(await select.inputValue(), '')
  await select.selectOption({ label: template })
  if (source) await dialog.getByRole('combobox', { name: '来源页面' }).selectOption(source.id)
  await button(dialog, '创建').click()
  await opened(title)
  const result = await snapshot(new URL(page.url()).pathname.split('/').at(-1))
  assert.equal(result.title, title)
  return result
}

// Compare the saved body separately from the IDs of every block, including nested ones.
function bodyAndIds(doc) {
  const ids = new Set()
  const body = structuredClone(doc)
  function collect(node) {
    if (node.type === 'text' || node.type === 'hardBreak') return
    const id = node.attrs?.id
    assert(id && !ids.has(id), '缺失或重复的块 ID')
    ids.add(id)
    delete node.attrs.id
    node.content?.forEach(collect)
  }
  body.content.forEach(collect)
  return { body, ids }
}

try {
  await page.goto('/')
  await page.getByLabel('账号', { exact: true }).fill(username)
  await page.getByLabel('密码', { exact: true }).fill(password)
  await button(page, '登录').click()
  const suffix = randomUUID().slice(0, 8)
  const manual = await create('手册 ' + suffix, '操作手册')
  const headings = ['准备工作', '操作步骤', '结果检查', '常见问题']
  await editor.locator('.editor-contents button').first().waitFor()
  assert.deepEqual(await editor.locator('.editor-contents button').allTextContents(), headings)
  assert.deepEqual(manual.doc.content.map(n => n.type), [
    'tableOfContents', 'heading', 'paragraph', 'heading', 'orderedList', 'heading', 'taskList', 'heading', 'paragraph',
  ])
  const saved = page.waitForResponse(r =>
    r.url().endsWith('/api/pages/' + manual.id + '/content') && r.request().method() === 'PUT')
  await editor.getByRole('checkbox').check()
  assert.equal((await saved).status(), 200)
  const source = await snapshot(manual.id)
  assert.equal(source.doc.content.find(n => n.type === 'taskList').content[0].attrs.checked, true)
  const child = await create('每天需要逐项核对的长标题计划 ' + suffix, '每日计划', manual.title)
  assert.equal(child.parentId, manual.id)
  assert.deepEqual(await editor.locator('h2').allTextContents(), ['今日重点', '待办清单', '今日回顾'])
  assert.equal(await editor.getByRole('checkbox').isChecked(), false)
  const grandchild = await create('阅读记录 ' + suffix, '读书笔记', child.title)
  assert.equal(grandchild.parentId, child.id)
  assert.equal(await editor.locator('blockquote').count(), 1)
  console.log('PASS 操作手册目录与待办保存、每日计划子页、读书笔记孙页')

  const copy = await create('副本 ' + suffix, '使用已有页面', null, source)
  assert.notEqual(copy.id, source.id)
  assert.equal(copy.version, 1)
  assert.equal(copy.parentId, null)
  const original = bodyAndIds(source.doc), duplicate = bodyAndIds(copy.doc)
  assert.deepEqual(duplicate.body, original.body)
  assert.equal(duplicate.ids.size, original.ids.size)
  for (const id of duplicate.ids) assert(!original.ids.has(id))
  const pages = await (await page.request.get('/api/pages')).json()
  assert(!pages.some(p => p.parentId === copy.id))
  assert(await editor.getByRole('checkbox').isChecked())
  console.log('PASS 复用已有页面时保留已保存的正文并重建嵌套块 ID，排除子页面和历史')

  await button(sidebar, '折叠全部子页').click()
  await link(child.title).waitFor({ state: 'hidden' })
  const filter = sidebar.getByRole('searchbox', { name: '筛选页面标题' })
  await filter.fill(grandchild.title)
  await link(grandchild.title).waitFor()
  assert.deepEqual(await sidebar.locator('nav .ws-page-link').allTextContents(),
    [manual.title, child.title, grandchild.title])
  assert.equal(await link(grandchild.title).locator('mark').textContent(), grandchild.title)
  await filter.press('Enter')
  await opened(grandchild.title)
  await button(sidebar, '清空筛选').click()
  await link(child.title).waitFor({ state: 'hidden' })
  await filter.fill(copy.title)
  await link(copy.title).waitFor()
  await button(page, '切换页面树').click()
  await sidebar.waitFor({ state: 'hidden' })
  await button(page, '在页面树中定位当前页').click()
  await link(grandchild.title).waitFor()
  assert.equal(await filter.inputValue(), '')
  assert.equal(await link(grandchild.title).getAttribute('aria-current'), 'page')
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-current') === 'page')
  console.log('PASS 筛选保留祖先路径、回车打开唯一命中、清空后恢复折叠、定位当前页展开并聚焦')

  await link(manual.title).click()
  await opened(manual.title)
  const children = outline.locator('.editor-outline-children button')
  await children.first().waitFor()
  assert.deepEqual(await children.allTextContents(), [child.title])
  const title = children.locator('.editor-outline-link')
  assert(await title.evaluate(el => el.scrollWidth > el.clientWidth), '默认省略超长标题')
  await button(outline, '大纲设置').click()
  await outline.getByLabel('显示完整标题').check()
  assert(await title.evaluate(el => el.scrollWidth <= el.clientWidth), '开启完整标题后文字应换行')
  await outline.getByLabel('包含子页面').uncheck()
  await children.waitFor({ state: 'hidden' })
  await page.reload()
  await opened(manual.title)
  await button(outline, '大纲设置').click()
  assert(await outline.getByLabel('显示完整标题').isChecked())
  assert(!(await outline.getByLabel('包含子页面').isChecked()))
  assert.equal(await children.count(), 0)
  await outline.getByLabel('包含子页面').check()
  await button(outline, child.title).click()
  await opened(child.title)
  assert.equal(new URL(page.url()).pathname, '/p/' + child.id)
  await button(outline, grandchild.title).waitFor()
  assert.deepEqual(errors, [])
  console.log('PASS 大纲仅列直接子页面，设置刷新后保留，点击跳转后更新子页面列表')
} finally {
  await browser.close()
}
