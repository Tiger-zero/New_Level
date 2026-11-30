import assert from 'node:assert/strict'
import {chromium, request} from 'playwright-core'

const baseURL = process.env.E2E_ORIGIN
const api = await request.newContext({baseURL})
assert.ok((await api.post('/api/login', {data:{username:process.env.E2E_USER,password:process.env.E2E_PASSWORD}})).ok())
const manual = (await (await api.get('/api/pages')).json()).find(p => p.title === '风管机组装手册')
const {doc} = await (await api.get('/api/pages/' + manual.id + '/history/1')).json()
function remap(n) {
  if (n.attrs?.id) n.attrs.id = crypto.randomUUID()
  n.content?.forEach(remap)
}
remap(doc)
const response = await api.post('/api/pages', {data:{title:'增量草稿复验', doc}})
assert.equal(response.status(), 201)
const {id} = await response.json()
const initial = (await (await api.get('/api/pages/' + id)).json()).doc.content
const at = initial.findIndex(n => n.type === 'paragraph')
const browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH || '/usr/bin/chromium',args:['--no-sandbox']})
try {
  const ctx = await browser.newContext({baseURL, storageState:await api.storageState()})
  await ctx.addInitScript(() => {
    window.draftWrites = []
    const put = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function(value, key) {
      const base = Array.isArray(key) ? key[0] : key
      if (typeof base === 'string' && base.includes('/draft/')) {
        const delta = value.patch
        if (delta && window.failOneWrite) {
          window.failOneWrite = false
          throw new DOMException('复验本机写入失败', 'QuotaExceededError')
        }
        window.draftWrites.push({
          kind:delta ? 'patch' : 'checkpoint', seq:value.seq,
          blocks:delta ? delta.blocks.length : value.doc.content.length,
          jsonUnits:JSON.stringify(value).length,
        })
      }
      return put.call(this, value, key)
    }
  })
  const page = await ctx.newPage()
  await page.goto('/p/' + id)
  const para = page.locator('.tiptap > p').first()
  await para.click()
  await page.keyboard.press('End')
  await ctx.setOffline(true)
  for (const ch of ['甲','乙','丙']) await page.keyboard.insertText(ch)
  await page.getByText('草稿已存本机', {exact:true}).waitFor()
  const writes = await page.evaluate(() => window.draftWrites)
  assert.deepEqual(writes.map(x => [x.kind, x.seq, x.blocks]), [
    ['checkpoint', 0, doc.content.length], ['patch', 1, 1], ['patch', 2, 1], ['patch', 3, 1],
  ])
  // Force a failed patch, then edit a distinct block. Both changes must be recovered.
  await page.evaluate(() => window.failOneWrite = true)
  await page.keyboard.insertText('丁')
  await page.getByText(/本机存储失败/).first().waitFor()
  await page.keyboard.press('Enter')
  await page.keyboard.insertText('新段')
  await page.getByText('草稿已存本机', {exact:true}).waitFor()
  await page.reload()
  await para.waitFor()
  const left = await para.textContent()
  const right = await page.locator('.tiptap > p').nth(1).textContent()
  assert.ok(left.endsWith('甲乙丙丁'))
  assert.ok(right.startsWith('新段'))
  assert.equal(left.slice(0, -4) + right.slice(2), initial[at].content[0].text)
  await ctx.setOffline(false)
  await page.getByText('已保存到服务器', {exact:true}).waitFor()
  const saved = await (await api.get('/api/pages/' + id)).json()
  assert.equal(saved.doc.content[at].content[0].text, left)
  assert.equal(saved.doc.content[at+1].content[0].text, right)
  assert.deepEqual(saved.doc.content.slice(0, at), initial.slice(0, at))
  assert.deepEqual(saved.doc.content.slice(at+2), initial.slice(at+1))
  console.log(JSON.stringify({id, origin:baseURL, blocks:doc.content.length, writes, offlineReload:true,
    recoveredAfterWriteFailure:true, finalVersion:saved.version, preservedOtherBlocks:doc.content.length-1}, null, 2))
} finally {
  await browser.close()
  await api.dispose()
}
