// Check the production editor and persisted state on a disposable workspace.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {chromium} from 'playwright-core'

const {E2E_ORIGIN:baseURL, E2E_USER:username, E2E_PASSWORD:password} = process.env
assert(baseURL && username && password)
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
})
const page = await browser.newPage({baseURL, viewport:{width:1366,height:860}, serviceWorkers:'block'})
page.setDefaultTimeout(9000)
const errors = []
page.on('pageerror', e => errors.push(e.message))
const api = async (path, data) => {
  const r = await page.request.fetch('/api/' + path, {method:data ? 'POST':'GET', data})
  assert(r.ok(), path + ' HTTP ' + r.status())
  return r.json()
}
const button = (name, root=page) => root.getByRole('button',{name,exact:true})
const outline = page.locator('.editor-outline')
const editor = page.locator('.ws-document .tiptap')
const focusInside = el => el.contains(document.activeElement)
const mark = () => page.evaluate(() => document.getAnimations().filter(a => a.id === 'thinkflow-locate')
  .map(a => [a.effect.target.textContent, a.effect.getTiming().duration]))
const paragraph = text => ({type:'paragraph', content:[{type:'text',text}]})
const heading = text => ({...paragraph(text),type:'heading',attrs:{level:2}})
try {
  await api('login', {username,password})
  const token = randomUUID().slice(0,8)
  const once = '唯一搜索词' + token
  const title = '同名笔记' + token
  const first = (await api('pages',{title:'旅行'+token})).id
  const other = (await api('pages',{title:'读书'+token})).id
  const scopeTerm = '限范围测试' + token
  const sample = {type:'doc', content:[paragraph(scopeTerm)]}
  await api('pages',{title,parentId:other,doc:sample})
  const {id} = await api('pages',{title,parentId:first,doc:{type:'doc',content:[
    {type:'tableOfContents'}, heading('计划'), paragraph('准备'),
    ...Array.from({length:28},(_,i)=>paragraph('段落'+i)),
    heading('回顾'), paragraph(once), {type:'paragraph'},
  ]}})
  const batchTerm = '分批检索' + token
  const child = await api('pages',{title:'子页'+token,parentId:id,doc:{
    type:'doc',content:[...sample.content,...Array.from({length:105},(_,i)=>paragraph(batchTerm + i))],
  }})
  const initial = await api('pages/'+id)
  await page.goto('/p/'+id)
  await editor.waitFor()
  const toc = editor.getByRole('navigation')
  await button('回顾',toc).click()
  assert.deepEqual(await mark(),[['回顾',700]])
  await button('计划',outline).click()
  assert.deepEqual(await mark(),[['计划',700]])
  await page.waitForFunction(()=>!document.getAnimations().some(a=>a.id==='thinkflow-locate'))
  assert(await editor.evaluate(focusInside))
  await page.keyboard.press('Control+k')
  const q = page.getByRole('searchbox',{name:'搜索页名或正文'})
  // Keep one search pending until the app aborts it. A cancelled fetch must
  // not start an offline scan or replace the next query's results.
  await page.evaluate(term => {
    const original = window.fetch
    window.fetch = (url, init) => {
      if (new URL(url, location.href).searchParams.get('q') !== term) return original(url, init)
      window.fetch = original
      window.pendingSearch = init.signal
      return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)))
    }
  }, token)
  await q.fill(token)
  await page.waitForFunction(() => !!window.pendingSearch)
  await q.fill(title)
  await page.waitForFunction(() => window.pendingSearch.aborted)
  await page.getByLabel('仅搜索标题').check()
  const paths = page.locator('.ws-results .ws-hit-path')
  assert.deepEqual((await paths.allTextContents()).sort(),['旅行'+token,'读书'+token].sort())
  await page.getByText('已显示 2 条结果').waitFor()
  await page.getByLabel('本页及子页').check()
  await page.getByText('已显示 1 条结果').waitFor()
  assert.deepEqual(await paths.allTextContents(),['旅行'+token])
  await page.getByLabel('仅搜索标题').uncheck()
  await q.fill(scopeTerm)
  const scopedHit = page.getByRole('option').filter({hasText:scopeTerm})
  await scopedHit.waitFor()
  for (const click of [{modifiers:['Control']}, {button:'middle'}]) {
    const [tab] = await Promise.all([page.context().waitForEvent('page',{timeout:9000}), scopedHit.click(click)])
    tab.setDefaultTimeout(9000)
    await tab.waitForURL('**/p/'+child.id+'#b-*')
    await tab.locator('.ws-document .tiptap').getByText(scopeTerm).waitFor()
    await tab.close()
    await page.bringToFront()
    assert(await q.isVisible())
  }
  await page.route('**/api/search?*', route => route.abort('internetdisconnected'))
  await q.fill(once)
  await page.getByText('离线搜索仅包含本机已访问的页面').waitFor()
  await page.getByRole('option').filter({hasText:once}).waitFor()
  await q.fill(batchTerm)
  await page.getByText('第 1–100 条，共 105 条结果').waitFor()
  await q.press('ArrowUp')
  await page.locator('#ws-hit-104[aria-selected=true]').getByText(batchTerm + '104').waitFor()
  await q.press('ArrowDown')
  await page.locator('#ws-hit-0[aria-selected=true]').waitFor()
  await page.unroute('**/api/search?*')
  await page.getByLabel('本页及子页').uncheck()
  await q.fill(scopeTerm)
  await page.getByText('已显示 2 条结果').waitFor()
  console.log('PASS 当前页面及子页搜索覆盖标题、正文和离线内容，Ctrl 点击或中键在新标签页定位原文')
  await q.fill(once)
  await page.getByRole('option').filter({hasText:once}).waitFor()
  await q.press('Enter')
  await page.getByRole('dialog').waitFor({state:'hidden'})
  assert.deepEqual(await mark(),[[once,700]])
  assert(new URL(page.url()).hash.startsWith('#b-'))
  console.log('PASS 目录和搜索跳转只标出最后的目标，同名结果显示来源路径')
  await page.mouse.move(30,420)
  await page.keyboard.press('F8')
  await outline.waitFor({state:'hidden'})
  await page.waitForFunction(()=>getComputedStyle(document.querySelector('.ws-top-tools')).opacity==='0')
  await page.mouse.move(720,240)
  await page.waitForFunction(()=>getComputedStyle(document.querySelector('.ws-top-tools')).opacity==='1')
  const drawer = button('显示大纲')
  await drawer.click()
  await outline.waitFor()
  assert(await outline.evaluate(focusInside))
  assert(await editor.evaluate(el=>!!el.closest('[inert]')))
  await page.keyboard.press('Shift+Tab')
  assert(await outline.evaluate(focusInside))
  await button('计划',outline).click()
  await outline.waitFor({state:'hidden'})
  assert(await editor.evaluate(focusInside))
  assert(await page.locator('.focus-mode').count())
  await page.keyboard.press('F8')
  await outline.waitFor()
  console.log('PASS 专注模式闲时收起工具，临时大纲隔离焦点并在跳转后返回正文')
  await page.setViewportSize({width:390,height:844})
  await page.locator('.ws-document .tiptap[contenteditable=false]').waitFor()
  const tree = page.locator('.ws-sidebar')
  await button('切换页面树').click()
  assert(await tree.evaluate(focusInside))
  await page.keyboard.press('Escape')
  await tree.waitFor({state:'hidden'})
  assert(await button('切换页面树').evaluate(focusInside))
  await page.keyboard.press('Control+/')
  await button('阅读与速记').click()
  const help = page.locator('.ws-command-help')
  assert.match(await help.innerText(), /今日速记/)
  assert(await help.evaluate(el => el.scrollWidth <= el.clientWidth))
  await page.keyboard.press('Escape')
  await page.getByRole('dialog').waitFor({state:'hidden'})
  await page.emulateMedia({reducedMotion:'reduce'})
  await drawer.click()
  await button('回顾',outline).click()
  await outline.waitFor({state:'hidden'})
  assert.deepEqual(await mark(),[['回顾',1200]])
  assert(await drawer.evaluate(focusInside))
  await drawer.click()
  await page.setViewportSize({width:930,height:860})
  await page.locator('.ws-document .tiptap[contenteditable=true]').waitFor()
  assert(await page.locator('.ws-sidebar-top').evaluate(el => el.scrollWidth <= el.clientWidth))
  await page.setViewportSize({width:1366,height:860})
  await page.locator('.ws-document .tiptap[contenteditable=true]').waitFor()
  assert.equal(await page.locator('.ws-scrim, .editor-outline-backdrop, .ws-app [inert]').count(),0)
  assert.deepEqual(await api('pages/'+id),initial)
  console.log('PASS 手机抽屉关闭和跨断点焦点恢复，减少动效保留静态标记，未产生新版本')
  await page.emulateMedia({reducedMotion:'no-preference'})
  await editor.locator(':scope > h2').first().hover()
  await page.locator('.editor-gutter button[title*="拖动整章"]').waitFor()
  // The outline jump and viewport changes can still be scrolling the document.
  // Put the caret in the empty last paragraph before sending a slash command.
  const last = editor.locator(':scope > p').last()
  await last.evaluate(el => {
    el.scrollIntoView({block:'center', behavior:'instant'})
    el.closest('[contenteditable=true]').focus()
    window.getSelection().collapse(el,0)
  })
  await page.waitForFunction(() => Array.from(document.querySelectorAll('.ws-document .tiptap > p'))
    .at(-1)?.contains(window.getSelection()?.anchorNode))
  await page.evaluate(()=>{
    window.appearances=0
    document.addEventListener('animationstart',e=>{if(e.target.matches('.editor-palette'))window.appearances++})
  })
  await page.keyboard.type('/')
  await page.locator('.editor-palette').waitFor()
  await page.waitForFunction(()=>window.appearances>0)
  await page.keyboard.type('h')
  await page.keyboard.press('ArrowDown')
  await page.locator('#editor-command-1[aria-selected=true]').waitFor()
  await page.keyboard.type('1')
  await page.locator('.editor-palette').getByText('匹配「h1」',{exact:true}).waitFor()
  await page.keyboard.press('Enter')
  await editor.locator(':scope > h1').waitFor()
  assert.equal(await page.evaluate(()=>window.appearances),1)
  assert.deepEqual(errors,[])
  console.log('PASS 拖动整章提示，斜杠输入和键盘选择仅播放一次菜单动画')
} finally { await browser.close() }
