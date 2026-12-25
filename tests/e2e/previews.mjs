// Run against a disposable account. Only the denial response is simulated.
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

// Share just the authenticated session. Each check needs a clean IndexedDB.
let storageState
const paragraph = (text, href) => ({
  type: 'paragraph', attrs: {id:randomUUID()},
  content: [{type:'text', text, ...(href && {marks:[{type:'link',attrs:{href}}]})}],
})
async function fixture(t, mobile = false) {
  const context = await browser.newContext({
    baseURL, storageState, serviceWorkers: 'block', hasTouch: mobile,
    viewport: mobile ? {width:390,height:844} : {width:1366,height:800},
    reducedMotion: mobile ? 'reduce' : 'no-preference',
  })
  t.after(() => context.close())
  const page = await context.newPage()
  page.setDefaultTimeout(9000)
  const errors = []
  page.on('pageerror', error => errors.push(error))
  page.on('request', r => {
    if (r.url().startsWith('https://example.org/') || r.method() === 'PUT') errors.push(r.url())
  })
  t.after(() => assert.deepEqual(errors, []))
  const api = async (path, data) => {
    const response = await context.request.fetch('/api/' + path, {method: data ? 'POST' : 'GET', data})
    assert(response.ok(), path + ' HTTP ' + response.status())
    return response.json()
  }
  if (!storageState) {
    await api('login', {username, password})
    storageState = await context.storageState()
  }
  const create = async content => (await api('pages', {title: '预览 ' + randomUUID().slice(0,8), doc:{type:'doc',content}})).id
  const fragment = paragraph('来源段落的内容')
  const target = await create([paragraph('首段不应出现在块摘录里'), fragment])
  const file = await context.request.post('/api/assets', {
    multipart: {file: {name:'结构图.png',mimeType:'image/png',buffer:diagram(2)}},
  })
  assert(file.ok())
  const {id:assetId} = await file.json()
  const local = paragraph('本页目标')
  const href = '/p/' + target + '#b-' + fragment.attrs.id
  const id = await create([
    paragraph('引用来源', href), paragraph('本地引用', '#b-' + local.attrs.id),
    paragraph('外部地址', 'https://example.org/path'), paragraph('无效引用', '/p/' + randomUUID()),
    local, ...Array.from({length: 23}, (_,i) => paragraph('正文 ' + i)),
    {type:'image', attrs:{src:'/api/assets/'+assetId, assetId, alt:'结构图'}},
    paragraph('页尾引用',href),
  ])
  const source = '/p/' + id
  await page.goto(source)
  const editor = page.locator('.tiptap')
  const link = editor.getByText('引用来源',{exact:true})
  await link.waitFor()
  return {
    page, context, editor, link, source, href, target, img:editor.getByAltText('结构图'),
    card:page.getByRole('region',{name:'链接预览'}), dialog:page.getByRole('dialog',{name:'图片预览'}),
    version: async () => (await api('pages/' + id)).version,
  }
}

test('只预览内部链接，块摘录区分来源，正常点击仍保持编辑，Ctrl 点击打开', async t => {
  const {page, link, editor, card, href, source, version} = await fixture(t)
  await link.hover()
  await card.getByText('来源段落的内容').waitFor()
  assert(!(await card.innerText()).includes('首段'))
  await page.keyboard.press('Escape')
  await card.waitFor({state:'hidden'})
  await link.click()
  assert.equal(new URL(page.url()).pathname,source)
  await page.keyboard.press('Alt+Enter')
  await card.getByText('来源段落的内容').waitFor()
  await editor.getByText('本地引用').hover()
  await card.getByText('本页目标').waitFor()
  await editor.getByText('外部地址').hover()
  await card.waitFor({state:'hidden'})
  await editor.getByText('无效引用').hover()
  await card.getByText('页面不存在或无权查看。').waitFor()
  await link.click({modifiers:['Control']})
  await page.waitForURL(href)
  assert.equal(await version(),1)
})

test('离线预览只读当前用户已有快照，服务端拒绝后不回退缓存', async t => {
  const {page, context, link, card, target, source} = await fixture(t)
  await context.setOffline(true)
  await link.hover()
  await card.getByText(/本机没有此页面的副本/).waitFor()
  await context.setOffline(false)
  await page.goto('/p/' + target)
  await page.locator('.tiptap').getByText('来源段落的内容').waitFor()
  await page.goto(source)
  await link.waitFor()
  await context.setOffline(true)
  await link.hover()
  await card.getByText('离线副本').waitFor()
  await card.getByText('来源段落的内容').waitFor()
  await page.keyboard.press('Escape')
  await page.mouse.move(0,0)
  await context.setOffline(false)
  await page.route('**/api/pages/' + target, route => route.fulfill({status:403,json:{message:'forbidden'}}))
  await link.hover()
  await card.getByText('页面不存在或无权查看。').waitFor()
  assert(!(await card.innerText()).includes('来源段落'))
})

test('底部链接的预览向上展开，点击定位原文跳到来源块', async t => {
  const {page, editor, card, href} = await fixture(t)
  const last = editor.getByText('页尾引用')
  await last.evaluate(el => el.scrollIntoView({block:'end'}))
  await last.hover()
  await card.getByText('来源段落的内容').waitFor()
  const box = await card.boundingBox()
  assert(box.y >= 0 && box.y + box.height <= (await last.boundingBox()).y)
  await card.getByRole('button',{name:'定位原文'}).click()
  await page.waitForURL(href)
  await editor.getByText('来源段落的内容').waitFor()
})

test('图片在编辑时单击选中，键盘、按钮和双击可放大，关闭还原阅读位置', async t => {
  const {page, editor, img, dialog, version} = await fixture(t)
  await img.click()
  assert(await img.evaluate(el => el.classList.contains('ProseMirror-selectednode')))
  const top = await img.evaluate(el=>el.getBoundingClientRect().top)
  await page.keyboard.press('Space')
  await dialog.waitFor()
  const button = name => dialog.getByRole('button',{name,exact:true})
  const width = async () => (await dialog.locator('img').boundingBox()).width
  await button('实际大小').click()
  assert.equal(await width(),640)
  await button('放大').click()
  assert((await width()) > 640)
  await button('复位').click()
  assert.equal(await width(),640)
  await button('适应宽度').click()
  assert((await width()) > 640)
  await page.keyboard.press('Escape')
  await dialog.waitFor({state:'hidden'})
  assert(await editor.evaluate(el=>document.activeElement===el))
  assert.equal(await img.evaluate(el=>el.getBoundingClientRect().top),top)
  await img.dblclick()
  await button('关闭').click()
  await img.hover()
  await page.getByRole('button',{name:'查看大图'}).click()
  await button('关闭').click()
  assert.equal(await version(),1)
})

test('触屏只读，预览按钮与正文链接分开，图片可直接点开', async t => {
  const {page, editor, link, img, dialog, card, href, version} = await fixture(t,true)
  await editor.getByRole('button',{name:'预览链接'}).first().tap()
  await card.getByText('来源段落的内容').waitFor()
  await card.getByRole('button',{name:'关闭预览'}).tap()
  await editor.getByRole('button',{name:'查看大图'}).tap()
  await dialog.getByRole('button',{name:'关闭'}).tap()
  await img.tap()
  await dialog.getByRole('button',{name:'实际大小'}).tap()
  await dialog.getByRole('button',{name:'关闭'}).tap()
  await link.tap()
  await page.waitForURL(href)
  assert.equal(await version(),1)
})
