// Use one disposable page and the same session on desktop and a touch device.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chromium } from 'playwright-core'

const { E2E_ORIGIN: baseURL, E2E_USER: username, E2E_PASSWORD: password } = process.env
assert(baseURL && username && password, '需要 E2E_ORIGIN、E2E_USER 和 E2E_PASSWORD')
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
})
const long = '日出前半小时，如何平衡天空与海面的曝光，保留云层和水面的细节'
const heading = (level, text) => ({type: 'heading', attrs: {level}, content: [{type: 'text', text}]})
const body = () => Array.from({length: 22}, (_, i) => ({type: 'paragraph', content: [{type: 'text', text: '笔记 ' + i}]}))
const doc = {type: 'doc', content: [
  heading(1,'准备'), ...body(), heading(3,'摄影'), heading(4,long), ...body(),
  heading(1,'归档'), heading(2,'选片'), ...body(),
]}
const button = (scope, name) => scope.getByRole('button', {name, exact:true})
const errors = [], writes = []
function observe(page) {
  page.setDefaultTimeout(8000)
  page.on('pageerror', e => errors.push(e.message))
  page.on('request', r => {
    if (r.method() === 'PUT' && r.url().endsWith('/content')) writes.push(r.url())
  })
}
try {
  const page = await browser.newPage({baseURL, viewport:{width:1440,height:900}, serviceWorkers:'block'})
  observe(page)
  const api = async (path, data) => {
    const response = await page.request.fetch('/api/'+path, {method:data ? 'POST':'GET', data})
    assert(response.ok(), path+' HTTP '+response.status())
    return response.json()
  }
  await api('login', {username,password})
  const {id} = await api('pages', {title:'目录回归 '+randomUUID(), doc})
  const initial = await api('pages/'+id)
  await page.goto('/p/'+id)
  const outline = page.getByLabel('页内大纲', {exact:true})
  const rows = outline.locator('.editor-outline-row')
  const row = label => rows.filter({hasText:label})
  const current = () => outline.locator('.editor-outline-row.active .editor-outline-link').textContent()
  const branch = title => row(title).locator('.editor-outline-branch')
  const entry = label => row(label).locator('.editor-outline-link')
  const editor = page.locator('.ws-document .tiptap')
  const tip = page.getByRole('tooltip')
  const state = () => editor.evaluate(el => ({
    scroll:el.closest('.ws-document').scrollTop, selected:document.getSelection().toString(),
    focused:document.activeElement === el, body:el.innerText,
    numbers:[...el.querySelectorAll('[data-chapter-number]')].map(n=>n.dataset.chapterNumber),
    status:document.querySelector('.ws-status').textContent,
  }))
  await editor.waitFor()
  await button(outline,'大纲设置').click()
  await outline.getByLabel('标题自动编号').check()
  await entry(long).click()
  await page.keyboard.press('Shift+Home')
  const before = await state()
  assert(before.scroll > 0 && before.selected && before.focused)
  assert.deepEqual(before.numbers,['1','1.1','1.1.1','2','2.1'])
  assert.equal(await current(),long)
  await branch('摄影').click()
  assert.equal(await current(),'摄影')
  assert.equal(await rows.count(),4)
  assert.deepEqual(await state(),before)
  await button(outline,'全部折叠').click()
  assert.deepEqual(await rows.allTextContents(),['准备','归档'])
  assert.equal(await current(),'准备')
  await branch('准备').click()
  assert.deepEqual(await rows.allTextContents(),['准备','摄影','归档'])
  assert.equal(await current(),'摄影')
  await button(outline,'全部展开').click()
  assert.equal(await rows.count(),5)
  assert.equal(await current(),long)
  assert.deepEqual(await state(),before)
  console.log('PASS 仅折叠目录，当前章节映射至最近可见父级，正文、滚动、编号、选区和保存状态不变')

  await entry('归档').hover()
  assert(!await tip.count())
  await entry(long).hover()
  await tip.waitFor()
  assert.equal(await tip.textContent(),long)
  const bounds = await tip.boundingBox(), link = await entry(long).boundingBox()
  assert(bounds.x + bounds.width <= link.x)
  await page.keyboard.press('Escape')
  await tip.waitFor({state:'hidden'})
  await page.mouse.move(10,10)
  await entry('准备').focus()
  await page.keyboard.press('ArrowLeft')
  assert.equal(await rows.count(),3)
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  await tip.waitFor()
  assert.equal(await tip.textContent(),long)
  assert(await entry(long).evaluate(el => el === document.activeElement))
  await page.keyboard.press('Escape')
  await tip.waitFor({state:'hidden'})
  await page.keyboard.press('Enter')
  assert(await editor.evaluate(el => el === document.activeElement))
  await outline.getByLabel('显示完整标题').check()
  await entry(long).hover()
  assert(!await tip.count())
  assert(await entry(long).evaluate(el => el.scrollWidth <= el.clientWidth))
  console.log('PASS 大纲方向键、回车跳转和 Esc 关闭标题提示，短标题与完整换行不重复提示')

  const mobile = await browser.newPage({baseURL, viewport:{width:390,height:844}, isMobile:true, hasTouch:true,
    storageState: {cookies:await page.context().cookies(), origins:[]}, reducedMotion:'reduce', serviceWorkers:'block'})
  observe(mobile)
  await mobile.goto('/p/'+id)
  await mobile.locator('.ws-document .tiptap[contenteditable=false]').waitFor()
  await button(mobile,'显示大纲').tap()
  const drawer = mobile.locator('.editor-outline.is-open')
  const icon = drawer.locator('.editor-outline-branch svg').first()
  assert.equal(await icon.evaluate(el=>getComputedStyle(el).transitionDuration),'0s')
  const info = drawer.locator('.editor-outline-info')
  await info.first().waitFor()
  assert.equal(await info.count(),1)
  await info.tap()
  const mobileTip = mobile.getByRole('tooltip')
  await mobileTip.waitFor()
  assert.equal(await mobileTip.textContent(),long)
  const box = await info.boundingBox(), full = await mobileTip.boundingBox()
  assert(full.y + full.height <= box.y || full.y >= box.y + box.height)
  await mobile.keyboard.press('Escape')
  await mobileTip.waitFor({state:'hidden'})
  assert(await drawer.isVisible())
  await mobile.keyboard.press('Escape')
  await drawer.waitFor({state:'hidden'})
  await button(mobile,'显示大纲').tap()
  await button(drawer,long).tap()
  await drawer.waitFor({state:'hidden'})
  assert.equal(new URL(mobile.url()).hash, '#b-'+initial.doc.content.find(n=>n.attrs?.level===4).attrs.id)
  assert.deepEqual(writes,[])
  assert.deepEqual(await api('pages/'+id),initial)
  assert.deepEqual(errors,[])
  console.log('PASS 减少动效、触屏全文、两次 Esc 逐级关闭和手机只读跳转，未产生正文写入')
} finally {
  await browser.close()
}
