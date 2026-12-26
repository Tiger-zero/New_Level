// Run with a built frontend. Only the HTTP boundary is mocked. Exercise
// Chromium's IME, ProseMirror, IndexedDB replay and the real save writer.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

const root = new URL('../../dist/', import.meta.url)
const block = (type, content, attrs) => ({ type, attrs: { id: randomUUID(), ...attrs }, content })
const paragraph = text => block('paragraph', text ? [{ type: 'text', text }] : [])
const rows = Array.from({ length: 200 }, (_, i) =>
  block('tableRow', [block('tableCell', [paragraph('单元格 ' + i)])]))
const table = block('table', rows)
const headings = Array.from({ length: 64 }, (_, i) =>
  block('heading', [{ type: 'text', text: '章节' + i }], { level: 2 }))
const doc = { type: 'doc', content: [paragraph(''), table, paragraph('尾段'), ...headings] }
const row = 123
const cell = value => value.content[1].content[row].content[0].content[0]
const meta = { id: randomUUID(), title: '输入回归', version: 1, parentId: null, position: 1, deletedAt: null }
const initial = { ...meta, instanceId: randomUUID(), doc }
const saves = []
let offline = false
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
})
try {
  const page = await browser.newPage({ baseURL: 'http://127.0.0.1', serviceWorkers: 'block', locale: 'zh-CN' })
  const errors = []
  page.on('pageerror', e => errors.push(e))
  page.setDefaultTimeout(12000)
  await page.addInitScript(() => {
    window.edits = []
    const put = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function(value, ...args) {
      if (value.patch) window.edits.push(value.patch)
      return put.call(this, value, ...args)
    }
  })
  await page.route('**/*', async route => {
    const req = route.request()
    const path = new URL(req.url()).pathname
    if (offline && path.startsWith('/api/')) return route.abort('internetdisconnected')
    if (path === '/api/me') return route.fulfill({ json: { id: 'editor', username: '测试' } })
    if (path === '/api/pages') return route.fulfill({ json: [meta] })
    if (path === '/api/backups/status') return route.fulfill({ json: { last: null } })
    if (path === '/api/pages/' + meta.id) return route.fulfill({ json: initial })
    if (path === '/api/pages/' + meta.id + '/content' && req.method() === 'PUT') {
      saves.push(req.postDataJSON())
      // Version 3 commits, but the browser never receives its first receipt.
      if (saves.length === 2) return route.abort('failed')
      if (saves.length === 3) return route.fulfill({ json: {version: 3, headVersion: 3} })
      return route.fulfill({ json: { version: saves.length + 1 } })
    }
    const file = new URL(path === '/' || path === '/p/' + meta.id ? 'index.html' : '.' + path, root)
    if (!file.href.startsWith(root.href)) return route.abort()
    await route.fulfill({ path: fileURLToPath(file) }).catch(() => route.abort())
  })
  const status = text => page.waitForFunction(label => document.querySelector('.ws-status')?.textContent === label, text)
  const target = page.locator('.tiptap [data-id="' + cell(doc).attrs.id + '"]')
  const ime = await page.context().newCDPSession(page)
  await page.goto('/')
  await target.waitFor()
  assert.equal((await page.locator('.ws-brand').innerText()).trim(), 'Thinkflow')
  offline = true
  await page.context().setOffline(true)
  await page.locator('.tiptap > p').first().click()
  await ime.send('Input.imeSetComposition', { text: '/h', selectionStart: 2, selectionEnd: 2 })
  assert.equal(await page.locator('.editor-palette').count(), 0)
  await ime.send('Input.insertText', { text: '中文' })
  await status('草稿已存本机')
  assert.equal(await page.locator('.tiptap > p').first().textContent(), '中文')
  await target.click()
  await page.keyboard.press('End')
  await ime.send('Input.imeSetComposition', { text: 'bian', selectionStart: 4, selectionEnd: 4 })
  await ime.send('Input.insertText', { text: '编辑' })
  await page.keyboard.type('123')
  await status('草稿已存本机')
  const storage = await page.evaluate(async () => ({
    databases: (await indexedDB.databases()).map(db => db.name).sort(),
    sessions: Object.keys(sessionStorage),
    locks: (await navigator.locks.query()).held.map(lock => lock.name),
  }))
  assert.deepEqual(storage.databases, ['thinkflow-pending-files', 'thinkflow-workspace'])
  assert.ok(storage.sessions.includes('thinkflow-tab'))
  const draftPrefix = 'thinkflow/editor/draft/' + meta.id + '/'
  assert.ok(storage.sessions.includes(draftPrefix))
  assert.ok(storage.locks.some(name => name.startsWith('thinkflow-workspace/' + draftPrefix)))
  console.log('PASS 草稿、待上传文件、编辑会话和锁均使用 Thinkflow 独立存储名称')
  const edits = await page.evaluate(() => window.edits)
  assert.ok(edits.length >= 4)
  const patch = edits.at(-1)
  assert.deepEqual(patch.path, [1, row, 0])
  assert.equal(patch.blocks[0].type, 'paragraph')
  assert.ok(Buffer.byteLength(JSON.stringify(patch)) < 512)
  const expected = '单元格 ' + row + '编辑123'
  assert.equal(await target.textContent(), expected)
  assert.equal(saves.length, 0)
  console.log('PASS 中文输入法预编辑不触发斜杠菜单，200 行表格输入仅记录单元格中的段落')
  await page.reload()
  await target.waitFor()
  assert.equal(await target.textContent(), expected)
  assert.equal(await page.locator('.tiptap > p').first().textContent(), '中文')
  await status('草稿已存本机')
  offline = false
  await page.context().setOffline(false)
  await status('已保存到服务器')
  assert.equal(saves.length, 1)
  assert.equal(saves[0].baseInstanceId, initial.instanceId)
  assert.equal(saves[0].baseVersion, 1)
  assert.equal(cell(saves[0].doc).content[0].text, expected)
  assert.equal(saves[0].doc.content[1].content.length, rows.length)
  console.log('PASS 真实 IndexedDB 离线重载后重放嵌套编辑，恢复连接后只提交一次完整正文')
  for (const i of [40, 3]) {
    const id = headings[i].attrs.id
    await page.locator('.tiptap [data-id="' + id + '"]').evaluate(
      el => el.scrollIntoView({ block: 'start', behavior: 'instant' }),
    )
    await page.waitForFunction(id => document.querySelector('.editor-outline-row.active')?.dataset.outlineId === id, id)
  }
  console.log('PASS 正文上下滚动时大纲高亮跟随当前章节')
  // Repeated events in one frame must not each trigger a separate layout.
  const reads = await page.locator('.tiptap [data-id="' + headings[3].attrs.id + '"]').evaluate(async el => {
    const measure = el.getBoundingClientRect
    let count = 0
    el.getBoundingClientRect = function() { count++; return measure.call(this) }
    try {
      for (let i = 0; i < 40; i++) el.dispatchEvent(new MouseEvent('mousemove', {bubbles: true}))
      await new Promise(resolve => requestAnimationFrame(resolve))
      return count
    } finally { delete el.getBoundingClientRect }
  })
  assert.ok(reads <= 1, '重复读取手柄位置 ' + reads)
  await page.locator('.editor-gutter button[title*="拖动整章"]').waitFor()
  console.log('PASS 40 次同帧悬停合并定位章节手柄')
  await page.locator('.tiptap > p').first().click()
  await page.keyboard.press('End')
  await page.keyboard.insertText('续写')
  await page.getByRole('button', {name: '重试保存'}).waitFor()
  assert.equal(saves.length, 2)
  assert.equal(saves[1].baseVersion, 2)
  assert.equal(saves[1].doc, undefined)
  assert.equal(saves[1].patch.paragraphs.length, 1)
  const [{index, block: edited}] = saves[1].patch.paragraphs
  assert.equal(index, 0)
  assert.equal(edited.attrs.id, doc.content[0].attrs.id)
  assert.equal(edited.content[0].text, '中文续写')
  console.log('PASS 恢复后续写只提交变更段落，不重复上传整张表格')
  // Reload against the committed head. IndexedDB must replay the original
  // patch and key even though the newly fetched baseline is already v3.
  meta.version = initial.version = 3
  initial.doc = structuredClone(saves[0].doc)
  initial.doc.content[index] = edited
  await page.reload()
  await target.waitFor()
  await status('已保存到服务器')
  assert.equal(saves.length, 3)
  assert.ok(saves[1].key)
  assert.deepEqual(saves[2], saves[1])
  assert.equal(await page.locator('.tiptap > p').first().textContent(), '中文续写')
  assert.equal(await target.textContent(), expected)
  assert.deepEqual(errors, [])
  console.log('PASS 段落保存回执丢失，刷新后以相同请求键和补丁重试，保留正文与表格')

  // Give each key its own paint. A single-frame batch would also pass with
  // the old gutter that measured a long document on every keystroke.
  const tail = page.locator('.tiptap > p').last()
  const aligned = () => page.waitForFunction(() => {
    const handle = document.querySelector('.editor-gutter')
    const p = document.querySelectorAll('.tiptap > p')[1]
    return handle && Math.abs(handle.getBoundingClientRect().top - p.getBoundingClientRect().top) <= 9
  })
  const painted = () => page.evaluate(() => new Promise(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(resolve))))
  await tail.click()
  await page.mouse.move(0,0)
  await page.keyboard.press('Home')
  await page.keyboard.press('End')
  await aligned()
  await painted()
  await page.locator('.editor-paper').evaluate(el => {
    const measure = el.getBoundingClientRect
    window.gutterReads = 0
    el.getBoundingClientRect = function() { window.gutterReads++; return measure.call(this) }
  })
  for (const char of '连续输入') {
    await page.keyboard.insertText(char)
    await painted()
  }
  const measurements = await page.locator('.editor-paper').evaluate(el => {
    delete el.getBoundingClientRect
    return window.gutterReads
  })
  assert.ok(measurements <= 1, '同段落输入重复读取手柄位置 ' + measurements)
  await page.addStyleTag({content:'.tiptap > p:first-child { min-height: 140px }'})
  await aligned()
  await page.locator('.tiptap > h2').first().dispatchEvent('mousemove')
  await page.locator('.editor-gutter button[title*="拖动整章"]').waitFor()
  await page.keyboard.insertText('。')
  await aligned()
  assert.equal(await tail.textContent(), '尾段连续输入。')
  assert.deepEqual(errors, [])
  console.log('PASS 同段输入复用手柄位置，前文高度变化及悬停后继续输入会重新定位')

  // The native caret still needs ProseMirror's own scroll handling at
  // viewport boundaries, even if no other block has been edited.
  const scrolling = await tail.evaluate(p => {
    const view = p.closest('.tiptap').editor.view
    const frame = p.closest('.ws-document')
    const top = () => p.getBoundingClientRect().top - frame.getBoundingClientRect().top
    const check = () => view.props.handleScrollToSelection(view)
    frame.scrollTop += top() - 160
    const inside = check()
    frame.scrollTop += top() - 10
    const atEdge = check()
    view.dispatch(view.state.tr.scrollIntoView())
    return {inside, atEdge, restored:top()}
  })
  assert.equal(scrolling.inside, true)
  assert.equal(scrolling.atEdge, false)
  assert.ok(scrolling.restored >= 76, '光标仍被粘性工具栏挡住')
  assert.deepEqual(errors, [])
  console.log('PASS 可见段落跳过逐层滚动检查，靠近工具栏时保留原生选区滚动')
} finally {
  await browser.close()
}
