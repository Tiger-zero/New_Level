import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { chromium, request } from 'playwright-core'
import { diagram } from '../../../../tests/e2e/manual.mjs'

const baseURL = process.env.E2E_ORIGIN
const http = await request.newContext({ baseURL, extraHTTPHeaders: { origin: baseURL } })
const login = await http.post('/api/login', { data: {
  username: process.env.E2E_USER, password: process.env.E2E_PASSWORD,
} })
assert.equal(login.status(), 200)
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
})
const ctx = await browser.newContext({ baseURL, storageState: await http.storageState(), viewport: { width: 1360, height: 900 } })
const page = await ctx.newPage()
page.setDefaultTimeout(8000)
const evidence = { origin: baseURL, browser: browser.version(), undo: [] }
const node = (type, content, attrs = {}) => ({ type, attrs: { id: randomUUID(), ...attrs }, content })
const para = text => node('paragraph', [{ type: 'text', text }])
const makeDoc = (...content) => ({ type: 'doc', content })
const button = name => page.getByRole('button', { name, exact: true })
async function newPage(title, doc) {
  const res = await http.post('/api/pages', { data: { title, doc } })
  assert.equal(res.status(), 201)
  const { id } = await res.json()
  await page.goto('/p/' + id)
  await page.locator('.editor-prose').waitFor()
  return id
}
async function confirmed(id) {
  await page.locator('.ws-status').filter({ hasText: '已保存到服务器' }).waitFor()
  return (await http.get('/api/pages/' + id)).json()
}
async function blockCommand(id, command) {
  await page.locator('.editor-prose > [data-id="' + id + '"]').hover({ position: { x: 5, y: 6 } })
  await button('块操作与拖动').click()
  await page.getByRole('menuitem', { name: command, exact: true }).click()
}
async function getInfo(preview) {
  return preview.evaluate(async el => {
    const img = el.querySelector('img')
    await img.decode()
    return {
      image: img.getAttribute('data-asset-id'), width: img.naturalWidth,
      columnsPerRow: [...el.querySelectorAll('table tr')].map(tr => tr.cells.length),
      cells: [...el.querySelectorAll('td')].map(cell => cell.textContent),
    }
  })
}

try {
  const main = para('连续操作')
  const id = await newPage('F13 快速块撤销', makeDoc(main))
  const blockIds = () => page.locator('.editor-prose > p').evaluateAll(els => els.map(el => el.dataset.id))
  for (let n = 0; n < 3; n++) {
    await blockCommand(main.attrs.id, '创建块副本')
    const copied = await blockIds()
    assert.equal(copied.length, 2)
    assert.notEqual(copied[0], copied[1])
    await blockCommand(copied[1], '删除此块')
    const deleted = await blockIds()
    await button('撤销').click()
    const undone = await blockIds()
    await button('重做').click()
    const redone = await blockIds()
    assert.deepEqual(deleted, [main.attrs.id])
    assert.deepEqual(undone, copied)
    assert.deepEqual(redone, deleted)
    evidence.undo.push({ copied, deleted, undone, redone })
  }
  const saved = await confirmed(id)
  assert.deepEqual(saved.doc.content.map(n => n.attrs.id), [main.attrs.id])
  evidence.undoSavedVersion = saved.version

  const imgs = []
  for (const i of [1, 2]) {
    const res = await http.post('/api/assets', {
      multipart: { file: { name: '图.png', mimeType: 'image/png', buffer: diagram(i) } },
    })
    assert.equal(res.status(), 201)
    imgs.push((await res.json()).id)
  }
  const table = rows => node('table', rows.map(row => node('tableRow', row.map(t => node('tableCell', [para(t)])))))
  const doc = index => makeDoc(para('相同图注'), {
    type: 'image', attrs: { id: randomUUID(), assetId: imgs[index], src: '/api/assets/' + imgs[index], alt: '图' },
  }, table(index ? [['甲', '乙']] : [['甲'], ['乙']]))
  const oldDoc = doc(0), newDoc = doc(1)
  const pid = await newPage('F19 同图注和文字的不同版本', oldDoc)
  const path = '/api/pages/' + pid
  const put = await http.put(path + '/content', { data: { baseVersion: 1, key: randomUUID(), doc: newDoc } })
  assert.equal(put.status(), 200)
  const text = page.locator('.editor-prose > p').first()
  await text.click()
  await page.keyboard.press('End')
  await page.keyboard.insertText('本机说明')
  await button('查看两个版本').click()
  const panels = page.locator('.ws-compare .ws-preview')
  const compare = [await getInfo(panels.nth(0)), await getInfo(panels.nth(1))]
  for (const [i, info] of compare.entries()) {
    assert.equal(info.image, imgs[i])
    assert.equal(info.width, 640)
    assert.deepEqual(info.columnsPerRow, i ? [2] : [1, 1])
    assert.deepEqual(info.cells, ['甲', '乙'])
  }
  evidence.compare = compare
  // Copy just the local edit into the newer server paragraph.
  const local = panels.nth(0).locator('p').first()
  await local.evaluate(el => {
    const r = document.createRange()
    r.setStart(el.firstChild, el.textContent.indexOf('本机说明'))
    r.setEndAfter(el.firstChild)
    getSelection().removeAllRanges()
    getSelection().addRange(r)
  })
  await page.keyboard.press('Control+c')
  await panels.nth(1).locator('p').first().click()
  await page.keyboard.press('End')
  await page.keyboard.press('Control+v')
  assert.equal(await panels.nth(1).locator('p').first().textContent(), '相同图注本机说明')
  await button('采用合并稿并保存').click()
  await page.waitForFunction(() => !document.querySelector('dialog'))
  const merged = await confirmed(pid)
  assert.equal(merged.version, 3)
  assert.equal(merged.doc.content[0].content[0].text, '相同图注本机说明')
  assert.equal(merged.doc.content[1].attrs.assetId, imgs[1])
  assert.equal(merged.doc.content[2].content[0].content.length, 2)
  evidence.merged = { page: pid, version: merged.version, text: merged.doc.content[0].content[0].text, image: imgs[1] }
  await page.reload()
  await button('版本历史').click()
  evidence.history = []
  for (const v of [1, 2, 3]) {
    await page.getByRole('button', { name: new RegExp('^v' + v + ' ') }).click()
    await button('将 v' + v + ' 恢复为新版').waitFor()
    const info = await getInfo(page.locator('.ws-preview'))
    assert.deepEqual(info, compare[v === 1 ? 0 : 1])
    const snapshot = await (await http.get(path + '/history/' + v)).json()
    if (v !== 3) assert.equal(snapshot.doc.content[0].content[0].text, '相同图注')
    evidence.history.push({ version: v, ...info, text: snapshot.doc.content[0].content[0].text })
  }
  await writeFile(new URL('result.json', import.meta.url), JSON.stringify(evidence, null, 2) + '\n')
  console.log('F13/F19 PASS')
} finally {
  await browser.close()
  await http.dispose()
}
