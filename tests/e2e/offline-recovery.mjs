import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { chromium, request } from 'playwright-core'
import pg from 'pg'

// Run against a prepared test database and a spare loopback port.
// Start and stop only the child application created by this probe.
assert(process.env.DATABASE_URL && process.env.E2E_PASSWORD && process.env.E2E_USER)
const port = Number(process.env.OFFLINE_TEST_PORT || 18313)
const origin = 'http://127.0.0.1:' + port
const api = await request.newContext({ baseURL: origin })
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL })
const profile = await mkdtemp(join(tmpdir(), 'thinkflow-offline-'))
const browser = () => chromium.launchPersistentContext(profile, {
  executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
  args: ['--no-sandbox', '--disable-dev-shm-usage'], headless: true, baseURL: origin,
})
let app, context, page, id
async function start() {
  app = spawn(process.env.THINKFLOW_BIN || './thinkflow', ['serve'], {
    cwd: process.env.OFFLINE_APP_ROOT || process.cwd(),
    env: { ...process.env, BIND_HOST: '127.0.0.1', PORT: String(port) }, stdio: 'ignore',
  })
  for (let i = 0; i < 80; i++) {
    if (app.exitCode !== null) throw new Error('测试应用未启动')
    if ((await api.get('/api/health').catch(() => null))?.ok()) return
    await sleep(100)
  }
  throw new Error('等待测试应用超时')
}
async function stop() {
  if (!app || app.exitCode !== null) return
  const exited = once(app, 'exit')
  app.kill('SIGTERM')
  // A browser keep-alive can outlive shutdown. Bound the outage setup just
  // as Compose does when stopping a container after its grace period.
  const timeout = setTimeout(() => app.kill('SIGKILL'), 3000)
  try { await exited } finally { clearTimeout(timeout) }
  app = undefined
}
async function json(response) {
  assert(response.ok(), 'HTTP ' + response.status())
  return response.json()
}
const ready = () => page.locator('.tiptap > p').first().waitFor()
async function append(text) {
  await page.locator('.tiptap > p').last().click()
  await page.keyboard.press('End')
  await page.keyboard.insertText(text)
  await page.waitForFunction(() => document.querySelector('.ws-status')?.textContent === '草稿已存本机')
}
async function check(event, content, version) {
  await ready()
  await page.waitForFunction((content) => document.querySelector('.tiptap')?.textContent === content &&
    document.querySelector('.ws-status')?.textContent === '草稿已存本机', content)
  const editor = await page.locator('.tiptap').textContent()
  const status = await page.locator('.ws-status').textContent()
  const result = await pool.query('SELECT head_version FROM pages WHERE id=$1', [id])
  assert.equal(result.rows[0].head_version, version)
  assert.equal(editor, content)
  assert.equal(status, '草稿已存本机')
  console.log(JSON.stringify({ event, id, content: editor, status, headVersion: version }))
}

try {
  await start()
  await json(await api.post('/api/login', { data: { username: process.env.E2E_USER, password: process.env.E2E_PASSWORD } }))
  const baseline = '服务器原文。'
  ;({ id } = await json(await api.post('/api/pages', { data: { title: '离线接续复验',
    doc: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: baseline }] }] },
  } })))
  const path = '/p/' + id
  context = await browser()
  await context.addCookies((await api.storageState()).cookies)
  page = context.pages()[0]
  await page.goto(path)
  await ready()
  await page.waitForFunction(() => !!navigator.serviceWorker.controller)
  await context.setOffline(true)
  await stop()
  let content = baseline + '断网输入。'
  await append('断网输入。')
  await page.reload()
  await check('普通离线刷新', content, 1)
  const cdp = await context.newCDPSession(page)
  await cdp.send('Network.enable')
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true })
  await page.reload()
  await check('禁 HTTP 缓存重载', content, 1)
  const navigation = page.waitForEvent('framenavigated', (frame) => frame === page.mainFrame())
  await cdp.send('Page.reload', { ignoreCache: true })
  await navigation
  await check('强制重载', content, 1)
  await cdp.detach()

  await context.close()
  context = await browser()
  await context.setOffline(true)
  page = await context.newPage()
  for (const restoredTab of context.pages()) if (restoredTab !== page) await restoredTab.close()
  await page.goto(path)
  await check('新浏览器进程，同一配置目录', content, 1)
  await append('重启后继续。')
  content += '重启后继续。'
  await check('在原页离线接续', content, 1)
  const second = await context.newPage()
  await second.goto(path)
  await second.getByRole('button', { name: '找回其他草稿' }).waitFor()
  assert.equal(await second.locator('.tiptap').textContent(), baseline)
  assert.equal(await second.locator('.ws-status').textContent(), '有待找回的本机草稿')
  await second.getByRole('button', { name: '找回其他草稿' }).click()
  await second.getByRole('button', { name: '在原页继续编辑' }).click()
  await second.getByText(/另一窗口正在编辑此草稿/).waitFor()
  console.log(JSON.stringify({event:'活跃会话隔离', otherTabStatus:await second.locator('.ws-status').textContent()}))

  await second.getByRole('button', { name: '关闭', exact: true }).click()
  page = second
  await append('另一窗口的文字。')
  await check('第二窗口独立离线草稿', baseline + '另一窗口的文字。', 1)
  await context.close()
  context = await browser()
  await context.setOffline(true)
  page = await context.newPage()
  for (const restoredTab of context.pages()) if (restoredTab !== page) await restoredTab.close()
  await page.goto(path)
  await page.getByRole('dialog').waitFor()
  const chooser = page.getByRole('dialog')
  const choices = chooser.locator('.ws-list > div')
  assert.equal(await choices.count(), 2)
  assert((await choices.allTextContents()).some(text => text.includes('另一窗口的文字。')))
  await choices.filter({hasText:'重启后继续。'}).getByRole('button', {name:'在原页继续编辑'}).click()
  await check('进程重启后从两份草稿选择原页接续', content, 1)
  await page.reload()
  await check('刷新后保留所选会话', content, 1)
  // A hard reload may briefly report online while the app is stopped. Any
  // already-attempted request has to be replayed with its original idempotency key.
  const pendingText = await page.evaluate(async ({ id }) => {
    const done = req => new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
    const db = await done(indexedDB.open('manual-workspace'))
    try {
      const prefix = Object.keys(sessionStorage).find(key => key.includes('/draft/' + id + '/'))
      const draft = await done(db.transaction('items').objectStore('items').get(prefix + sessionStorage.getItem(prefix)))
      return draft.pending?.doc.content[0].content[0].text
    } finally { db.close() }
  }, { id })
  const expectedTexts = [baseline]
  if (pendingText && pendingText !== content) expectedTexts.push(pendingText)
  expectedTexts.push(content)
  await start()
  await context.setOffline(false)
  await page.waitForFunction(() => document.querySelector('.ws-status')?.textContent === '有待找回的本机草稿')
  const saved = await json(await api.get('/api/pages/' + id))
  assert.equal(saved.doc.content[0].content[0].text, content)
  assert.equal(saved.version, expectedTexts.length)
  const history = await json(await api.get('/api/pages/' + id + '/history'))
  assert.equal(history.length, saved.version)
  const savedTexts = await pool.query(
    "SELECT doc #>> '{content,0,content,0,text}' AS text FROM page_versions WHERE page_id=$1 ORDER BY version", [id])
  assert.deepEqual(savedTexts.rows.map(row => row.text), expectedTexts)
  console.log(JSON.stringify({ event:'复网原页保存', id, version:saved.version, versions:history.map((v) => v.version), snapshots:expectedTexts, content }))
  await page.getByRole('button', { name: '版本历史' }).click()
  await page.getByRole('button', { name: /^v1 ·/ }).click()
  const restore = page.getByRole('button', {name:'将 v1 恢复为新版'})
  // Lose the response after the server has committed, then retry with the same key.
  await page.route('**/history/1/restore', async route => {
    assert((await route.fetch()).ok())
    await route.abort()
  }, { times:1 })
  await restore.click()
  await page.getByText('无法连接服务器，请检查网络后重试。').waitFor()
  await restore.click()
  await page.getByRole('dialog').waitFor({ state:'hidden' })
  const restored = await json(await api.get('/api/pages/' + id))
  assert.equal(restored.doc.content[0].content[0].text, baseline)
  assert.equal(restored.version, saved.version + 1)
  console.log(JSON.stringify({ event:'历史恢复响应丢失后重试', message:'无法连接服务器，请检查网络后重试。', version: restored.version, content:baseline }))

  const legacyText = '旧版整篇草稿。'
  const legacy = await json(await api.post('/api/pages', {data:{title:'旧格式草稿升级'}}))
  const user = await json(await api.get('/api/me'))
  const snapshot = await json(await api.get('/api/pages/' + legacy.id))
  await page.goto('/p/' + legacy.id)
  await ready()
  await context.setOffline(true)
  await page.evaluate(async ({userId, snapshot, text}) => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('manual-workspace')
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
    try {
      const draft = {
        ...snapshot, doc:structuredClone(snapshot.doc), seq:7, at:Date.now(), session:crypto.randomUUID(),
      }
      draft.doc.content[0].content = [{type:'text', text}]
      const tx = db.transaction('items', 'readwrite')
      tx.objectStore('items').put(draft, userId + '/draft/' + snapshot.id + '/' + draft.session)
      await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onabort = () => reject(tx.error) })
    } finally { db.close() }
  }, {userId:user.id, snapshot, text:legacyText})
  await page.reload()
  id = legacy.id
  const legacyChoice = page.getByRole('dialog')
  await legacyChoice.getByText(legacyText).waitFor()
  await legacyChoice.getByRole('button', {name:'在原页继续编辑'}).click()
  await check('保留旧会话，选择升级前的整篇草稿续写', legacyText, 1)
  // Simulate quota exhaustion for the first journal entry. A later successful
  // write must retain both this visible edit and all subsequent changes.
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function(value, key) {
      if (String(key).includes('/draft/')) {
        IDBObjectStore.prototype.put = put
        throw new DOMException('测试配额不足', 'QuotaExceededError')
      }
      return put.call(this, value, key)
    }
  })
  await page.locator('.tiptap > p').click()
  await page.keyboard.press('End')
  await page.keyboard.insertText('配额故障。')
  await page.getByRole('button', {name:'下载草稿',exact:true}).waitFor()
  await page.getByText('本地保存失败', {exact:true}).waitFor()
  await append('再次写入。')
  await page.reload()
  await check('配额故障后成功写入并刷新', legacyText + '配额故障。再次写入。', 1)
} catch (error) {
  if (page && !page.isClosed()) console.error(await page.locator('body').innerText())
  throw error
} finally {
  await context?.close()
  await stop()
  await pool.end()
  await api.dispose()
}
