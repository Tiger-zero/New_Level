// Use a disposable workspace. Each case gets its own document and IndexedDB.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, test } from 'node:test'
import { chromium } from 'playwright-core'
import { diagram } from './manual.mjs'

const { E2E_ORIGIN: baseURL, E2E_USER: username, E2E_PASSWORD: password } = process.env
assert(baseURL && username && password, '需要 E2E_ORIGIN、E2E_USER 和 E2E_PASSWORD')
const desktop = { width: 1320, height: 850 }
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
})
after(() => browser.close())

const doc = (...texts) => ({
  type: 'doc',
  content: texts.map(text => ({ type: 'paragraph', content: [{ type: 'text', text }] })),
})
async function fixture(t, ...texts) {
  const context = await browser.newContext({ baseURL, viewport: desktop, serviceWorkers: 'block' })
  t.after(() => context.close())
  const page = await context.newPage()
  page.setDefaultTimeout(8000)
  async function api(path, method = 'GET', data) {
    const response = await context.request.fetch('/api/' + path, { method, data })
    assert(response.ok(), method + ' ' + path + ' HTTP ' + response.status())
    return response.json()
  }
  await api('login', 'POST', { username, password })
  const { id } = await api('pages', 'POST', { title: t.name + ' ' + randomUUID(), doc: doc(...texts) })
  const path = 'pages/' + id
  const button = name => page.getByRole('button', { name, exact: true })
  const editor = page.locator('.ws-document .tiptap')
  const ready = () => page.locator('.ws-document .tiptap[contenteditable=true]').waitFor()
  const saved = () => page.locator('.ws-status').getByText('已保存到服务器', { exact: true }).waitFor({ state: 'attached' })
  async function append(text) {
    await editor.locator('p').first().click()
    await page.keyboard.press('End')
    await page.keyboard.insertText(text)
  }
  async function server(expected, version, pageId = id) {
    const snapshot = await api('pages/' + pageId)
    assert.deepEqual(snapshot.doc.content.map(n => n.type === 'image' ? '图片' : n.content.map(c => c.text).join('')), expected)
    assert.equal(snapshot.version, version)
  }
  await page.goto('/p/' + id)
  await ready()
  return { page, api, id, path, button, editor, ready, saved, append, server }
}

// Stop exactly one request while the user interacts with the editor.
async function pausePost(page, path, send, during) {
  const url = '**/api/' + path
  const release = Promise.withResolvers()
  await page.route(url, async route => {
    await release.promise
    await route.continue()
  }, { times: 1 })
  const [response] = await Promise.all([
    page.waitForResponse(r => r.url().endsWith('/api/' + path) && r.request().method() === 'POST'),
    (async () => {
      try {
        await Promise.all([page.waitForRequest(url), send()])
        await during()
      } finally { release.resolve() }
    })(),
  ])
  assert.equal(response.status(), 201)
  return response.json()
}

test('上传跨越只读切换后，删除乙段仍保留图片和丙段', async t => {
  const { page, button, editor, ready, saved, append, server } = await fixture(t, '甲', '乙', '丙')
  await editor.locator('p').first().click()
  await page.keyboard.press('End')
  await button('插入图片').click()
  const image = { name: '插图.png', mimeType: 'image/png', buffer: diagram(1) }
  const asset = await pausePost(page, 'assets', () => page.getByLabel('选择上传文件').setInputFiles(image), async () => {
    await page.setViewportSize({ width: 650, height: 820 })
    await page.locator('.tiptap[contenteditable=false]').waitFor()
  })
  await editor.locator('img').waitFor()
  await page.locator('.editor-uploads').waitFor({ state: 'hidden' })
  await saved()
  await server(['甲', '图片', '乙', '丙'], 2)

  await page.setViewportSize(desktop)
  await ready()
  const second = editor.getByText('乙', { exact: true })
  await second.click()
  await second.hover()
  await button('块操作与拖动').click()
  await page.getByRole('menuitem', { name: '删除此块', exact: true }).click()
  await second.waitFor({ state: 'detached' })
  await saved()
  await server(['甲', '图片', '丙'], 3)
  await page.reload()
  await ready()
  assert.deepEqual(await editor.locator('> *').evaluateAll(nodes => nodes.map(n => n.getAttribute('src') || n.textContent)),
    ['甲', '/api/assets/' + asset.id, '丙'])
  await append('修改')
  await saved()
  await server(['甲修改', '图片', '丙'], 4)
})

test('历史恢复已提交但回读失败时禁止编辑，重试只读取新版', async t => {
  const { page, path, button, editor, ready, saved, append, server } = await fixture(t, '原文')
  await append('第二版')
  await saved()
  await button('版本历史').click()
  await page.getByRole('button', { name: /^v1 ·/ }).click()
  let restores = 0
  page.on('request', req => { if (req.url().endsWith('/history/1/restore')) restores++ })
  const url = '**/api/' + path
  const pending = Promise.withResolvers()
  await page.route(url, route => pending.resolve(route), { times: 1 })
  await Promise.all([page.waitForRequest(url), button('将 v1 恢复为新版').click()])
  const read = await pending.promise
  const editableDuringRead = await page.locator('.ws-document [contenteditable=true]').count()
  await read.fulfill({ status: 503, json: { message: '模拟回读失败' } })
  const retry = button('重新加载页面')
  await retry.or(page.getByText('模拟回读失败')).first().waitFor()
  assert.equal(await page.locator('.ws-document [contenteditable=true]').count(), 0)
  assert.equal(editableDuringRead, 0)
  await server(['原文'], 3)
  await page.route(url, route => route.abort('failed'), { times: 1 })
  await Promise.all([page.waitForEvent('requestfailed', req => req.url().endsWith('/api/' + path)), retry.click()])
  await retry.waitFor()
  assert.equal(await editor.count(), 0, '断网时不能重新打开已过期的缓存正文')
  await retry.click()
  await ready()
  assert.equal(restores, 1)
  assert.equal(await editor.textContent(), '原文')
  await append('继续编辑')
  await saved()
  await server(['原文继续编辑'], 4)
  await page.reload()
  await ready()
  assert.equal(await editor.textContent(), '原文继续编辑')
})

test('冲突另存期间继续输入，副本保留点击时快照，原草稿刷新后仍可另存', async t => {
  const { page, api, id, path, editor, button, ready, append, server } = await fixture(t, '初版')
  await api(path + '/content', 'PUT', { baseVersion: 1, baseInstanceId: (await api(path)).instanceId, key: randomUUID(), doc: doc('另一窗口') })
  await append('草稿')
  const copy = button('将草稿另存为新页')
  const first = await pausePost(page, 'pages', () => copy.click(), () => append('新增内容'))
  await page.locator('button:disabled', { hasText: '将草稿另存为新页' }).waitFor({ state: 'hidden' })
  await server(['初版草稿'], 1, first.id)
  await server(['另一窗口'], 2)
  assert.equal(new URL(page.url()).pathname, '/p/' + id)
  assert.equal(await editor.textContent(), '初版草稿新增内容')
  await page.reload()
  await ready()
  assert.equal(await editor.textContent(), '初版草稿新增内容', '重新打开时未从 IndexedDB 找回新增文字')

  await page.route('**/api/pages/*', route => route.fulfill({
    status: 503, json: { message: '模拟副本读取失败' },
  }), { times: 1 })
  await copy.click()
  await page.getByText('模拟副本读取失败').waitFor()
  assert.equal(new URL(page.url()).pathname, '/p/' + id)
  await page.reload()
  await ready()
  assert.equal(await editor.textContent(), '初版草稿新增内容', '副本打开失败时不得删除原草稿')

  await page.route('**/api/pages/*', async route => {
    await append('回读时修改')
    await route.continue()
  }, { times: 1 })
  await copy.click()
  await page.getByText(/另存期间的修改仍在原页草稿中/).waitFor()
  assert.equal(new URL(page.url()).pathname, '/p/' + id)
  await page.reload()
  await ready()
  assert.equal(await editor.textContent(), '初版草稿新增内容回读时修改')

  const [response] = await Promise.all([
    page.waitForResponse(r => r.url().endsWith('/api/pages') && r.request().method() === 'POST'),
    copy.click(),
  ])
  const finalCopy = await response.json()
  await page.waitForURL('/p/' + finalCopy.id)
  await ready()
  await server(['初版草稿新增内容回读时修改'], 1, finalCopy.id)
  await page.goto('/p/' + id)
  await ready()
  assert.equal(await editor.textContent(), '另一窗口')
})
