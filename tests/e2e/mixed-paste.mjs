// Run against a disposable instance with a real system clipboard and PostgreSQL.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdir, writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {chromium, request} from 'playwright-core'
import {diagram} from './manual.mjs'

const baseURL = process.env.E2E_ORIGIN
const output = process.env.E2E_OUTPUT || '/tmp/paste-evidence'
await mkdir(output, {recursive:true})
const api = await request.newContext({baseURL, extraHTTPHeaders:{origin:baseURL}})
async function json(response) {
  assert(response.ok(), String(response.status()) + ' ' + (await response.text()).slice(0,120))
  return response.json()
}
await json(await api.post('/api/login', {data:{username:process.env.E2E_USER, password:process.env.E2E_PASSWORD}}))
const buffer = diagram(67)
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const asset = await json(await api.post('/api/assets', {multipart:{file:{name:'来源.png', mimeType:'image/png', buffer}}}))
const src = '/api/assets/' + asset.id
const browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH || '/usr/bin/chromium', args:['--no-sandbox','--disable-dev-shm-usage']})
const context = await browser.newContext({baseURL, storageState:await api.storageState(), permissions:['clipboard-write','clipboard-read']})
const page = await context.newPage()
const editor = page.locator('.tiptap[contenteditable=true]')
const result = {origin:baseURL, chromium:browser.version(), sourceSha256:sha(buffer), tests:[]}
const pause = ms => new Promise(resolve => setTimeout(resolve,ms))
let id
async function open(name, marker = '') {
  const created = await json(await api.post('/api/pages',{data:{title:name}}))
  id = created.id
  await page.goto('/p/' + id)
  await editor.locator('p').first().click()
  if (marker) await page.keyboard.insertText(marker)
}
async function paste(types,png = buffer) {
  await page.evaluate(async ({types,png}) => {
    const formats = {}
    for (const [type,value] of Object.entries(types)) {
      formats[type] = new Blob([type === 'image/png' ? Uint8Array.from(atob(png),c=>c.charCodeAt(0)) : value], {type})
    }
    await navigator.clipboard.write([new ClipboardItem(formats)])
    window.pasteFileDigest = null
    document.addEventListener('paste', async event => {
      const file = event.clipboardData.files[0]
      if (file) window.pasteFileDigest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',await file.arrayBuffer())),b=>b.toString(16).padStart(2,'0')).join('')
    }, {once:true})
  }, {types,png:png.toString('base64')})
  await page.keyboard.press('Control+v')
}
function simplified(node) {
  if (node.type==='image') return ['image',node.attrs.src,node.attrs.alt]
  return [node.type,node.attrs.level ?? null,(node.content||[]).map(c=>c.text).join(''),(node.content||[]).flatMap(c=>(c.marks||[]).map(m=>m.type))]
}
async function saved(name, expected) {
  const deadline = Date.now()+15000
  let actual
  do {
    actual = await json(await api.get('/api/pages/'+id))
    if (expected(actual.doc.content)) break
    await pause(150)
  } while (Date.now()<deadline)
  assert(expected(actual.doc.content), name + ' ' + JSON.stringify(actual.doc.content.map(simplified)))
  const blocks = actual.doc.content.map(simplified)
  const ids = actual.doc.content.map(n=>n.attrs.id)
  assert.equal(new Set(ids).size,ids.length)
  const images = []
  for (const n of actual.doc.content.filter(n=>n.type==='image')) {
    const response = await api.get(n.attrs.src)
    assert(response.ok())
    images.push({src:n.attrs.src, sha256:sha(await response.body())})
  }
  await page.reload()
  await editor.waitFor()
  const dom = await editor.evaluate(async el=>{
    await Promise.all(Array.from(el.querySelectorAll('img'),img=>img.decode()))
    return Array.from(el.children,n=>({id:n.dataset.id,type:n.tagName,text:n.textContent,src:n.getAttribute('src')}))
  })
  assert.deepEqual(dom.map(n=>n.id),ids)
  assert.deepEqual(dom.filter(n=>n.src).map(n=>n.src),images.map(n=>n.src))
  result.tests.push({name,pageId:id,version:actual.version,blocks,images,dom})
  return {images,blocks,ids}
}
try {
  await open('F12 HTML 和文字','混合结构起点')
  await paste({'text/plain':'混合普通降级','text/html':'<h3>富文本标题核验</h3><p><strong>混合粗体内容</strong></p><img src="'+src+'" alt="混合内图核验">'})
  const rich = await saved('已托管图片、标题与粗体',nodes=>{
    const b=nodes.map(simplified)
    return b.length===4 && b[0][2]==='混合结构起点' && b[1][0]==='heading' && b[1][1]===3 && b[1][2]==='富文本标题核验' &&
      b[2][2]==='混合粗体内容' && b[2][3].includes('bold') && b[3][1]===src && b[3][2]==='混合内图核验'
  })
  assert.equal(rich.images[0].sha256,sha(buffer))

  await open('F12 三种格式','多类型起点')
  await paste({'text/plain':'多类型配图说明','text/html':'<p>多类型配图说明</p><img src="'+src+'" alt="多类型原图">','image/png':true})
  const mixed = await saved('三种系统剪贴板格式',nodes=>nodes.length===3 && nodes[1].content?.[0].text==='多类型配图说明' && nodes[2].attrs.src===src)
  assert.equal(mixed.images[0].sha256,sha(buffer))

  await editor.click()
  await page.keyboard.press('Control+a')
  await page.keyboard.press('Control+c')
  await open('F11 站内复制')
  await page.keyboard.press('Control+v')
  const copy = await saved('站内原生复制',nodes=>nodes.length===3 && nodes[1].content?.[0].text==='多类型配图说明' && nodes[2].attrs.src===src)
  assert.deepEqual(copy.blocks,mixed.blocks)
  assert(!copy.ids.some(id=>mixed.ids.includes(id)))

  await open('F12 不同的图片表示')
  await paste({'text/plain':'多类型配图说明','text/html':'<p>多类型配图说明</p><img src="'+src+'" alt="多类型原图">','image/png':true},diagram(1))
  await page.waitForFunction(()=>!!window.pasteFileDigest)
  const otherHash = await page.evaluate(()=>window.pasteFileDigest)
  const different = await saved('同项中两张不同的图片均保留',nodes=>nodes.length===3 && nodes[1].attrs.src===src && nodes[2].type==='image' && nodes[2].attrs.src!==src)
  assert.deepEqual(different.images.map(image=>image.sha256),[sha(buffer),otherHash])

  await open('F12 独立的纯文字说明')
  await paste({'text/plain':'只有纯文字格式包含的说明','text/html':'<img src="'+src+'" alt="原图">'})
  await saved('只有纯文字格式包含的说明',nodes=>nodes.length===2 && nodes[0].attrs.src===src && nodes[1].content?.[0].text==='只有纯文字格式包含的说明')

  await open('F12 无文件的外链图片')
  const external = 'https://example.invalid/diagram.png'
  await paste({'text/plain':'原图说明','text/html':'<p>原图说明</p><img src="'+external+'" alt="尺寸图">'})
  await page.getByText(/外部图片缺少可粘贴的文件/).waitFor()
  await saved('外部图片没有文件时保留原图链接和说明',nodes=>nodes.length===2 && nodes[0].content?.[0].text==='原图说明' &&
    nodes[1].content?.[0].text.includes('尺寸图') && nodes[1].content[0].marks?.some(m=>m.attrs.href===external))

  await open('F10 F12 中断后续传')
  await page.route('**/api/assets',route=>route.abort())
  await paste({'text/plain':'图前 图后','text/html':'<p>图前</p><img src="cid:clipboard" alt="图注"><p>图后</p>','image/png':true})
  const retry = page.getByRole('button',{name:'重试',exact:true})
  await retry.waitFor()
  await page.waitForFunction(()=>!!window.pasteFileDigest)
  const fileDigest = await page.evaluate(()=>window.pasteFileDigest)
  await saved('上传失败后图前图后及待传位置',nodes=>nodes.length===3 && nodes[0].content?.[0].text==='图前' && nodes[1].content?.[0].text==='待上传：图注' && nodes[2].content?.[0].text==='图后')
  await page.unroute('**/api/assets')
  await retry.click()
  const retried = await saved('刷新后在原位重试上传',nodes=>nodes.length===3 && nodes[0].content?.[0].text==='图前' && nodes[1].type==='image' && nodes[1].attrs.alt==='图注' && nodes[2].content?.[0].text==='图后')
  assert.equal(retried.images[0].sha256,fileDigest)

  await open('纯文本')
  await paste({'text/plain':'第一行剪贴板\n第二行剪贴板'})
  await saved('仅纯文本',nodes=>nodes.length===2 && nodes[0].content?.[0].text==='第一行剪贴板' && nodes[1].content?.[0].text==='第二行剪贴板')
  await open('单张 PNG')
  await paste({'image/png':true})
  await page.waitForFunction(()=>!!window.pasteFileDigest)
  const pngDigest = await page.evaluate(()=>window.pasteFileDigest)
  const png = await saved('仅 PNG',nodes=>nodes.length===1 && nodes[0].type==='image')
  assert.equal(png.images[0].sha256,pngDigest)
  await writeFile(join(output,'clipboard.json'),JSON.stringify(result,null,2)+'\n')
  console.log('PASS',result.tests.map(t=>t.name))
} finally {
  await browser.close()
  await api.dispose()
}
