// Run after npm run build. All requests are intercepted, including backup actions.
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

const root = new URL('../../dist/', import.meta.url)
const recent = '2026-01-02T04-45-53-111Z-1234abcd'
const earlier = '2026-01-01T03-10-00-100Z-ecc44112'
const backup = { id: earlier, assets: 2, bytes: 24007, automatic: true, createdAt: '2026-01-01T03:10:00Z' }
const items = [backup]
let policy = { enabled: false, time: '03:00', timeZone: 'Asia/Shanghai', keepDays: 7 }
let last = null
let failed = true, lists = 0
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
})
try {
  const page = await browser.newPage({ baseURL: 'http://127.0.0.1', serviceWorkers: 'block', locale: 'zh-CN' })
  page.setDefaultTimeout(5000)
  await page.route('**/*', async route => {
    const req = route.request()
    const path = new URL(req.url()).pathname
    if (path === '/api/me') return route.fulfill({ json: { id: 'test', username: 'test' } })
    if (path === '/api/pages') return route.fulfill({ json: [] })
    if (path === '/api/backups/status') return route.fulfill({ json: { last } })
    if (path === '/api/backups') {
      if (req.method() === 'GET') {
        lists++
        return route.fulfill({ json: { policy, items, last } })
      }
      if (req.method() === 'PUT') {
        policy = req.postDataJSON()
        return route.fulfill({ json: policy })
      }
      if (req.method() === 'POST') {
        const at = '2026-01-02T04:45:53Z'
        if (failed) {
          last = { ok: false, at, message: '磁盘空间不足' }
          return route.fulfill({ status: 500, json: { message: last.message } })
        }
        last = { ok: true, at, message: '备份成功', id: recent }
        items.unshift({ ...backup, id: recent, automatic: false, createdAt: at })
        return route.fulfill({ json: { id: recent } })
      }
    }
    if (path === '/api/backups/' + earlier + '/verify' && req.method() === 'POST') {
      if (failed) return route.fulfill({ status: 422, json: { message: '备份已损坏' } })
      return route.fulfill({ json: backup })
    }
    if (path.startsWith('/api/')) return route.fulfill({ status: 404, json: {} })
    const file = new URL(path === '/' ? 'index.html' : '.' + path, root)
    if (!file.href.startsWith(root.href)) return route.abort()
    await route.fulfill({ path: fileURLToPath(file) }).catch(() => route.abort())
  })

  const button = name => page.getByRole('button', { name, exact: true })
  const fits = async () => assert.ok(await page.getByRole('dialog').evaluate(el => el.scrollWidth <= el.clientWidth))
  await page.goto('/')
  await button('设置').click()
  await button('备份与恢复').click()
  const toggle = page.getByRole('checkbox', { name: '自动备份' })
  assert.equal(await toggle.isChecked(), false)
  await toggle.check()
  await page.getByLabel('每日时间').fill('09:35')
  await page.getByLabel('时区').fill('Invalid/Timezone')
  assert.ok(await button('保存计划').isDisabled())
  await page.getByLabel('时区').fill('UTC')
  await page.getByLabel('保留天数').fill('366')
  assert.ok(await button('保存计划').isDisabled())
  await page.getByLabel('保留天数').fill('3')
  await button('保存计划').click()
  await button('确认保存').waitFor()
  assert.equal(policy.enabled, false)
  await button('确认保存').click()
  await page.getByText(/备份计划已保存/).waitFor()
  assert.deepEqual(policy, { enabled: true, time: '09:35', timeZone: 'UTC', keepDays: 3 })

  last = { ok: false, running: true, at: '2026-01-02T04:43:00Z', message: '备份进行中' }
  await button('刷新列表').click()
  await page.getByText('备份进行中', { exact: true }).waitFor()
  assert.ok(await button('立即备份').isDisabled())
  assert.equal(await page.getByText('上次备份失败').count(), 0)
  const initialLists = lists
  await page.waitForResponse('**/api/backups/status', { timeout: 9000 })
  assert.equal(lists, initialLists)
  last = { ok: false, running: false, at: '2026-01-02T04:44:00Z', message: '备份中断，请手动补做。' }
  await page.getByText(/备份中断，请手动补做/).waitFor({ timeout: 12000 })
  assert.ok(await button('立即备份').isEnabled())
  assert.equal(lists, initialLists + 1)
  console.log('PASS 备份运行中禁用重复操作，任务中断后面板自动刷新并允许补做')

  await button('立即备份').click()
  await page.getByText(/上次备份失败/).waitFor()
  const alert = page.locator('.ws-backup-notice[role=alert]')
  await alert.getByText(/磁盘空间不足/).waitFor()
  await button('校验备份 ' + earlier).click()
  await page.getByRole('alert').filter({ hasText: '备份已损坏' }).waitFor()
  failed = false
  await button('立即备份').click()
  await button('校验备份 ' + recent).waitFor()
  await alert.waitFor({ state: 'detached' })
  await page.setViewportSize({ width: 320, height: 640 })
  await button('校验备份 ' + earlier).click()
  await page.getByRole('status').filter({ hasText: '校验通过' }).waitFor()
  await fits()
  await button('恢复指引 ' + earlier).click()
  await button('复制恢复命令').waitFor()
  await fits()
  const [copy, restore] = await page.getByRole('dialog').locator('pre').allTextContents()
  assert.ok(copy.includes('app:/backups/' + earlier))
  assert.ok(restore.includes('thinkflow restore ' + earlier))
  assert.ok(!restore.includes(recent))
  assert.equal(restore.match(/docker compose -p thinkflow-restore-/g)?.length, 3)
  assert.ok(restore.includes('backup-export:/backups:ro'))
  assert.doesNotMatch(restore, /export | -e /)
  await button('返回备份列表').click()
  assert.ok(await toggle.isChecked())
  console.log('PASS 备份计划确认、手动备份与校验重试、窄屏恢复指引')

  // A success receipt must not acknowledge a failure.
  last = { ok: false, at: '2026-01-02T05:00:00Z', message: '备份目录不可写' }
  await page.evaluate(at => localStorage.setItem('thinkflow.lastBackupNotice', at), last.at)
  await page.reload()
  await alert.getByText(/备份目录不可写/).waitFor()
  await page.reload()
  await alert.waitFor()
  await button('关闭备份通知').click()
  await alert.waitFor({ state: 'detached' })
  last = { ok: false, at: '2026-01-02T05:01:00Z', message: '附件缺失' }
  await page.reload()
  await alert.getByText(/附件缺失/).waitFor()
  console.log('PASS 成功通知不掩盖失败，关闭后新的备份失败仍会显示')
} finally {
  await browser.close()
}
