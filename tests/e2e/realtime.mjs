// Two isolated browser profiles, one authenticated login, no service worker.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { chromium } from 'playwright-core'
import { waitForAsync } from './timed-browser.mjs'
import { diagram } from './manual.mjs'

const { E2E_ORIGIN: baseURL, E2E_USER: username, E2E_PASSWORD: password } = process.env
assert(baseURL && username && password)
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
})
const problems = []
async function client() {
  const page = await browser.newPage({ baseURL, serviceWorkers: 'block' })
  page.setDefaultTimeout(15000)
  page.on('pageerror', e => problems.push(e.message))
  if (process.env.DEBUG_LIVE) {
    page.on('console', entry => console.log(entry.type(), entry.text().slice(0,250)))
    page.on('response', res => { if (res.status() >= 400) console.log(res.status(),new URL(res.url()).pathname) })
    page.on('websocket', ws => { console.log('socket',ws.url()); ws.on('close',()=>console.log('closed')) })
  }
  return page
}
const owner = await client(), guest = await client()
const api = async (path, data) => {
  const res = await owner.request.fetch('/api/' + path, { method: data ? 'POST' : 'GET', data })
  assert(res.ok(), path + ' HTTP ' + res.status())
  return res.json()
}
const paragraph = text => ({ type: 'paragraph', content: [{ type: 'text', text }] })
const saved = page => page.locator('.live-bar[data-saved=true]').waitFor()
const body = page => page.locator('.tiptap[contenteditable=true]').first()
const first = page => body(page).locator(':scope > p').first()
const contains = (page, text) => first(page).filter({ hasText: text }).waitFor()
async function append(page, locator, text) {
  await locator.click()
  await page.keyboard.press('End')
  await page.keyboard.insertText(text)
}

try {
  await api('login', { username, password })
  const image = await owner.request.post('/api/assets', {
    multipart: { file: { name: '示意.png', mimeType: 'image/png', buffer: diagram(1) } },
  })
  assert(image.ok())
  const { id: assetId } = await image.json()
  const { id } = await api('pages', { title: '协作 ' + randomUUID().slice(0, 8), doc: { type: 'doc', content: [
    paragraph('周末计划'),
    ...Array.from({length:40}, (_,i) => paragraph('行程 ' + (i+1))),
    { type: 'table', content: [{ type: 'tableRow', content: [
      { type: 'tableCell', content: [paragraph('目的地')] },
      { type: 'tableCell', content: [paragraph('出发时间')] },
    ] }] },
    { type: 'image', attrs: { src: '/api/assets/' + assetId, assetId, alt: '示意' } },
  ] } })
  const path = 'pages/' + id
  const before = await api(path)
  const share = async mode => {
    const res = await owner.request.put('/api/' + path + '/share', { data: { mode } })
    assert.equal(res.status(), 200)
    return res.json()
  }
  const readonly = await share('read')
  const join = (token, page = guest) => page.request.post('/api/share/live', { headers: { Authorization: 'Bearer ' + token } })
  assert.equal((await join(readonly.token)).status(),403)
  await owner.goto('/p/' + id)
  await body(owner).waitFor()
  const button = (root, name) => root.getByRole('button', { name, exact: true })
  await button(owner,'更多操作').click()
  await button(owner.locator('.ws-more'),'分享与协作').click()
  const panel = owner.getByRole('dialog', { name: '分享与协作' })
  await panel.getByRole('radio', { name: '允许读写' }).check()
  await button(panel,'更换链接').click()
  await button(panel,'确认更换').click()
  const link = await panel.getByRole('textbox', { name: '分享链接', exact: true }).inputValue()
  const write = { token: new URL(link).hash.slice(1) }
  await owner.keyboard.press('Escape')
  await saved(owner)
  await guest.addInitScript(() => {
    const Original = window.WebSocket
    window.WebSocket = class extends Original {
      constructor(...args) { super(...args); window.currentSocket = this }
    }
  })
  let imageReads = 0
  guest.on('request', request => {
    const url = new URL(request.url())
    if (url.pathname === '/api/share/assets/' + assetId) imageReads++
    if (request.url().includes(write.token)) problems.push('Link secret leaked in URL')
    if (url.pathname.startsWith('/api/') && !url.pathname.startsWith('/api/share') && url.pathname !== '/api/live/socket') {
      problems.push('Private API request by guest')
    }
  })
  // Both links use /share. The browser changes only the fragment, bypassing
  // beforeunload and leaving the decision entirely to the current editor.
  const alt = await api('pages',{title:'另一条分享',doc:{type:'doc',content:[paragraph('另一页原文')]}})
  const altLink = await owner.request.put('/api/pages/'+alt.id+'/share',{data:{mode:'read'}})
  assert(altLink.ok())
  const altToken = (await altLink.json()).token
  await guest.goto('/share#'+altToken)
  await guest.getByRole('heading',{name:alt.title}).waitFor()
  const bootstrap = guest.waitForResponse(res => new URL(res.url()).pathname === '/api/share')
  await guest.goto('/share#' + write.token)
  await saved(guest)
  assert.equal('doc' in await (await bootstrap).json(), false)
  await Promise.all([owner, guest].map(page => page.locator('.live-bar').getByText('2 人在线').waitFor()))
  assert.equal(imageReads, 0)
  await guest.locator('.tiptap img').scrollIntoViewIfNeeded()
  await guest.waitForFunction(() => document.querySelector('.tiptap img')?.naturalWidth > 0)
  assert.equal(imageReads, 1)
  console.log('PASS 读写访客通过实时协作加载正文，滚动到图片才通过访客接口读取')
  assert.equal((await guest.context().cookies()).length, 0)
  // Playwright disables BFCache by default. Drive the same page transition
  // events on the authenticated provider without reloading either editor.
  const transition = (page, event) => page.evaluate(name =>
    window.dispatchEvent(new PageTransitionEvent(name,{persisted:true})),event)
  await first(guest).click()
  await owner.locator('.live-caret').waitFor({state:'attached'})
  await guest.locator('.guest-tools button').first().focus()
  await owner.locator('.live-caret').waitFor({state:'detached'})
  await transition(guest,'pagehide')
  await owner.locator('.live-bar').getByText('1 人在线').waitFor()
  await transition(guest,'pageshow')
  await Promise.all([owner,guest].map(page=>page.locator('.live-bar').getByText('2 人在线').waitFor()))
  assert.equal(await owner.locator('.live-caret').count(),0)
  await first(guest).click()
  await guest.keyboard.press('End')
  await guest.keyboard.press('Shift+ArrowLeft')
  await owner.locator('.live-caret[data-name^="访客"]').waitFor({state:'attached'})
  await owner.locator('.live-selection').waitFor()
  await owner.locator('.live-people button').click()
  await button(owner,'跟随光标').click()
  await body(guest).getByText('行程 40', {exact:true}).click()
  await owner.waitForFunction(() => {
    const bounds = document.querySelector('.live-caret')?.getBoundingClientRect()
    return bounds && bounds.top > 80 && bounds.bottom < innerHeight && document.querySelector('.ws-document').scrollTop > 0
  })
  await button(owner,'停止跟随').waitFor()
  await owner.keyboard.press('Escape')
  await owner.locator('.live-follow').waitFor({state:'detached'})
  await first(guest).click()
  await owner.locator('.live-people button').click()
  await button(owner,'跟随光标').click()
  await owner.mouse.wheel(0,70)
  await owner.locator('.live-follow').waitFor({state:'detached'})
  assert.equal((await api(path)).version,before.version)
  console.log('PASS 跨段持续跟随协作者光标，Esc 和滚动停止，不新增版本')
  await guest.keyboard.press('End')
  await guest.keyboard.insertText('甲')
  await contains(owner,'甲')
  await append(owner,first(owner),'乙')
  await contains(guest,'乙')
  await guest.keyboard.press('Control+z')
  await contains(owner,/^周末计划乙$/)
  console.log('PASS 匿名加入、多人光标和选区、逐字同步、撤销只影响本人')

  await Promise.all([append(owner,first(owner),'山'), append(guest,first(guest),'水')])
  for (const page of [owner,guest]) {
    await contains(page,'山')
    await contains(page,'水')
    await saved(page)
  }
  assert.equal(await first(owner).textContent(),await first(guest).textContent())
  await append(guest,body(guest).locator('td p').first(),'公园')
  await body(owner).getByText('目的地公园').waitFor()
  await guest.keyboard.press('Enter')
  await guest.keyboard.insertText('南门')
  await body(owner).getByText('南门').waitFor()
  await saved(guest)
  const current = await api(path)
  assert(JSON.stringify(current.doc).includes('南门'))
  console.log('PASS 并发编辑同段、表格换行、数据库快照')

  await guest.locator('.live-people button').click()
  await button(guest,'跟随光标').click()
  await button(guest,'停止跟随').waitFor()
  await guest.context().setOffline(true)
  await guest.evaluate(() => window.currentSocket.close())
  await guest.locator('.live-bar[data-saved=false]').waitFor()
  await guest.locator('.live-follow').waitFor({state:'detached'})
  await append(guest,first(guest),'离线')
  // Separate batches across the provider's outgoing window.
  for (const text of ['一','二','三']) {
    await guest.waitForTimeout(80)
    await guest.keyboard.insertText(text)
  }
  const draft = await body(guest).elementHandle()
  const [file] = await Promise.all([
    guest.waitForEvent('download'), button(guest,'下载未同步文本').click(),
  ])
  assert.match(await readFile(await file.path(),'utf8'),/离线一二三/)
  async function trySwitch(navigate, discard = false) {
    const [message] = await Promise.all([
      guest.waitForEvent('dialog').then(async dialog => {
        await (discard ? dialog.accept() : dialog.dismiss())
        return dialog.message()
      }),
      navigate(),
    ])
    assert.match(message,/未同步/)
    if (discard) return
    await guest.waitForFunction(t=>location.hash.slice(1)===t,write.token)
    assert(await draft.evaluate(node=>node.isConnected && node.isContentEditable))
    await contains(guest,'离线一二三')
  }
  await trySwitch(()=>guest.goBack())
  await trySwitch(()=>guest.evaluate(t=>{location.hash=t},altToken))
  console.log('PASS 离线下载正文，取消后退和直接切换分享链接都保留原编辑器')
  await append(owner,first(owner),'在线')
  await saved(owner)
  await transition(guest,'pagehide')
  await guest.context().setOffline(false)
  await transition(guest,'pageshow')
  await saved(guest)
  await Promise.all([owner,guest].map(page=>page.locator('.live-bar').getByText('2 人在线').waitFor({timeout:5000})))
  console.log('PASS 浏览器恢复和断线重连后双方人数正确，光标和选区按当前状态显示')
  assert(JSON.stringify((await api(path)).doc).includes('离线一二三'))
  await contains(owner,'离线一二三')
  await contains(guest,'在线')
  const final = await first(owner).textContent()
  assert.equal(final,await first(guest).textContent())
  assert.equal(final.split('离线一二三').length,2)
  await guest.route('**/api/share/live', route=>route.abort())
  await guest.evaluate(()=>window.currentSocket.close())
  await guest.locator('.live-bar[data-saved=false]').waitFor()
  await append(guest,first(guest),'放弃这次输入')
  await button(guest,'下载未同步文本').waitFor()
  await trySwitch(()=>guest.goForward(),true)
  await guest.getByRole('heading',{name:alt.title}).waitFor()
  assert.equal(await guest.locator('.guest-sheet .tiptap').textContent(),'另一页原文')
  assert.equal((await api(path)).doc.content[0].content[0].text,final)
  console.log('PASS 确认放弃才切换到另一分享页，未提交的文字不会写入任一页面')
  await guest.unroute('**/api/share/live')
  await guest.goBack()
  await saved(guest)
  assert.equal(await first(guest).textContent(),final)
  await first(guest).click()
  await owner.locator('.live-caret[data-name^="访客"]').waitFor({state:'attached'})
  await owner.locator('.live-people button').click()
  await button(owner,'跟随光标').click()
  await button(owner,'停止跟随').waitFor()
  await guest.close()
  await owner.locator('.live-follow').waitFor({state:'detached'})
  await owner.reload()
  await saved(owner)
  assert.equal(await first(owner).textContent(),final)
  assert.equal(await body(owner).locator(':scope > p').count(), 41)
  const snapshot = await api(path)
  assert(snapshot.version > before.version)
  console.log('PASS 断线重连合并、本地刷新后恢复、历史版本归档')

  const other = await client()
  await other.goto('/share#' + write.token)
  await saved(other)
  // Restore a previous checkpoint from the owner's UI while a guest is
  // online. Both editors must join the new room without replaying old edits.
  await append(other,first(other),'待撤回')
  await contains(owner,'待撤回')
  await saved(other)
  await waitForAsync(owner, async ({path,version}) => {
    const [head] = await (await fetch('/api/' + path + '/history?limit=1')).json()
    return head.version > version
  }, {path,version:snapshot.version}, 15000)
  const edited = await api(path)
  await button(owner,'版本历史').click()
  const history = owner.locator('.ws-history')
  await history.getByRole('button', {name:new RegExp('^v' + snapshot.version + ' ·')}).click()
  owner.once('dialog',confirm => confirm.accept())
  const [restore] = await Promise.all([
    owner.waitForResponse(r => new URL(r.url()).pathname === '/api/' + path + '/history/' + snapshot.version + '/restore'),
    button(history,'将 v' + snapshot.version + ' 恢复为新版').click(),
  ])
  assert(restore.ok(), 'history restore HTTP ' + restore.status())
  for (const page of [owner,other]) {
    await contains(page,new RegExp('^' + final + '$'))
    await saved(page)
    await page.locator('.live-bar').getByText('2 人在线').waitFor()
  }
  assert((await api(path)).version > edited.version)
  console.log('PASS 作者恢复历史版本后，在线访客自动重连且不会带回已撤销的内容')

  await button(owner,'更多操作').click()
  await button(owner.locator('.ws-more'),'分享与协作').click()
  await panel.getByLabel('仅允许提交表单').check()
  await button(panel,'更换链接').click()
  await button(panel,'确认更换').click()
  const limited = await panel.getByRole('textbox', { name: '分享链接', exact: true }).inputValue()
  await other.locator('.tiptap').waitFor({state:'detached'})
  await transition(other,'pageshow')
  assert.equal(await other.locator('.live-bar').count(),0)
  assert.equal((await join(write.token,other)).status(),404)
  await other.goto('about:blank')
  await other.goto(limited)
  await other.locator('.tiptap[contenteditable=false]').waitFor()
  await button(other,'填写表单').waitFor()
  assert.equal(await other.locator('.live-bar').count(),0)
  assert.equal((await join(new URL(limited).hash.slice(1),other)).status(),403)
  const reader = await share('read')
  await other.goto('about:blank')
  await other.addInitScript(() => {
    const original = window.fetch
    window.fetch = (path, init) => {
      if (!String(path).startsWith('/api/share/assets/')) return original(path, init)
      window.imageSignal = init.signal
      return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)))
    }
  })
  await other.goto('/share#' + reader.token)
  await other.locator('.tiptap[contenteditable=false]').waitFor()
  assert.equal(await other.locator('.live-bar').count(),0)
  assert.equal((await join(reader.token,other)).status(),403)
  assert.equal((await api(path)).doc.content[0].content[0].text,final)
  await other.locator('.tiptap img').scrollIntoViewIfNeeded()
  await other.waitForFunction(() => window.imageSignal?.aborted === false)
  await share('read')
  await other.evaluate(() => window.dispatchEvent(new Event('focus')))
  await other.locator('.tiptap').waitFor({state:'detached'})
  assert.equal(await other.evaluate(() => window.imageSignal.aborted), true)
  assert.deepEqual(problems,[])
  console.log('PASS 降级后关闭在线访客，旧链接失效，只读用户无法加入协作')
} catch (error) {
  if (process.env.DEBUG_LIVE) {
    for (const page of [owner,guest]) if (!page.isClosed()) console.log((await page.locator('body').innerText()).slice(-350))
    console.log(problems)
  }
  throw error
} finally {
  await browser.close()
}
