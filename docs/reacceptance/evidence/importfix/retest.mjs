import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { chromium, request } from 'playwright-core'
import { unzipSync, strFromU8 } from 'fflate'

const baseURL = process.env.E2E_ORIGIN
const api = await request.newContext({baseURL, extraHTTPHeaders:{origin:baseURL}})
const fixtures = new URL('../../../acceptance-2026-11-30/evidence/exchange/', import.meta.url)
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const text = node => node.text ?? (node.content ?? []).map(text).join('')
const username = process.env.E2E_USER, password = process.env.E2E_PASSWORD
const browser = await chromium.launch({executablePath:'/usr/bin/chromium',args:['--no-sandbox']})
try {
  assert.ok((await api.post('/api/login', {data:{username,password}})).ok())
  const tab = await browser.newPage({baseURL,storageState:await api.storageState(),locale:'zh-CN'})
  const response = await api.post('/api/pages',{data:{title:'导入复验入口'}})
  assert.equal(response.status(),201)
  await tab.goto('/p/'+(await response.json()).id)
  async function openMenu() {
    if (await tab.locator('.exchange').isVisible()) return
    await tab.getByRole('button',{name:'更多操作',exact:true}).click()
    await tab.getByRole('button',{name:'导入与导出',exact:true}).click()
  }
  async function importFile(name,buffer) {
    await openMenu()
    await tab.getByLabel('选择导入文件').setInputFiles({name,buffer,mimeType:name.endsWith('.zip')?'application/zip':'text/markdown'})
    const preview = await tab.locator('.exchange-preview').innerText()
    const pending = tab.waitForResponse(r=>new URL(r.url()).pathname==='/api/pages' && r.request().method()==='POST')
    await tab.getByRole('button',{name:'确认导入',exact:true}).click()
    const saved = await pending
    assert.equal(saved.status(),201,await saved.text())
    const {id} = await saved.json()
    await tab.waitForURL('**/p/'+id)
    await tab.reload()
    await tab.locator('.tiptap').waitFor()
    const opened = await (await api.get('/api/pages/'+id)).json()
    return {preview,id,doc:opened.doc,status:saved.status()}
  }
  const minimal = await readFile(new URL('mixed-inline.md',fixtures))
  const mixed = await importFile('mixed-inline.md',minimal)
  assert.match(mixed.preview,/行内代码已保留/)
  assert.equal(await tab.locator('.tiptap code').innerText(),'M3')
  assert.deepEqual(mixed.doc.content[1].content[0],{type:'text',text:'M3',marks:[{type:'code'}]})

  const zip = await readFile(new URL('manual.zip',fixtures))
  const files = unzipSync(zip)
  const original = JSON.parse(strFromU8(files['document.json']))
  const manual = await importFile('manual.zip',zip)
  await openMenu()
  const download = tab.waitForEvent('download')
  await tab.getByRole('button',{name:'下载 Markdown',exact:true}).click()
  const markdown = await readFile(await (await download).path())
  const md = await importFile('完整手册.md',markdown)
  const originalText = text(original.doc ?? original)
  const payload = text(md.doc)
  assert.equal(payload,originalText)
  assert.equal(md.doc.content.filter(n=>n.type==='heading').length,100)
  const images = md.doc.content.filter(n=>n.type==='image')
  const hashes = []
  for (const node of images) {
    const asset = await api.get('/api/assets/'+node.attrs.assetId)
    assert.equal(asset.status(),200)
    hashes.push(sha(await asset.body()))
  }
  const manifest = JSON.parse(strFromU8(files['manifest.json']))
  const expected = (original.doc ?? original).content.filter(n=>n.type==='image')
    .map(n=>manifest.assets.find(asset=>asset.id===n.attrs.assetId).sha256)
  assert.equal(hashes.length,30)
  assert.deepEqual(hashes,expected)
  console.log(JSON.stringify({
    instance:baseURL,browser:browser.version(),completed:new Date().toISOString(),
    mixed:{fixtureSha256:sha(minimal),bytes:minimal.length,page:mixed.id,status:mixed.status,preview:mixed.preview,reopenedCode:mixed.doc.content[1].content[0]},
    manual:{fixtureSha256:sha(zip),zipPage:manual.id,markdownPage:md.id,markdownStatus:md.status,markdownBytes:markdown.length,
      textSha256:sha(payload),han:payload.match(/\p{Script=Han}/gu).length,headings:100,imagesVerifiedInOrder:hashes.length}
  },null,2))
} finally {
  await browser.close()
  await api.dispose()
}
