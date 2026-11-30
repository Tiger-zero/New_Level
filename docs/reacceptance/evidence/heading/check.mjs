// Use a disposable instance. This probe creates a fresh long manual and uploads its 30 illustrations.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {writeFile} from 'node:fs/promises'
import {fileURLToPath} from 'node:url'
import {chromium, request} from 'playwright-core'
import {createManual} from '../../../../tests/e2e/manual.mjs'

const baseURL = process.env.E2E_ORIGIN
const api = await request.newContext({baseURL, extraHTTPHeaders:{origin:baseURL}})
async function json(response) {
  assert(response.ok(), String(response.status()) + ' ' + await response.text())
  return response.json()
}
await json(await api.post('/api/login', {data:{username:process.env.E2E_USER,password:process.env.E2E_PASSWORD}}))
const manual = await createManual(randomUUID(), async (buffer,name) =>
  json(await api.post('/api/assets', {multipart:{file:{buffer,name,mimeType:'image/png'}}})))
const {id} = await json(await api.post('/api/pages', {data:{title:'标题、大纲与触屏复验',doc:manual.doc}}))
const browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH || '/usr/bin/chromium',args:['--no-sandbox','--disable-dev-shm-usage']})
const storageState = await api.storageState()
const options = {baseURL, storageState, locale:'zh-CN',viewport:{width:1440,height:900}}
const page = await browser.newPage(options)
page.setDefaultTimeout(8000)
const result = {startedAt:new Date().toISOString(),baseURL,id,browser:browser.version(),input:[]}
const output = name => fileURLToPath(new URL(name,import.meta.url))
const url = '/p/' + id
try {
  await page.goto(url)
  const editor = page.locator('.tiptap[contenteditable=true]')
  const anchor = editor.locator(':scope > p').first()
  await anchor.waitFor()
  for (let n=0; n<20; n++) {
    await anchor.hover({position:{x:4,y:5}})
    await page.getByRole('button',{name:'在块后插入'}).click()
    await page.getByRole('textbox',{name:'搜索内容块'}).fill('二级标题')
    await page.getByRole('option').click()
    const text = '快写标题' + n
    await page.keyboard.insertText(text)
    const heading = anchor.locator('xpath=following-sibling::*[1]')
    const actual = await heading.evaluate(el=>({tag:el.tagName,id:el.dataset.id,text:el.textContent,
      focused:document.activeElement.closest('.tiptap')!==null,caretInside:el.contains(getSelection().anchorNode)}))
    result.input.push(actual)
    assert.equal(actual.tag,'H2')
    assert.equal(actual.text,text)
    assert(actual.focused && actual.caretInside)
  }
  const saved = page.getByText('已保存到服务器',{exact:true})
  await saved.waitFor()
  const server = await json(await api.get('/api/pages/' + id))
  assert.equal(new Set(result.input.map(h=>h.id)).size,20)
  for (const h of result.input) {
    const node = server.doc.content.find(node => node.attrs.id===h.id)
    assert.equal(node?.content?.[0]?.text,h.text)
    assert.equal(node.attrs.level,2)
  }
  await page.reload()
  for (const h of result.input) {
    const heading = page.locator('h2[data-id="'+h.id+'"]')
    await heading.waitFor()
    assert.equal(await heading.textContent(),h.text)
  }
  result.persistedHeadings = result.input.length
  result.version = server.version

  const key = manual.headings[45].id
  const row = page.locator('[data-outline-id="'+key+'"]')
  await row.locator('.editor-outline-link').click({position:{x:11,y:9}})
  await page.keyboard.press('End')
  const snap = () => page.evaluate(k=>{
    const sel=getSelection(), target=document.querySelector('.tiptap [data-id="'+k+'"]')
    const toggle=document.querySelector('.editor-outline-toggle')
    return {focused:document.activeElement.closest('.tiptap')!==null,block:sel.anchorNode?.parentElement?.closest('[data-id]')?.dataset.id,
      offset:sel.anchorOffset,scrollTop:document.querySelector('.ws-document').scrollTop,blockY:target.getBoundingClientRect().y,
      text:target.textContent,toggleY:toggle.getBoundingClientRect().y}
  },key)
  const outline = result.outline = {before:await snap()}
  assert(outline.before.scrollTop > 12000)
  await page.getByRole('button',{name:'收起大纲',exact:true}).click()
  outline.closed = await snap()
  assert(outline.closed.toggleY>=0 && outline.closed.toggleY<900)
  await page.getByRole('button',{name:'显示大纲',exact:true}).click()
  outline.opened = await snap()
  for (const state of [outline.closed,outline.opened]) {
    assert(state.focused)
    assert.equal(state.block,key)
    assert.equal(state.offset,outline.before.offset)
    assert(Math.abs(state.blockY-outline.before.blockY)<5)
  }
  await page.keyboard.type('outline-ok')
  outline.afterTyping = await snap()
  assert.equal(outline.afterTyping.text,outline.before.text+'outline-ok')

  const mobile = await browser.newPage({...options,viewport:{width:390,height:844},isMobile:true,hasTouch:true})
  await mobile.goto(url)
  await mobile.locator('.tiptap').waitFor()
  await mobile.getByRole('button',{name:'显示大纲',exact:true}).tap()
  const parent = mobile.locator('[data-outline-id="'+manual.headings[10].id+'"]')
  const child = mobile.locator('.tiptap [data-id="'+manual.headings[11].id+'"]')
  const fold = parent.getByRole('button',{name:'折叠章节'})
  await fold.scrollIntoViewIfNeeded()
  const visibility = await fold.evaluate(el=>{
    const r=el.getBoundingClientRect(), action=el.parentElement
    return {opacity:getComputedStyle(action).opacity,pointer:getComputedStyle(action).pointerEvents,
      hasTouch:matchMedia('(pointer:coarse)').matches,hit:el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)),
      width:r.width,height:r.height}
  })
  result.mobile = {visibility}
  assert(visibility.hit && visibility.hasTouch && visibility.opacity==='1' && visibility.pointer!=='none')
  await mobile.screenshot({path:output('mobile-first-open.png')})
  await fold.tap()
  await child.waitFor({state:'hidden'})
  result.mobile.folded = true
  await mobile.getByRole('button',{name:'显示大纲',exact:true}).tap()
  await parent.getByRole('button',{name:'展开章节'}).tap()
  await child.waitFor({state:'visible'})
  result.mobile.expanded = true
  console.log('通过 F36 × 20、U07、U15')
} finally {
  await writeFile(output('result.json'),JSON.stringify(result,null,2)+'\n')
  await browser.close()
  await api.dispose()
}
