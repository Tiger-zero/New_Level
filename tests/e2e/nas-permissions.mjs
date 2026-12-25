// Exercise a NAS owner with a different primary group on disposable bind mounts.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { downCompose, runCompose, writeTestCompose } from './compose-helper.mjs'

const project = 'thinkflow-owner-' + randomUUID()
const dir = await mkdtemp(join(resolve(process.env.E2E_NAS_TMPDIR || tmpdir()), project + '-'))
const compose = (...args) => runCompose(dir, project, args)
const start = (...args) => compose('up', '-d', '--no-build', '--pull', 'never', '--wait', '--wait-timeout', '180', ...args)
const inspect = (...args) => compose('exec', '-T', '--user', '1026:100', 'app', ...args)
const cli = (...args) => compose('exec', '-T', 'app', 'thinkflow', ...args)

async function checkSite() {
  assert.deepEqual(compose('ps', '--all', '--services').split('\n').sort(), ['app', 'postgres'])
  const status = inspect('cat', '/proc/1/status')
  assert.match(status, /^Uid:\s+1026\s+1026\s+1026\s+1026$/m)
  assert.match(status, /^Gid:\s+100\s+100\s+100\s+100$/m)
  assert.match(status, /^Groups:[ \t]+1000[ \t]*$/m)
  assert.match(status, /^CapEff:\s+0+$/m)
  assert.match(status, /^NoNewPrivs:\s+1$/m)
  assert.equal(inspect('stat', '-c', '%u:%g %a', '/data/assets', '/backups'), '1026:100 700\n1026:100 700')
  const base = 'http://' + compose('port', 'app', '8080')
  const health = await fetch(base + '/api/health')
  assert.equal((await health.json()).status, 'ok')
  return base
}

try {
  await writeTestCompose(dir, { bind: true })
  const file = join(dir, 'docker-compose.yml')
  const yaml = await readFile(file, 'utf8')
  await writeFile(file, yaml.replace(/PUID: "1000"/, 'PUID: "1026"').replace(/PGID: "1000"/, 'PGID: "100"'))
  start('postgres')
  // Check the diagnostic itself, not the echoed command line that also contains PUID.
  for (const uid of [0, 999]) {
    assert.throws(() => compose('run', '--rm', '--no-deps', '--pull', 'never', '-T', '-e', 'PUID=' + uid,
      'app', 'thinkflow', 'init', 'invalid'), error => /PUID/.test(error.stderr + error.stdout))
  }
  console.log('PASS 拒绝使用 root 和数据库账号的 UID')

  start()
  const base = await checkSite()
  const user = { username: 'writer', password: randomUUID() }
  runCompose(dir, project, ['exec', '-T', 'app', 'thinkflow', 'init', user.username], user.password + '\n')
  const login = await fetch(base + '/api/login', {
    method: 'POST', headers: { origin: base, 'content-type': 'application/json' }, body: JSON.stringify(user),
  })
  assert.equal((await login.json()).username, user.username)
  inspect('touch', '/data/assets/keep')
  const id = cli('backup')
  assert.match(id, /^[0-9TZa-f-]+$/)
  assert.equal(inspect('stat', '-c', '%u:%g', '/backups/' + id + '/manifest.json'), '1026:100')
  assert.match(cli('verify', id), /已校验/)
  const before = compose('ps', '-q', 'app')
  start('--no-deps', '--force-recreate', 'app')
  assert.notEqual(compose('ps', '-q', 'app'), before)
  await checkSite()
  inspect('test', '-f', '/data/assets/keep')
  assert.match(cli('verify', id), /已校验/)
  console.log('PASS 自定义 1026:100、凭据附加组、网页登录、备份校验及重建后读回')
} finally {
  downCompose(dir, project)
  // Only reclaim this test's private directory, including PostgreSQL's 0700 data.
  execFileSync('docker', ['run', '--rm', '--pull', 'never', '--network', 'none', '--entrypoint', 'chown',
    '--mount', 'type=bind,source=' + dir + ',target=/drill', process.env.THINKFLOW_POSTGRES_IMAGE || 'localhost/thinkflow:postgres-18.7',
    '-Rh', '--reference=/drill', '/drill'])
  await rm(dir, { recursive: true, force: true })
}
