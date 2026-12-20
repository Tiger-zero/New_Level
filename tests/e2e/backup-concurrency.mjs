// A real pg_dump runs inside the production app image. Hold only the test
// cluster's assets table so the maintenance window lasts until the reads finish.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { downCompose, runCompose, writeTestCompose } from './compose-helper.mjs'

const project = 'jiance-concurrent-' + randomUUID()
const dir = await mkdtemp(join(tmpdir(), project + '-'))
const compose = (...args) => runCompose(dir, project, args)
const psql = ['psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-U', 'longdoc', '-d', 'longdoc']
const locks = where => Number(compose('exec', '-T', 'postgres', ...psql, '-c',
  'SELECT count(*) FROM pg_locks WHERE database=(SELECT oid FROM pg_database WHERE datname=current_database()) AND ' + where))
async function waitForLock(where, min = 1) {
  const deadline = Date.now() + 15000
  do {
    const count = locks(where)
    if (count >= min) return count
    await delay(100)
  } while (Date.now() < deadline)
  assert.fail('未观测到预期锁 ' + where)
}

try {
  await writeTestCompose(dir)
  compose('up', '-d', '--no-build', '--pull', 'never', '--wait', '--wait-timeout', '180')
  const base = 'http://' + compose('port', 'app', '8080') + '/api/'
  const user = { username: 'writer', password: randomUUID() }
  runCompose(dir, project, ['exec', '-T', 'app', 'node', 'server/cli.mjs', 'init', user.username], user.password + '\n')
  let cookie = ''
  async function api(path, method = 'GET', body, timeout = 60000) {
    const response = await fetch(base + path, {
      method, body: JSON.stringify(body), signal: AbortSignal.timeout(timeout),
      headers: { cookie, ...(body && { 'content-type': 'application/json' }) },
    })
    assert.ok(response.ok, method + ' ' + path + ' HTTP ' + response.status)
    if (path === 'login') cookie = response.headers.getSetCookie()[0].split(';')[0]
    return response.json()
  }
  await api('login', 'POST', user)
  const doc = text => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] })
  const { id, instanceId } = await api('pages', 'POST', { title: '并发读取', doc: doc('备份前') })
  const path = 'pages/' + id
  const table = "locktype='relation' AND relation='assets'::regclass"
  const waiting = "locktype='advisory' AND objid=792614 AND mode='ShareLock' AND NOT granted"
  const blocker = spawn('docker', ['exec', '-i', compose('ps', '-q', 'postgres'), ...psql], {
    stdio: ['pipe', 'ignore', 'inherit'],
  })
  const closed = once(blocker, 'close')
  const requests = []
  let failure, results
  // Observe early HTTP failures immediately so the lock and project can still
  // be released before the test reports a regression.
  const enqueue = (...args) => requests.push(api(...args).catch(err => { failure ??= err }))
  try {
    blocker.stdin.write("BEGIN; SET LOCAL idle_in_transaction_session_timeout='60s'; LOCK TABLE assets IN ACCESS EXCLUSIVE MODE;\n")
    await waitForLock(table + " AND mode='AccessExclusiveLock' AND granted")
    enqueue('backups', 'POST')
    await waitForLock(table + " AND mode='AccessShareLock' AND NOT granted")
    enqueue(path + '/content', 'PUT', {
      baseVersion: 1, baseInstanceId: instanceId, key: randomUUID(), doc: doc('备份后'),
    })
    for (let i = 1; i < 16; i++) enqueue('pages', 'POST', { title: '排队写入 ' + i })
    await waitForLock(waiting, 8)
    const [page, health] = await Promise.all([api(path, 'GET', undefined, 5000), api('health', 'GET', undefined, 5000)])
    assert.equal(page.version, 1)
    assert.equal(page.doc.content[0].content[0].text, '备份前')
    assert.equal(health.status, 'ok')
    assert.equal(locks(waiting), 8)
    console.log('PASS 真实备份持锁、16 个写请求积压时，页面读取和健康检查均在解锁前完成')
  } finally {
    blocker.stdin.end('ROLLBACK;\n')
    await closed
    results = await Promise.all(requests)
  }
  if (failure) throw failure
  const [backup, saved] = results
  await api('backups/' + backup.id + '/verify', 'POST')
  assert.equal(saved.version, 2)
  assert.equal((await api(path)).doc.content[0].content[0].text, '备份后')
  assert.equal((await api('pages')).length, 16)
  console.log('PASS 解锁后备份校验成功，所有写入均已提交')
} finally {
  try { downCompose(dir, project) }
  finally { await rm(dir, { recursive: true, force: true }) }
}
