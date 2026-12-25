// Local images only. Set E2E_WAIT_RETENTION=1 to wait for the first scheduled cleanup.
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { downCompose, runCompose, setupCode, writeTestCompose } from './compose-helper.mjs'

const project = 'thinkflow-nas-' + randomUUID()
const dir = await mkdtemp(join(tmpdir(), project + '-'))
const compose = (...args) => runCompose(dir, project, args)
const start = (...extra) => compose('up', '-d', '--no-build', '--pull', 'never', '--wait', '--wait-timeout', '180', ...extra)
const address = () => 'http://' + compose('port', 'app', '8080')
const readCode = () => setupCode(compose('logs', '--no-color', 'app'))
let browser
try {
  await writeTestCompose(dir)
  start()
  let origin = address()
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  })
  const page = await browser.newPage({ viewport: { width: 1366, height: 850 }, locale: 'zh-CN' })
  page.setDefaultTimeout(12000)
  const button = name => page.getByRole('button', { name, exact: true })
  async function shot(name) {
    if (!process.env.E2E_SCREENSHOTS) return
    await mkdir(process.env.E2E_SCREENSHOTS, {recursive: true})
    await page.screenshot({ path: join(process.env.E2E_SCREENSHOTS, name + '.png'), animations: 'disabled' })
  }
  async function api(route, method = 'GET', data) {
    const res = await page.request.fetch(origin + '/api/' + route, { method, data, headers: { origin } })
    assert(res.ok(), method + ' ' + route + ' HTTP ' + res.status())
    return res.json()
  }
  async function clickAndRead(label, route, method) {
    const [result] = await Promise.all([
      page.waitForResponse(r => r.url() === origin + '/api/' + route && r.request().method() === method),
      button(label).click(),
    ])
    assert(result.ok(), label + ' HTTP ' + result.status())
    return result.json()
  }

  assert.deepEqual(await api('setup'), { required: true })
  const token = readCode()
  assert(token, '缺少自动生成的初始化码')
  const password = randomBytes(18).toString('hex')
  const username = 'admin'
  const setup = code => page.request.post(origin + '/api/setup', {
    headers: { origin }, data: { username, password, token: code },
  })
  assert.equal((await setup('invalid')).status(), 403)
  await page.goto(origin)
  await button('创建管理员').waitFor()
  await shot('01-setup')
  for (const [name, value] of [['初始化码', token], ['账号', username], ['密码', password], ['确认密码', password]]) {
    await page.getByLabel(name, {exact: true}).fill(value).catch(() => { throw Error('无法填写' + name) })
  }
  await button('创建管理员').click()
  await page.locator('.ws-sidebar').waitFor()
  assert.deepEqual(await api('setup'), { required: false })
  assert.equal((await setup(token)).status(), 409)
  const account = await api('me')
  assert.equal(account.username, username)
  console.log('PASS 单文件启动、错误码拒绝、网页初始化、自动登录、一次性初始化码失效')

  const initial = await api('retention')
  assert.equal(initial.enabled, false)
  assert.equal(initial.fullHours, 24)
  assert.equal(initial.hourlyDays, 30)
  const block = randomUUID()
  const doc = n => ({ type: 'doc', content: [
    { type: 'paragraph', attrs: { id: block }, content: [{ type: 'text', text: '修订记录 ' + n }] },
  ] })
  const { id, instanceId: baseInstanceId } = await api('pages', 'POST', { title: '装配手册', doc: doc(1) })
  const route = 'pages/' + id
  const history = () => api(route + '/history')
  const versions = async () => (await history()).map(item => item.version)
  for (let n = 2; n <= 8; n++) {
    await api(route + '/content', 'PUT', { key: randomUUID(), baseVersion: n - 1, baseInstanceId, doc: doc(n) })
  }
  // This isolated database contains only the test page. Avoid clock-boundary dependent buckets.
  compose('exec', '-T', 'postgres', 'psql', '-v', 'ON_ERROR_STOP=1', '-U', 'longdoc', '-d', 'longdoc', '-c', `
    SET TIME ZONE 'UTC';
    UPDATE page_versions SET created_at = CASE
      WHEN version <= 3 THEN date_trunc('day', now()) - interval '40 days' + version * interval '1 hour'
      WHEN version <= 5 THEN date_trunc('hour', now()) - interval '3 days' + version * interval '1 minute'
      ELSE date_trunc('hour', now()) - interval '12 hours' + version * interval '1 minute'
    END WHERE version < 8;`)
  await page.goto(origin + '/p/' + id)
  await page.locator('.tiptap').getByText('修订记录 8', {exact: true}).waitFor()
  await button('版本历史').click()
  await clickAndRead('标记 v2 为重要版本', route + '/history/2', 'PATCH')
  await button('取消 v2 的重要标记').waitFor()
  assert((await history()).find(v => v.version === 2).pinned)
  await shot('02-history')
  await button('关闭').click()
  await button('设置').click()
  await button('历史版本保留').click()
  const impact = await clickAndRead('预览清理', 'retention/preview', 'POST')
  assert.equal(impact.count, 2)
  assert(impact.bytes > 0)
  await button('立即清理').waitFor()
  await shot('03-retention')
  await button('立即清理').click()
  assert.deepEqual(await versions(), [8, 7, 6, 5, 4, 3, 2, 1])
  const cleaned = await clickAndRead('确认清理', 'retention/run', 'POST')
  assert.equal(cleaned.count, 2)
  assert.deepEqual(await versions(), [8, 7, 6, 5, 3, 2])
  assert.deepEqual((await api(route + '/history/2')).doc, doc(2))
  console.log('PASS 重要版本标记、预览无副作用、二次确认、按小时和按天保留')

  await page.getByLabel('完整保留小时数').fill('6')
  await page.getByRole('checkbox', { name: '自动清理' }).check()
  for (const body of ['<html>proxy error</html>', '{}']) {
    await page.route('**/api/retention/preview', route => route.fulfill({ status: 200, body }), {times: 1})
    await button('预览清理').click()
    await page.getByText('未收到完整结果，请检查连接后重试。').waitFor()
    assert.equal(await button('确认开启自动清理').count(), 0)
  }
  console.log('PASS 预览响应损坏时禁止开启自动清理')
  assert.equal((await clickAndRead('预览清理', 'retention/preview', 'POST')).count, 1)
  assert.equal((await api('retention')).enabled, false)
  await clickAndRead('确认开启自动清理', 'retention', 'PUT')
  const before = compose('ps', '-q', 'app')
  await page.goto('about:blank')
  start('--no-deps', '--force-recreate', 'app')
  assert.notEqual(compose('ps', '-q', 'app'), before)
  origin = address() // Browser cookies follow the host even if Docker reassigns the port.
  assert(!readCode(), '重建容器不应为已初始化的工作区再次生成初始化码')
  assert.deepEqual(await api('setup'), { required: false })
  assert.deepEqual(await api('me'), account)
  const policy = await api('retention')
  assert.equal(policy.enabled, true)
  assert.equal(policy.fullHours, 6)
  assert((await history()).find(v => v.version === 2).pinned)
  assert.deepEqual((await api(route)).doc, doc(8))
  console.log('PASS 容器重建后保留登录会话、初始化状态、自动清理规则、标记和正文')
  if (process.env.E2E_WAIT_RETENTION === '1') {
    const deadline = Date.now() + 85000
    while ((await versions()).includes(6) && Date.now() < deadline)
      await new Promise(resolve => setTimeout(resolve, 1000))
    assert.deepEqual(await versions(), [8, 7, 5, 3, 2])
    console.log('PASS 后台自动清理按新规则执行')
  }
  const restored = await api(route + '/history/2/restore', 'POST', { baseVersion: 8, baseInstanceId, key: randomUUID() })
  assert.equal(restored.version, 9)
  assert.deepEqual((await api(route)).doc, doc(2))
  assert.deepEqual((await api(route + '/history/8')).doc, doc(8))
  console.log('PASS 清理后可将受保护历史版本恢复为新版本')

  // A laptop loses a successful save response, then comes online after a
  // newer revision has replaced that snapshot in its hourly bucket.
  await page.goto(origin + '/p/' + id)
  await page.locator('.tiptap').getByText('修订记录 2', {exact: true}).click()
  await page.route('**/api/' + route + '/content', async request => {
    const response = await request.fetch()
    assert.equal((await response.json()).version, 10)
    await request.abort('failed')
  }, {times: 1})
  await page.keyboard.press('End')
  await page.keyboard.insertText('，本机待确认的修订')
  await button('重试保存').waitFor()
  await api(route + '/content', 'PUT', {key: randomUUID(), baseVersion: 10, baseInstanceId, doc: doc(11)})
  compose('exec', '-T', 'postgres', 'psql', '-v', 'ON_ERROR_STOP=1', '-U', 'longdoc', '-d', 'longdoc', '-c', `
    UPDATE page_versions SET created_at = date_trunc('hour', now()) - interval '2 days' + version * interval '1 minute'
    WHERE version IN (10,11);`)
  assert.ok((await api('retention/run', 'POST', { confirm: true })).count >= 1)
  await button('重试保存').click()
  await button('将草稿另存为新页').waitFor()
  assert.match(await page.locator('.tiptap').innerText(), /本机待确认的修订/)
  assert.equal((await api(route)).version, 11)
  assert(!(await versions()).includes(10))
  console.log('PASS 延迟重试已清理的保存时保留本机草稿，不覆盖服务器新版')
} finally {
  await browser?.close().catch(() => {})
  try { downCompose(dir, project) }
  finally { await rm(dir, { recursive: true, force: true }) }
}
