// Use a disposable account. Only the first upload is paused, all other requests
// go to the running application and the final document is read from PostgreSQL.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, test } from 'node:test'
import { chromium } from 'playwright-core'
import { diagram } from './manual.mjs'

const { E2E_ORIGIN: baseURL, E2E_USER: username, E2E_PASSWORD: password } = process.env
assert(baseURL && username && password, '需要 E2E_ORIGIN、E2E_USER 和 E2E_PASSWORD')
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
})
after(() => browser.close())

const image = index => ({ name: 'image-' + index + '.png', mimeType: 'image/png', buffer: diagram(index) })
const first = image(1), second = image(2)
const upload = '**/api/assets'
// Reuse only the login cookie. Each test gets fresh browser storage and pages.
let storageState
async function fixture(t) {
  const context = await browser.newContext({ baseURL, storageState, serviceWorkers: 'block' })
  t.after(() => context.close())
  const page = await context.newPage()
  page.setDefaultTimeout(12000)
  async function api(path, data) {
    const response = await context.request.fetch('/api/' + path, { method: data ? 'POST' : 'GET', data })
    assert(response.ok(), path + ' HTTP ' + response.status())
    return response.json()
  }
  if (!storageState) {
    await api('login', { username, password })
    storageState = await context.storageState()
  }
  async function create() {
    const title = '队列测试 ' + randomUUID()
    const content = ['甲', '乙', '丙'].map(text => ({ type: 'paragraph', content: [{ type: 'text', text }] }))
    const { id } = await api('pages', { title, doc: { type: 'doc', content } })
    return { id, title }
  }
  const source = await create(), other = await create()
  const editor = page.locator('.ws-document .tiptap[contenteditable=true]')
  const pending = page.locator('.editor-uploads')
  const button = name => page.getByRole('button', { name, exact: true })
  async function select(file, text) {
    await editor.getByText(text, { exact: true }).click()
    await page.keyboard.press('End')
    await button('插入图片').click()
    await page.getByLabel('选择上传文件').setInputFiles(file)
    await pending.getByText(file.name, { exact: true }).waitFor()
  }
  const requests = []
  page.on('request', req => {
    if (req.method() === 'POST' && req.url().endsWith('/api/assets')) requests.push(req)
  })
  const gate = Promise.withResolvers()
  t.after(() => gate.resolve())
  await page.route(upload, async route => {
    const fail = await gate.promise
    if (fail) await route.fulfill({ status: 503, json: { message: '测试上传失败' } })
    else await route.continue()
  }, { times: 1 })
  await page.goto('/p/' + source.id)
  await Promise.all([page.waitForRequest(upload), select(first, '甲')])
  await select(second, '乙')
  assert.equal(requests.length, 1, '首个文件仍在上传')
  async function verify() {
    await pending.waitFor({ state: 'hidden' })
    await page.locator('.ws-status').getByText('已保存到服务器', { exact: true }).waitFor({ state: 'attached' })
    const { doc } = await api('pages/' + source.id)
    const expected = ['甲', first.name, '乙', second.name, '丙']
    assert.deepEqual(doc.content.map(n => n.type === 'image' ? n.attrs.alt : n.content[0].text), expected)
    await page.reload()
    await editor.waitFor()
    assert.deepEqual(await editor.locator('> *').evaluateAll(nodes => nodes.map(n => n.alt || n.textContent)), expected)
    assert.equal(await pending.count(), 0)
  }
  return { page, editor, pending, api, button, requests, release: gate.resolve, verify, source, other }
}

test('上传中再次选图，两批按原位置自动插入且各上传一次', async t => {
  const { release, verify, requests } = await fixture(t)
  release()
  await verify()
  assert.equal(requests.length, 2)
})

test('首批失败不阻塞下一批，手动重试只补回失败项', async t => {
  const { editor, button, release, verify, requests } = await fixture(t)
  release(true)
  await editor.getByAltText(second.name).waitFor()
  assert.equal(requests.length, 2)
  await button('重试').click()
  await verify()
  assert.equal(requests.length, 3)
})

test('切换页面后上传响应不写入新页，原页保留两份待传文件', async t => {
  const { page, editor, pending, api, release, requests, source, other } = await fixture(t)
  async function open({ title, id }) {
    await page.locator('.ws-page-link').getByText(title, { exact: true }).click()
    await page.waitForURL('/p/' + id)
    await editor.waitFor()
  }
  await open(other)
  const finished = page.waitForEvent('requestfinished', req => req === requests[0])
  release()
  await finished
  assert.equal(await editor.locator('img').count(), 0)
  assert.equal(await pending.count(), 0)
  await open(source)
  for (const file of [first, second]) await pending.getByText(file.name, { exact: true }).waitFor()
  assert.equal(await editor.locator('img').count(), 0)
  assert.equal(requests.length, 1)
  for (const { id } of [source, other]) assert.equal((await api('pages/' + id)).version, 1)
})
