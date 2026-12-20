// Two isolated Compose projects take turns serving the same browser origin.
// Keep the browser profile, cookies and real IndexedDB across the cutover.
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium, request } from 'playwright-core'
import { downCompose, runCompose, writeTestCompose } from './compose-helper.mjs'

const root = await mkdtemp(join(tmpdir(), 'jiance-draft-'))
const prefix = 'jiance-draft-' + randomUUID()
const source = prefix + '-source', target = prefix + '-target'
const credentials = { username: 'writer', password: randomBytes(20).toString('hex') }
const compose = (site, ...args) => runCompose(join(root, site), site, args)
const up = (site, ...services) => compose(site, 'up', '-d', '--no-build', '--pull', 'never', '--wait', '--wait-timeout', '180', ...services)
const doc = text => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] })
const textOf = page => page.doc.content[0].content[0].text
async function api(client, method, path, data) {
  const response = await client.fetch('/api/' + path, { method, data })
  assert(response.ok(), method + ' ' + path + ' HTTP ' + response.status())
  return response.json()
}
async function append(page, editor, text) {
  await editor.locator('p').click()
  await page.keyboard.press('End')
  await page.keyboard.insertText(text)
}
async function leaveDraft(page, snapshot, legacy = false) {
  const context = page.context()
  const editor = page.locator('.ws-document .tiptap[contenteditable=true]')
  await editor.waitFor()
  assert.equal(await editor.textContent(), textOf(snapshot))
  await context.setOffline(true)
  await append(page, editor, '离线补充')
  await page.waitForFunction(() => document.querySelector('.ws-status')?.textContent === '草稿已存本机')
  const baseline = await page.evaluate(async ({ id, legacy }) => {
    const read = req => new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
    const db = await read(indexedDB.open('manual-workspace'))
    try {
      const prefix = Object.keys(sessionStorage).find(key => key.includes('/draft/' + id + '/'))
      const key = prefix + sessionStorage.getItem(prefix)
      const tx = db.transaction('items', 'readwrite')
      const items = tx.objectStore('items')
      const draft = await read(items.get(key))
      const baseline = [draft.version, draft.baseInstanceId]
      if (legacy) {
        delete draft.baseInstanceId
        items.put(draft, key)
      }
      await new Promise((resolve, reject) => {
        tx.oncomplete = resolve
        tx.onabort = () => reject(tx.error)
      })
      return baseline
    } finally { db.close() }
  }, { id: snapshot.id, legacy })
  assert.deepEqual(baseline, [snapshot.version, snapshot.instanceId])
  await page.close()
  await context.setOffline(false)
}

let browser
try {
  for (const site of [source, target]) await writeTestCompose(join(root, site))
  up(source)
  runCompose(join(root, source), source, ['exec', '-T', 'app', 'node', 'server/cli.mjs', 'init', credentials.username],
    credentials.password + '\n')
  const address = compose(source, 'port', 'app', '8080')
  assert.match(address, /^127\.0\.0\.1:\d+$/)
  const baseURL = 'http://' + address
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  })
  const context = await browser.newContext({ baseURL, serviceWorkers: 'block' })
  context.setDefaultTimeout(15000)
  const client = context.request
  const account = await api(client, 'POST', 'login', credentials)
  const { id } = await api(client, 'POST', 'pages', { title: '同站点恢复', doc: doc('备份正文') })
  const path = 'pages/' + id, url = '/p/' + id
  const latest = () => api(client, 'GET', path)
  async function secondVersion(writer, text) {
    const first = await api(writer, 'GET', path)
    assert.equal(first.version, 1)
    assert.equal(textOf(first), '备份正文')
    assert(first.instanceId)
    await api(writer, 'PUT', path + '/content', {
      baseVersion: 1, baseInstanceId: first.instanceId, key: randomUUID(), doc: doc(text),
    })
    const second = await api(writer, 'GET', path)
    assert.equal(second.version, 2)
    assert.equal(textOf(second), text)
    assert.equal(second.instanceId, first.instanceId)
    return second
  }
  const { id: backup } = await api(client, 'POST', 'backups')
  const original = await secondVersion(client, '源站第二版')
  const oldPage = await context.newPage()
  await oldPage.goto(url)
  await leaveDraft(oldPage, original)
  assert.equal((await latest()).version, 2)
  assert.deepEqual(await api(client, 'GET', 'me'), account)

  compose(source, 'stop', 'app')
  const file = join(root, target, 'docker-compose.yml')
  const yaml = await readFile(file, 'utf8')
  assert(yaml.includes('127.0.0.1:0:8080'))
  await writeFile(file, yaml.replace('127.0.0.1:0:8080', address + ':8080'))
  up(target, 'postgres')
  compose(target, 'run', '--rm', '--no-deps', '--pull', 'never', '-T', '-v', source + '_backups:/backups:ro',
    'app', 'node', 'server/backup.mjs', 'restore', backup)
  up(target)
  assert.equal(compose(target, 'port', 'app', '8080'), address)
  assert.equal((await client.get('/api/me')).status(), 401)
  console.log('PASS 同源切换后，备份时有效的登录会话已失效')

  const other = await request.newContext({ baseURL })
  let restored
  try {
    assert.deepEqual(await api(other, 'POST', 'login', credentials), account)
    restored = await secondVersion(other, '目标站第二版')
    assert.notEqual(restored.instanceId, original.instanceId)
  } finally { await other.dispose() }

  const writes = []
  context.on('request', req => {
    if (req.method() === 'PUT' && req.url().endsWith('/api/' + path + '/content')) writes.push(req.postDataJSON())
  })
  async function compare(page, local, remote) {
    const button = page.getByRole('button', { name: '查看两个版本', exact: true })
    await button.waitFor()
    await page.locator('.ws-document .tiptap').waitFor()
    assert.equal(await page.locator('.ws-document .tiptap').textContent(), local)
    await button.click()
    const left = page.getByLabel('版本正文', { exact: true })
    const right = page.getByLabel('编辑合并稿', { exact: true })
    await left.waitFor()
    await right.waitFor()
    assert.equal(await left.textContent(), local)
    assert.equal(await right.textContent(), textOf(remote))
    // Observe a full autosave interval even when neither editor receives input.
    await delay(1000)
    assert.equal(writes.length, 0, '核对前不应自动提交草稿')
    assert.deepEqual(await latest(), remote)
    return right
  }
  const page = await context.newPage()
  await page.goto(url)
  await page.getByLabel('账号', { exact: true }).fill(credentials.username)
  await page.getByLabel('密码', { exact: true }).fill(credentials.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await compare(page, '源站第二版离线补充', restored)
  await page.reload()
  const merged = await compare(page, '源站第二版离线补充', restored)
  await append(page, merged, '离线补充')
  await page.getByRole('button', { name: '采用合并稿并保存', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('.ws-status')?.textContent === '已保存到服务器')
  assert.equal(writes.length, 1)
  assert.equal(writes[0].baseVersion, 2)
  assert.equal(writes[0].baseInstanceId, restored.instanceId)
  const final = await latest()
  assert.equal(final.version, 3)
  assert.equal(textOf(final), '目标站第二版离线补充')
  console.log('PASS 重新登录、刷新均保留旧草稿，同号新版不被覆盖，确认合并后仅写入一次')

  writes.length = 0
  await leaveDraft(page, final, true)
  const legacy = await context.newPage()
  await legacy.goto(url)
  await compare(legacy, textOf(final) + '离线补充', final)
  console.log('PASS 旧客户端草稿缺少实例标识，保留草稿并要求人工核对')
} finally {
  await browser?.close()
  try {
    for (const site of [target, source]) downCompose(join(root, site), site)
  } finally { await rm(root, { recursive: true, force: true }) }
}
