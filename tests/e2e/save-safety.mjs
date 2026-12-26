// Use a disposable workspace. Each case gets its own document and IndexedDB.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, test } from 'node:test'
import { launchTimedBrowser, waitForAsync } from './timed-browser.mjs'
import { diagram } from './manual.mjs'

const { E2E_ORIGIN: baseURL, E2E_USER: username, E2E_PASSWORD: password } = process.env
assert(baseURL && username && password, '需要 E2E_ORIGIN、E2E_USER 和 E2E_PASSWORD')
const desktop = { width: 1320, height: 850 }
const { browser, closeBrowser } = await launchTimedBrowser('save-safety')
after(closeBrowser)

const doc = (...texts) => ({
  type: 'doc',
  content: texts.map(text => ({ type: 'paragraph', content: [{ type: 'text', text }] })),
})
// Reuse only the login cookie. Each test gets fresh browser storage and pages.
let storageState
async function fixture(t, ...texts) {
  const context = await browser.newContext({ baseURL, storageState, viewport: desktop, serviceWorkers: 'block' })
  t.after(() => context.close())
  const page = await context.newPage()
  page.setDefaultTimeout(8000)
  async function api(path, method = 'GET', data) {
    const response = await context.request.fetch('/api/' + path, { method, data })
    assert(response.ok(), method + ' ' + path + ' HTTP ' + response.status())
    return response.json()
  }
  if (!storageState) {
    await api('login', 'POST', { username, password })
    storageState = await context.storageState()
  }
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

async function lostReceipt(t) {
  const f = await fixture(t, '第一版')
  const { page, api, path, append, button, server } = f
  const content = path + '/content'
  const keys = []
  page.on('request', req => {
    if (req.url().endsWith('/api/' + content)) keys.push(req.postDataJSON().key)
  })
  await page.route('**/api/' + content, async route => {
    const saved = await route.fetch()
    assert.equal((await saved.json()).version, 2)
    await route.abort('failed')
  }, { times: 1 })
  await append('本机提交')
  await button('重试保存').waitFor()
  await server(['第一版本机提交'], 2)
  const { instanceId } = await api(path)
  await api(content, 'PUT', { baseInstanceId: instanceId, baseVersion: 2, key: randomUUID(), doc: doc('其他窗口第三版') })
  async function replay(trigger) {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url().endsWith('/api/' + content)), trigger(),
    ])
    assert.equal(keys.length, 2)
    assert.equal(keys[0], keys[1])
    assert.equal(response.status(), 200)
    return response.json()
  }
  async function checkHead() {
    await server(['其他窗口第三版'], 3)
    assert.deepEqual((await api(path + '/history')).map(v => v.version), [3, 2, 1])
    const { id } = await api('me')
    await waitForAsync(page, async key => {
      const db = await new Promise(resolve => {
        const open = indexedDB.open('thinkflow-workspace')
        open.onsuccess = () => resolve(open.result)
      })
      try {
        return await new Promise(resolve => {
          const read = db.transaction('items').objectStore('items').get(key)
          read.onsuccess = () => resolve(read.result?.version === 3 &&
            read.result.doc.content[0].content[0].text === '其他窗口第三版')
        })
      } finally { db.close() }
    }, id + '/page/' + f.id)
  }
  return { ...f, replay, checkHead }
}

test('旧回执重试时已经读到第三版，正文和离线缓存不得回退', async t => {
  const { page, editor, saved, replay, checkHead } = await lostReceipt(t)
  const receipt = await replay(() => page.reload())
  await saved()
  assert.equal(await editor.textContent(), '其他窗口第三版')
  assert.deepEqual(receipt, { version: 2, headVersion: 3 })
  await checkHead()
})

test('旧回执重试期间继续输入，保留草稿并对照最新正文', async t => {
  const { page, path, editor, button, append, ready, replay, checkHead } = await lostReceipt(t)
  await page.route('**/api/' + path, async route => {
    await append('保留这句话')
    await route.continue()
  }, { times: 1 })
  const receipt = await replay(() => button('重试保存').click())
  assert.deepEqual(receipt, { version: 2, headVersion: 3 })
  await button('查看两个版本').click()
  assert.equal(await page.getByLabel('编辑合并稿').textContent(), '其他窗口第三版')
  await checkHead()
  await page.reload()
  await ready()
  await button('查看两个版本').waitFor()
  assert.equal(await editor.textContent(), '第一版本机提交保留这句话')
  await checkHead()
})

test('旧回执需要重新读取正文但请求失败时，保留重试入口和本机文字', async t => {
  const { page, path, editor, button, saved, replay, checkHead } = await lostReceipt(t)
  await page.route('**/api/' + path, route => route.fulfill({
    status: 503, json: { message: '暂时无法读取第三版' },
  }), { times: 1 })
  const retry = button('重试保存')
  await replay(() => retry.click())
  await page.getByText('暂时无法读取第三版', { exact: false }).waitFor()
  assert.equal(await editor.textContent(), '第一版本机提交')
  await retry.click()
  await saved()
  assert.equal(await editor.textContent(), '其他窗口第三版')
  await checkHead()
})

async function navigate(page, id, text) {
  await page.evaluate(id => {
    history.pushState({}, '', '/p/' + id)
    dispatchEvent(new PopStateEvent('popstate'))
  }, id)
  await page.locator('.ws-document .tiptap').getByText(text, { exact: true }).waitFor()
}

async function expectDraftLocks(page, ...ids) {
  await waitForAsync(page, async ids => {
    const locks = (await navigator.locks.query()).held.filter(lock => lock.name.startsWith('thinkflow-workspace/'))
    return locks.length === ids.length && ids.every(id => locks.some(lock => lock.name.includes('/draft/' + id + '/')))
  }, ids)
}

test('切页释放干净草稿锁，后台保存完成后再释放未确认页面', async t => {
  const { page, api, id, path, append, server } = await fixture(t, '甲')
  const other = await api('pages', 'POST', { title: randomUUID(), doc: doc('乙') })
  await navigate(page, other.id, '乙')
  await expectDraftLocks(page, other.id)
  await navigate(page, id, '甲')
  await expectDraftLocks(page, id)
  const pending = Promise.withResolvers()
  await page.route('**/api/' + path + '/content', route => pending.resolve(route), { times: 1 })
  await Promise.all([page.waitForRequest('**/api/' + path + '/content'), append('修改')])
  const route = await pending.promise
  try {
    await navigate(page, other.id, '乙')
    await expectDraftLocks(page, id, other.id)
  } finally { await route.continue() }
  await expectDraftLocks(page, other.id)
  await server(['甲修改'], 2)
  await page.context().setOffline(true)
  await navigate(page, id, '甲修改')
  await append('离线')
  await navigate(page, other.id, '乙')
  await expectDraftLocks(page, id, other.id)
  await navigate(page, id, '甲修改离线')
  await expectDraftLocks(page, id)
})

test('直达正文与目录并发读取，目录拒绝时不打开缓存，后续导航优先', async t => {
  const { page, api, path, editor } = await fixture(t, '原页面')
  const other = await api('pages', 'POST', { title: randomUUID(), doc: doc('后续导航') })
  const pending = Promise.withResolvers()
  await page.route('**/api/pages', route => pending.resolve(route), { times: 1 })
  await Promise.all([page.waitForResponse('**/api/' + path), page.reload()])
  const directory = await pending.promise
  await directory.fulfill({ status: 403, json: { message: '无权读取目录' } })
  await page.getByText('无权读取目录').waitFor()
  assert.equal(await editor.count(), 0)
  const delayed = Promise.withResolvers()
  await page.route('**/api/pages', route => delayed.resolve(route), { times: 1 })
  await Promise.all([page.waitForResponse('**/api/' + path), page.reload()])
  await navigate(page, other.id, '后续导航')
  await (await delayed.promise).continue()
  await page.locator('.ws-page-link[aria-current=page]').waitFor()
  assert.equal(await editor.textContent(), '后续导航')
  assert.equal(new URL(page.url()).pathname, '/p/' + other.id)
})
