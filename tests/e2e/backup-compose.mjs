// Local Docker daemon and images only. Two independent NAS roots, one disposable drill.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright-core'
import { diagram } from './manual.mjs'
import { downCompose, psqlArgs, runCompose, setupCode, writeTestCompose } from './compose-helper.mjs'

const backupTrigger = process.env.E2E_BACKUP_TRIGGER ?? 'timer'
assert(['timer', 'cli'].includes(backupTrigger), 'E2E_BACKUP_TRIGGER 仅支持 timer 或 cli')
const prefix = 'thinkflow-drill-' + randomUUID()
const dir = await mkdtemp(join(resolve(process.env.E2E_NAS_TMPDIR || tmpdir()), prefix + '-'))
const source = 'source', target = 'target'
const credentials = { username: 'admin', password: randomBytes(18).toString('hex') }
function compose(site, ...args) {
  return runCompose(join(dir, site), prefix + '-' + site, args)
}
const run = (site, ...args) => compose(site, 'run', '--rm', '--no-deps', '-T', '--pull', 'never', ...args)
const up = (site, ...services) => compose(site, 'up', '-d', '--no-build', '--pull', 'never', '--wait', '--wait-timeout', '180', ...services)
const asApp = ['--user', '1000:1000']
const utility = (site, ...args) => compose(site, 'exec', '-T', ...asApp, 'app', ...args)
const exec = (...args) => utility(source, ...args)
const verify = id => compose(source, 'exec', '-T', 'app', 'thinkflow', 'verify', id)
const restore = id => run(target, '-v', join(dir, source, 'data/app/backups') + ':/backups:ro',
  'app', 'thinkflow', 'restore', id)

// docker exec starts a new process. Inspect the actual Go process after bootstrap.
function checkProcess(status) {
  assert.match(status, /^Name:\s+thinkflow$/m)
  for (const field of ['Uid', 'Gid']) {
    const ids = status.split('\n').find(line => line.startsWith(field + ':'))
    assert.deepEqual(ids.trim().split(/\s+/).slice(1), ['1000', '1000', '1000', '1000'], field)
  }
  assert.match(status, /^Groups:[ \t]*$/m)
  assert.match(status, /^CapEff:\s+0+$/m)
  assert.match(status, /^NoNewPrivs:\s+1$/m)
}
function checkSite(site) {
  assert.deepEqual(compose(site, 'ps', '--all', '--services').split('\n').sort(), ['app', 'collaboration', 'postgres'])
  checkProcess(utility(site, 'cat', '/proc/1/status'))
  const modes = utility(site, 'stat', '-c', '%u:%g %a', '/data/assets', '/backups')
  assert.equal(modes, '1000:1000 700\n1000:1000 700')
  utility(site, 'sh', '-ec', 'test -n "$DB_PASSWORD" && test -z "${POSTGRES_PASSWORD+x}" && test ! -e /run/doc-auth')
}

async function api(page, route, method = 'GET', data) {
  const result = await page.request.fetch('/api/' + route, { method, data })
  assert(result.ok(), method + ' ' + route + ' HTTP ' + result.status())
  return result.json()
}
async function screenshot(page, name) {
  if (!process.env.E2E_SCREENSHOTS) return
  await mkdir(process.env.E2E_SCREENSHOTS, { recursive: true })
  await page.screenshot({ path: join(process.env.E2E_SCREENSHOTS, name + '.png'), animations: 'disabled' })
}
let browser
async function login(site) {
  const baseURL = 'http://' + compose(site, 'port', 'app', '8080')
  const context = await browser.newContext({ baseURL, viewport: { width: 1366, height: 850 }, locale: 'zh-CN' })
  const page = await context.newPage()
  page.setDefaultTimeout(15000)
  assert.equal((await page.request.get('/api/backups')).status(), 401)
  if (site === source) {
    const token = setupCode(compose(site, 'logs', '--no-color', 'app'))
    assert(token, '缺少自动生成的初始化码')
    await api(page, 'setup', 'POST', { ...credentials, token })
  }
  assert.deepEqual(await api(page, 'setup'), { required: false })
  await api(page, 'login', 'POST', credentials)
  return page
}

try {
  for (const site of [source, target]) await writeTestCompose(join(dir, site), prefix + '-' + site, { bind: true })
  up(source)
  const storage = compose(source, 'exec', '-T', 'postgres', 'psql', '-XwAt', '-U', 'postgres', '-d', 'postgres', '-c',
    "SELECT current_setting('server_version_num'), current_setting('data_directory')")
  assert.equal(storage, '180007|/var/lib/postgresql/18/docker')
  assert.equal((await stat(join(dir, source, 'data/pgdata/18/docker'))).isDirectory(), true)
  checkSite(source)
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  })
  const page = await login(source)
  async function checkFailureNotice() {
    const alert = tab => tab.locator('.ws-backup-notice[role=alert]')
    await alert(page).waitFor()
    const other = await page.context().newPage()
    try {
      await other.goto(page.url())
      await alert(other).waitFor()
      await other.reload()
      await alert(other).waitFor()
      await other.getByRole('button', { name: '关闭备份通知' }).click()
      await alert(other).waitFor({ state: 'detached' })
      await alert(page).waitFor({ state: 'detached' })
      const [status] = await Promise.all([other.waitForResponse('**/api/backups/status'), other.reload()])
      assert.equal((await status.json()).last.ok, false)
      await other.locator('.ws-document .tiptap').waitFor()
      assert.equal(await alert(other).count(), 0)
      console.log('PASS 手动备份失败通知刷新后保留，主动关闭同步到另一标签页，再次刷新不重现')
    } finally {
      await other.close()
      await page.bringToFront()
    }
  }
  async function checkSuccessNotice() {
    const other = await browser.newPage({storageState:{cookies:await page.context().cookies(),origins:[]}})
    try {
      await other.goto(page.url())
      await other.locator('.ws-backup-notice[role=status]').waitFor({timeout:15000})
      await other.getByRole('button',{name:'关闭备份通知'}).click()
    } finally {
      await other.close()
      await page.bringToFront()
    }
  }
  const account = await api(page, 'me')
  const status = () => api(page, 'backups')
  const defaults = { enabled: false, time: '03:00', timeZone: 'Asia/Shanghai', keepDays: 7 }
  assert.deepEqual(await status(), { policy: defaults, last: null, items: [] })
  for (const bad of [{ time: '24:00' }, { timeZone: 'Invalid/Zone' }, { keepDays: 0 }, { keepDays: 366 }]) {
    const response = await page.request.put('/api/backups', { data: { ...defaults, ...bad } })
    assert.equal(response.status(), 400)
  }

  const image = diagram(1)
  const hash = createHash('sha256').update(image).digest('hex')
  const blob = hash.slice(0, 2) + '/' + hash.slice(2)
  const upload = await page.request.post('/api/assets', {
    multipart: { file: { name: '配图.png', mimeType: 'image/png', buffer: image } },
  })
  assert(upload.ok())
  const { id: assetId } = await upload.json()
  const { id, instanceId: baseInstanceId } = await api(page, 'pages', 'POST', { title: '装配手册' })
  const route = 'pages/' + id
  const doc = { type: 'doc', content: [
    { type: 'paragraph', attrs: { id: randomUUID() }, content: [{ type: 'text', text: '检查风机安装位置' }] },
    { type: 'image', attrs: { id: randomUUID(), src: '/api/assets/' + assetId, assetId, alt: '配图' } },
  ] }
  await api(page, route + '/content', 'PUT', { baseVersion: 1, baseInstanceId, key: randomUUID(), doc })
  await api(page, route + '/history/1', 'PATCH', { pinned: true })
  const original = await api(page, route)
  const history = await api(page, route + '/history')
  assert.deepEqual(history.map(v => [v.version, v.pinned]), [[2, false], [1, true]])

  const button = name => page.getByRole('button', { name, exact: true })
  async function click(label, method, path, expected = 200) {
    const [result] = await Promise.all([
      page.waitForResponse(r => new URL(r.url()).pathname === path && r.request().method() === method),
      button(label).click(),
    ])
    assert.equal(result.status(), expected, label + ' HTTP ' + result.status())
    return result.json()
  }
  await page.goto('/p/' + id)
  await button('设置').click()
  await button('备份与恢复').click()
  const { id: manual } = await click('立即备份', 'POST', '/api/backups')
  assert.match(manual, /^[0-9TZa-f-]+$/)
  const manifest = JSON.parse(exec('cat', '/backups/' + manual + '/manifest.json'))
  assert.equal(manifest.postgresVersionNum, 180007)
  const first = await status()
  assert.equal(first.items.length, 1)
  const [item] = first.items
  assert.equal(item.id, manual)
  assert.equal(item.automatic, false)
  assert.equal(item.assets, 1)
  assert(item.bytes > image.length)
  assert(first.last.ok && first.last.id === manual)
  for (const name of ['pgdata', 'app/assets', 'app/backups']) assert((await stat(join(dir, source, 'data', name))).isDirectory())
  await assert.rejects(stat(join(dir, source, 'data/db-auth')), { code: 'ENOENT' })
  assert.deepEqual(await click('校验备份 ' + manual, 'POST', '/api/backups/' + manual + '/verify'),
    { id: manual, assets: 1, bytes: item.bytes })
  await page.getByRole('status').filter({ hasText: '校验通过' }).waitFor()
  assert(verify(manual).includes(manual))
  await screenshot(page, '04-backup')
  await button('恢复指引 ' + manual).click()
  await page.locator('code').filter({ hasText: 'thinkflow restore ' + manual }).waitFor()
  await screenshot(page, '05-restore')
  await button('返回备份列表').click()
  console.log('PASS NAS 单文件自动准备三个本地目录、非特权账号运行、手动备份、列表、网页和 CLI 校验')

  // Change a byte without changing size. Corrupt only this drill's backup copy.
  const copy = '/backups/' + manual + '/assets/' + blob
  assert.notEqual(image[0], 0)
  exec('dd', 'if=/dev/zero', 'of=' + copy, 'bs=1', 'count=1', 'conv=notrunc', 'status=none')
  await click('校验备份 ' + manual, 'POST', '/api/backups/' + manual + '/verify', 422)
  await page.getByRole('dialog').getByRole('alert').waitFor()
  assert.throws(() => verify(manual), /附件|校验/)
  const live = '/data/assets/' + blob
  exec('mv', live, live + '.missing')
  try {
    await click('立即备份', 'POST', '/api/backups', 500)
    await page.getByText('上次备份失败', { exact: true }).waitFor()
    const failed = await status()
    assert.equal(failed.last.ok, false)
    assert.match(failed.last.message, /备份失败/)
    assert.deepEqual(failed.items.map(v => v.id), [manual])
    await checkFailureNotice()
  } finally { exec('mv', live + '.missing', live) }
  console.log('PASS 同大小附件损坏被检出，源附件缺失时记录失败且不发布残缺备份')

  // Midnight is already due in Shanghai. By default exercise the real minute timer.
  const policy = { enabled: true, time: '00:00', timeZone: 'Asia/Shanghai', keepDays: 2 }
  await page.getByRole('checkbox', { name: '自动备份' }).check()
  await page.getByLabel('每日时间').fill(policy.time)
  await page.getByLabel('保留天数').fill(String(policy.keepDays))
  assert.deepEqual(await click('保存计划', 'PUT', '/api/backups'), policy)
  // The CLI runs the same due check as the timer. An empty ID is possible if
  // the timer won the claim, but exactly one automatic backup must still succeed.
  const runDue = () => exec('timeout', '-k', '5s', '30s', 'thinkflow', 'backup-due')
  const cliId = backupTrigger === 'cli' ? runDue() : null
  const waitSeconds = backupTrigger === 'cli' ? 10 : 90
  const deadline = Date.now() + waitSeconds * 1000
  let result = await status()
  while (!result.items.some(v => v.automatic && v.id === result.last?.id) && Date.now() < deadline) {
    await delay(1500)
    result = await status()
  }
  const scheduled = result.items.find(v => v.automatic && v.id === result.last?.id)
  assert(scheduled, `${backupTrigger} 触发后 ${waitSeconds} 秒内未生成定时备份`)
  assert.equal(result.items.filter(v => v.automatic).length, 1)
  if (cliId) assert.equal(scheduled.id, cliId)
  if (backupTrigger === 'cli') assert.equal(runDue(), '', '同一到期计划不可重复执行')
  assert(result.items.some(v => v.id === manual))
  assert(result.last.ok && result.last.id === scheduled.id)
  assert.deepEqual(result.policy, policy)
  assert.equal((await api(page, 'backups/' + scheduled.id + '/verify', 'POST')).assets, 1)
  await checkSuccessNotice()
  await button('刷新列表').click()
  await button('校验备份 ' + scheduled.id).waitFor()
  await page.getByText('上次备份成功', { exact: true }).waitFor()
  await screenshot(page, '06-schedule')
  console.log(`PASS 到期计划自动执行（${backupTrigger}）、成功状态更新、保留手动备份`)

  up(target, 'postgres')
  assert.throws(() => restore(manual), /附件|校验/)
  run(target, ...asApp, 'app', 'touch', '/data/assets/keep')
  assert.throws(() => restore(scheduled.id), /附件目录非空/)
  run(target, ...asApp, 'app', 'rm', '/data/assets/keep')
  restore(scheduled.id)
  assert.throws(() => restore(scheduled.id), /数据库非空/)
  up(target)
  checkSite(target)
  assert.equal((await page.request.get('http://' + compose(target, 'port', 'app', '8080') + '/api/me')).status(), 401)
  const recovered = await login(target)
  assert.deepEqual(await api(recovered, 'me'), account)
  const snapshot = await api(recovered, route)
  assert.notEqual(snapshot.instanceId, original.instanceId)
  assert.deepEqual(snapshot, { ...original, instanceId: snapshot.instanceId })
  assert.deepEqual(await api(recovered, route + '/history'), history)
  const asset = await recovered.request.get('/api/assets/' + assetId)
  assert(asset.ok() && (await asset.body()).equals(image))
  const backups = await api(recovered, 'backups')
  assert.deepEqual(backups.policy, { ...policy, enabled: false })
  assert.deepEqual(backups.items, [])
  console.log('PASS 拒绝损坏或覆盖恢复，新卷登录、页面、重要标记和附件一致，恢复后自动备份关闭')

  // Hold pg_dump on this disposable site's assets table. Once the scheduled
  // worker has committed its claim and entered pg_dump, interrupt only that
  // one-off container. The application must reconcile the attempt on startup.
  // ctime changes even when chown or chmod writes the same value.
  const assetMetadata = () => utility(target, 'stat', '-c', '%z', '/data/assets', live)
  const beforeRestart = assetMetadata()
  compose(target, 'stop', 'app')
  const psql = psqlArgs(prefix + '-' + target)
  const sql = text => compose(target, 'exec', '-T', 'postgres', ...psql, '-c', text)
  sql("UPDATE backup_settings SET enabled=true,scheduled_time='00:00',attempted_on=NULL")
  const blocker = spawn('docker', ['exec', '-i', compose(target, 'ps', '-q', 'postgres'), ...psql], {
    stdio: ['pipe', 'ignore', 'inherit'],
  })
  const closed = once(blocker, 'close')
  async function waitLock(condition) {
    const query = `SELECT EXISTS(SELECT 1 FROM pg_locks JOIN pg_stat_activity USING(pid)
      WHERE datname=current_database() AND locktype='relation' AND relation='assets'::regclass AND ${condition})`
    const deadline = Date.now() + 30000
    while (Date.now() < deadline) {
      if (sql(query) === 't') return
      await delay(100)
    }
    assert.fail('未观测到预期的数据库锁 ' + condition)
  }
  const worker = prefix + '-scheduled-backup'
  const currentJob = 'automatic AND finished_at IS NULL AND instance_id=(SELECT instance_id FROM backup_settings)'
  let interrupted
  try {
    blocker.stdin.write("BEGIN; SET LOCAL idle_in_transaction_session_timeout='90s'; LOCK TABLE assets IN ACCESS EXCLUSIVE MODE;\n")
    await waitLock("mode='AccessExclusiveLock' AND granted")
    run(target, '-d', '--name', worker, 'app', 'thinkflow', 'backup-due')
    try {
      await waitLock("application_name='pg_dump' AND mode='AccessShareLock' AND NOT granted")
      checkProcess(execFileSync('docker', ['exec', ...asApp, worker, 'cat', '/proc/1/status'], { encoding: 'utf8' }))
      interrupted = sql('SELECT id FROM backup_runs WHERE ' + currentJob)
      assert.match(interrupted, /^[0-9TZa-f-]+$/)
    } finally {
      execFileSync('docker', ['kill', worker])
    }
    sql("SET statement_timeout='10s'; SELECT pg_advisory_xact_lock(792616)")
    assert.equal(sql('SELECT id FROM backup_runs WHERE ' + currentJob), interrupted)
  } finally {
    blocker.stdin.end('ROLLBACK;\n')
    await closed
  }
  up(target)
  checkProcess(utility(target, 'cat', '/proc/1/status'))
  assert.equal(assetMetadata(), beforeRestart, '重启时不可更改已有附件目录或文件的权限')
  // App health and scheduler startup run concurrently. Wait for the exact
  // interrupted entry before loading the UI, which checks status on mount.
  const recoveryDeadline = Date.now() + 15000
  while (sql('SELECT id FROM backup_runs WHERE ' + currentJob) && Date.now() < recoveryDeadline) await delay(150)
  assert.equal(sql(`SELECT id FROM backup_runs WHERE instance_id=(SELECT instance_id FROM backup_settings)
    AND automatic AND NOT ok AND finished_at IS NOT NULL`), interrupted)
  const address = 'http://' + compose(target, 'port', 'app', '8080')
  await recovered.goto(address + '/p/' + id)
  const alert = recovered.locator('.ws-backup-notice[role=alert]')
  await alert.getByText(/备份中断/).waitFor()
  await alert.getByRole('button', { name: '关闭备份通知' }).click()
  const action = name => recovered.getByRole('button', { name, exact: true })
  await action('设置').click()
  await action('备份与恢复').click()
  await recovered.getByText('上次备份失败', { exact: true }).waitFor()
  await action('立即备份').click()
  await recovered.getByText('上次备份成功', { exact: true }).waitFor()
  const retried = await (await recovered.request.get(address + '/api/backups')).json()
  assert.deepEqual(retried.items.map(item => [item.id, item.automatic]), [[retried.last.id, false]])
  console.log('PASS 定时导出进程中断后重启，工作区提示失败，管理员可手动补做且未重复自动执行')
} finally {
  await browser?.close().catch(() => {})
  for (const site of [target, source]) downCompose(join(dir, site), prefix + '-' + site)
  // PostgreSQL owns PGDATA (0700). Restore host ownership only inside this new temporary directory.
  execFileSync('docker', ['run', '--rm', '--pull', 'never', '--network', 'none', '--entrypoint', 'chown',
    '--mount', 'type=bind,source=' + dir + ',target=/drill', process.env.THINKFLOW_POSTGRES_IMAGE || 'localhost/thinkflow:postgres-18.7', '-Rh', '--reference=/drill', '/drill'])
  await rm(dir, { recursive: true, force: true })
}
