// Production app on a disposable database. The owner logs in once. Each
// visitor uses a separate cookie jar and must never hit workspace endpoints.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { chromium } from 'playwright-core'
import { diagram } from './manual.mjs'

const { E2E_ORIGIN: baseURL, E2E_USER: username, E2E_PASSWORD: password } = process.env
assert(baseURL && username && password)
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
})
const workspace = await browser.newContext({ baseURL, serviceWorkers: 'block' })
const owner = await workspace.newPage()
const problems = []
const watch = page => {
  page.setDefaultTimeout(10000)
  page.on('pageerror', e => problems.push(e.message))
}
watch(owner)
const button = (root, name) => root.getByRole('button', { name, exact: true })
const panel = owner.getByRole('dialog', { name: '分享与协作' })
const tab = name => button(panel.getByRole('group', { name: '协作功能' }), name).click()
const editor = page => page.locator('.guest-page .tiptap')
const paragraph = text => ({ type: 'paragraph', content: [{ type: 'text', text }] })

async function api(path, data) {
  const response = await owner.request.fetch('/api/' + path, { method: data ? 'POST' : 'GET', data })
  assert(response.ok(), path + ' HTTP ' + response.status())
  return response.json()
}
async function action(page, control, method, path, status = 200) {
  const [response] = await Promise.all([
    page.waitForResponse(r => new URL(r.url()).pathname === '/api/' + path && r.request().method() === method),
    control.click(),
  ])
  assert.equal(response.status(), status, method + ' ' + path + ' HTTP ' + response.status())
}
async function openLink(link, mobile = false) {
  const page = await browser.newPage({
    baseURL, serviceWorkers: 'block', hasTouch: mobile, isMobile: mobile,
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 820 },
  })
  watch(page)
  const token = new URL(link).hash.slice(1)
  assert.equal((await page.context().cookies()).length, 0)
  page.on('request', request => {
    const url = new URL(request.url())
    if (request.url().includes(token)) problems.push('分享密钥出现在请求地址')
    if (!url.pathname.startsWith('/api/')) return
    if (!/^\/api\/share(?:\/|$)/.test(url.pathname)) problems.push('访客请求了工作区接口')
    if (request.headers().authorization !== 'Bearer ' + token) problems.push('访客请求未使用当前分享密钥')
  })
  const shell = await page.goto(link)
  assert.equal(shell.status(), 200)
  assert.equal(shell.headers()['referrer-policy'], 'no-referrer')
  return page
}
async function linkValue(previous) {
  const input = panel.getByRole('textbox', { name: '分享链接', exact: true })
  await input.waitFor()
  if (previous) await owner.waitForFunction(old => {
    const el = document.querySelector('input[aria-label="分享链接"]')
    return el?.value && el.value !== old
  }, previous)
  const link = await input.inputValue()
  const url = new URL(link)
  assert(url.origin === new URL(baseURL).origin && url.pathname === '/share' && !url.search)
  assert(/^#[A-Za-z0-9_-]{43}$/.test(url.hash))
  return link
}
async function changeCell(page, suffix) {
  const cell = editor(page).locator('td p').first()
  await cell.click()
  await page.keyboard.press('End')
  await page.keyboard.insertText(suffix)
  assert((await cell.innerText()).includes(suffix))
}

try {
  await api('login', { username, password })
  const upload = await owner.request.post('/api/assets', {
    multipart: { file: { name: '路线图.png', mimeType: 'image/png', buffer: diagram(2) } },
  })
  assert(upload.ok())
  const { id: assetId } = await upload.json()
  const title = '周末出游 ' + randomUUID().slice(0, 8)
  const { id } = await api('pages', { title, doc: { type: 'doc', content: [
    paragraph('一同完善行程'),
    { type: 'table', content: [{ type: 'tableRow', content: [
      { type: 'tableCell', content: [paragraph('目的地')] },
      { type: 'tableCell', content: [paragraph('出发时间')] },
    ] }] },
    { type: 'image', attrs: { src: '/api/assets/' + assetId, assetId, alt: '路线图' } },
  ] } })
  const path = 'pages/' + id
  const snapshot = () => api(path)
  const before = await snapshot()
  assert.equal((await api(path + '/share')).mode, 'off')
  await owner.goto('/p/' + id)
  await owner.locator('.ws-document .tiptap').waitFor()
  await button(owner, '更多操作').click()
  await button(owner.locator('.ws-more'), '分享与协作').click()
  const permission = name => panel.getByRole('radio', { name, exact: true })
  await permission('仅可阅读').waitFor()
  assert(await permission('仅可阅读').isChecked())
  await action(owner, button(panel, '创建链接'), 'PUT', path + '/share')
  const readLink = await linkValue()
  const reader = await openLink(readLink)
  await reader.locator('.guest-page .tiptap[contenteditable=false]').waitFor()
  await editor(reader).getByText('一同完善行程').waitFor()
  await reader.waitForFunction(() => document.querySelector('.guest-page .tiptap img')?.naturalWidth > 0)
  for (const name of ['保存修改', '填写表单', '讨论']) {
    const control = button(reader, name)
    assert(!(await control.isVisible()) || await control.isDisabled())
  }
  const denied = await reader.request.put('/api/share/content', {
    headers: { Authorization: 'Bearer ' + new URL(readLink).hash.slice(1) },
    data: { key: randomUUID(), doc: before.doc, baseVersion: before.version, baseInstanceId: before.instanceId },
  })
  assert.equal(denied.status(), 403)
  assert.equal((await snapshot()).version, before.version)
  await reader.close()
  // A shared URL must stay read-only even in an authenticated owner's browser.
  const sameBrowser = await owner.context().newPage()
  watch(sameBrowser)
  sameBrowser.on('request', r => {
    const path = new URL(r.url()).pathname
    if (path.startsWith('/api/') && !path.startsWith('/api/share')) problems.push('已有登录状态的访客访问了私人接口')
  })
  await sameBrowser.goto(readLink)
  await sameBrowser.locator('.guest-page .tiptap[contenteditable=false]').waitFor()
  assert.equal(await button(sameBrowser,'保存修改').count(),0)
  await sameBrowser.close()
  console.log('PASS 默认关闭分享，新建链接默认只读。匿名可看图，直接提交也无法写入')

  await permission('允许读写').check()
  await button(panel, '更换链接').click()
  await action(owner, button(panel, '确认更换'), 'PUT', path + '/share')
  const writeLink = await linkValue(readLink)
  await permission('仅可阅读').check()
  await panel.getByText(/原链接仍为「允许读写」/).waitFor()
  assert.equal(await button(panel,'复制链接').count(),0)
  await permission('允许读写').check()
  await button(panel,'复制链接').waitFor()
  const expired = await openLink(readLink)
  await expired.getByRole('alert').filter({ hasText: '分享链接' }).waitFor()
  assert.equal(await editor(expired).count(), 0)
  await expired.close()
  await tab('表单')
  await panel.getByLabel('表单问题').fill('参加人\n饮食要求')
  await action(owner, button(panel, '保存表单'), 'PUT', path + '/form')

  const [phone, second] = await Promise.all([openLink(writeLink, true), openLink(writeLink)])
  for (const page of [phone, second]) {
    await page.locator('.guest-page .tiptap[contenteditable=true]').waitFor()
  }
  await changeCell(second, '候选地点')
  await changeCell(phone, '海边')
  await action(phone, button(phone, '保存修改'), 'PUT', 'share/content')
  await phone.getByText(/已保存/).first().waitFor()
  await action(second, button(second, '保存修改'), 'PUT', 'share/content', 409)
  await second.getByText(/有新版本/).first().waitFor()
  assert((await editor(second).innerText()).includes('候选地点'))
  let fresh = await snapshot()
  assert.equal(fresh.version, before.version + 1)
  assert(JSON.stringify(fresh.doc).includes('海边') && !JSON.stringify(fresh.doc).includes('候选地点'))
  assert.equal((await api(path + '/history'))[0].guest, true)
  assert.equal(await button(second, '合并并核对').count(),0)
  await second.close()
  const third = await openLink(writeLink)
  const nextCell = editor(third).locator('td p').nth(1)
  await nextCell.click()
  await third.keyboard.press('End')
  await third.keyboard.insertText('八点')
  await changeCell(phone,'步道')
  await action(phone,button(phone,'保存修改'),'PUT','share/content')
  await action(third,button(third,'保存修改'),'PUT','share/content',409)
  await button(third,'合并并核对').click()
  await third.getByText(/已合并到本窗口/).waitFor()
  await editor(third).getByText('目的地海边步道').waitFor()
  await editor(third).getByText('出发时间八点').waitFor()
  assert(!JSON.stringify((await snapshot()).doc).includes('出发时间八点'))
  await action(third,button(third,'保存修改'),'PUT','share/content')
  fresh = await snapshot()
  assert.equal(fresh.version,before.version+3)
  assert(JSON.stringify(fresh.doc).includes('出发时间八点') && JSON.stringify(fresh.doc).includes('目的地海边步道'))
  await third.close()
  console.log('PASS 不同单元格的填写可先合并到当前窗口，明确保存后才更新正文')
  console.log('PASS 权限变更使旧链接失效。手机匿名编辑表格后版本标明访客，并发冲突保留另一份输入')

  await editor(phone).getByText('一同完善行程').click()
  await phone.keyboard.press('End')
  await phone.keyboard.press('Shift+Home')
  await button(phone, '讨论').click()
  const dialog = phone.getByRole('dialog')
  await dialog.locator('blockquote').filter({hasText:'一同完善行程'}).waitFor()
  await dialog.getByLabel('评论内容').fill('几点集合？')
  await action(phone, button(dialog, '发表评论'), 'POST', 'share/comments')
  await dialog.getByText('几点集合？').first().waitFor()
  await dialog.getByTitle('定位原段').click()
  await phone.waitForFunction(() => document.getAnimations().some(a => a.id === 'thinkflow-locate'))
  assert.equal(new URL(phone.url()).hash,new URL(writeLink).hash)
  await button(phone, '填写表单').click()
  const privateAnswer = '仅所有者可见-' + randomUUID().slice(0, 8)
  await dialog.getByLabel('参加人').fill(privateAnswer)
  await dialog.getByLabel('饮食要求').fill('素食')
  await action(phone, button(dialog, '提交表单'), 'POST', 'share/responses')
  await phone.getByText(/已提交/).first().waitFor()
  await tab('收件箱')
  await panel.getByText(privateAnswer).first().waitFor()
  const [csv] = await Promise.all([
    owner.waitForEvent('download'), panel.getByRole('link',{name:'导出 CSV'}).click(),
  ])
  const result = await readFile(await csv.path(), 'utf8')
  assert(result.includes('参加人,饮食要求') && result.includes(privateAnswer + ',素食'))
  await tab('讨论')
  await panel.getByText('几点集合？').first().waitFor()
  await button(panel, '标为已解决').click()
  await button(panel, '重新打开').waitFor()
  await panel.getByLabel('仅看未解决').check()
  await panel.getByText('本组没有未解决的评论。').waitFor()
  await panel.getByLabel('评论内容').fill('早上八点集合')
  await action(owner, button(panel, '发表评论'), 'POST', path + '/comments')
  const peer = await openLink(writeLink)
  await editor(peer).getByText('目的地海边').waitFor()
  await button(peer, '讨论').click()
  await peer.getByRole('dialog').getByText('几点集合？').first().waitFor()
  await peer.getByRole('dialog').getByText('早上八点集合').first().waitFor()
  await peer.getByRole('dialog').getByText('已解决', { exact: true }).waitFor()
  const feedback = await peer.request.get('/api/share/feedback', {
    headers: { Authorization: 'Bearer ' + new URL(writeLink).hash.slice(1) },
  })
  assert(feedback.ok() && !(await feedback.text()).includes(privateAnswer))
  assert(!(await peer.locator('body').innerText()).includes(privateAnswer))
  assert.deepEqual(await snapshot(), fresh)
  await peer.close()
  console.log('PASS 同链接可见讨论，私密答卷只进所有者收件箱，均不改变正文和版本')

  await button(panel,'关闭').click()
  await button(owner,'查看更新').click()
  await owner.locator('.ws-document .tiptap').getByText('出发时间八点').waitFor()
  await owner.locator('.ws-document .tiptap').getByText('一同完善行程').click()
  await owner.keyboard.press('End')
  await owner.keyboard.press('Shift+Home')
  await button(owner,'更多操作').click()
  await button(owner.locator('.ws-more'),'分享与协作').click()
  await tab('讨论')
  await panel.locator('form blockquote').filter({hasText:'一同完善行程'}).waitFor()
  await panel.getByTitle('定位原段').click()
  await owner.waitForFunction(() => location.hash.startsWith('#b-'))
  assert.equal(new URL(owner.url()).hash,'#b-' + fresh.doc.content[0].attrs.id)
  await button(owner,'1 条未解决评论').click()
  await panel.getByText('早上八点集合').waitFor()
  await tab('分享链接')
  await panel.getByLabel('仅允许提交表单').check()
  await button(panel,'更换链接').click()
  await action(owner,button(panel,'确认更换'),'PUT',path + '/share')
  const formLink = await linkValue(writeLink)
  const limited = await openLink(formLink,true)
  await limited.locator('.guest-page .tiptap[contenteditable=false]').waitFor()
  assert.equal(await button(limited,'讨论').count(),0)
  assert.equal(await button(limited,'保存修改').count(),0)
  await button(limited,'填写表单').click()
  await limited.getByLabel('参加人').fill('填表访客')
  await limited.getByLabel('饮食要求').fill('不限')
  await action(limited,button(limited,'提交表单'),'POST','share/responses')
  assert(!(await limited.locator('body').innerText()).includes(privateAnswer))
  assert.deepEqual(await snapshot(),fresh)
  await limited.close()
  await tab('收件箱')
  await panel.getByText('填表访客').waitFor()
  await panel.getByText('2 份',{exact:true}).waitFor()
  await tab('分享链接')
  console.log('PASS 选区讨论可在两端跳至原段，填表链接禁止编辑，作者可按题目导出答卷')
  await button(panel, '关闭分享').click()
  await action(owner, button(panel, '确认关闭'), 'DELETE', path + '/share')
  const revoked = await openLink(formLink)
  await revoked.getByRole('alert').filter({ hasText: '分享链接' }).waitFor()
  assert.equal(await editor(revoked).count(), 0)
  const stale = await phone.request.put('/api/share/content', {
    headers: { Authorization: 'Bearer ' + new URL(writeLink).hash.slice(1) },
    data: { key: randomUUID(), doc: before.doc, baseVersion: fresh.version, baseInstanceId: fresh.instanceId },
  })
  assert.equal(stale.status(), 404)
  assert.deepEqual(await snapshot(), fresh)
  assert.equal((await phone.context().cookies()).length, 0)
  assert.deepEqual(problems, [])
  console.log('PASS 关闭分享后新旧访客都无法继续操作，全程无需登录或调用私人接口')
} catch (error) {
  // Playwright navigation diagnostics may contain the full fragment.
  throw new Error(String(error.stack || error).replace(/[A-Za-z0-9_-]{43,}/g, '[redacted]'))
} finally {
  await browser.close()
}
