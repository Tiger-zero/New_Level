// Uses only a local image, an isolated network, and fresh anonymous volumes.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

const image = process.argv[2] || 'localhost/thinkflow:postgres-18.7'
const database = {
  DB_NAME: 'Test-Notebook', DB_USER: 'Writer_42',
  DB_PASSWORD: randomUUID() + "@:#/?' \\$中文", POSTGRES_PASSWORD: randomUUID() + '@:#/?$',
}
const env = { ...process.env, ...database }
const passEnv = Object.keys(database).flatMap(key => ['-e', key])
const docker = (...args) => execFileSync('docker', args, { env, encoding: 'utf8', timeout: 90000 }).trim()
const network = 'thinkflow-init-' + randomUUID()
const [type, ...probe] = JSON.parse(docker('image', 'inspect', image, '-f', '{{json .Config.Healthcheck.Test}}'))
assert.equal(type, 'CMD')

function isolated(script, ...options) {
  docker('run', '--rm', '--pull', 'never', '--network', 'none', ...passEnv, ...options, '--entrypoint', 'bash',
    image, '-euc', script)
}

const refuse = `
  refuse() {
    if timeout 10 thinkflow-postgres postgres >/tmp/blocked.log 2>&1; then exit 1; fi
    grep -q "$1" /tmp/blocked.log
  }
`

// Interrupt the real bootstrap after the first DDL statement. A later start
// must stop before docker-entrypoint.sh can skip the incomplete initialization.
isolated(`
  ${refuse}
  test "$PGDATA" = /var/lib/postgresql/18/docker
  for key in DB_NAME DB_USER DB_PASSWORD POSTGRES_PASSWORD; do
    ( unset "$key"; refuse "$key" )
    ( export "$key="; refuse "$key" )
  done
  DB_NAME='foo/bar' refuse DB_NAME
  DB_USER='postgres' refuse DB_USER
  DB_USER='pg_read_all_data' refuse DB_USER
  DB_USER='user;drop' refuse DB_USER
  DB_NAME='template0' refuse DB_NAME
  POSTGRES_PASSWORD="$DB_PASSWORD" refuse POSTGRES_PASSWORD
  DB_PASSWORD=' ' refuse DB_PASSWORD
  POSTGRES_PASSWORD=$'admin\\npass' refuse POSTGRES_PASSWORD
  test ! -e "$PGDATA"

  # Reject a nonempty parent even if the new PGDATA itself is absent.
  printf '17' > /var/lib/postgresql/PG_VERSION
  refuse '初始化中断'
  test ! -e "$PGDATA"
  test "$(cat /var/lib/postgresql/PG_VERSION)" = 17
  rm /var/lib/postgresql/PG_VERSION
  mkdir -p "$PGDATA/partial"
  refuse '初始化中断'
  rmdir "$PGDATA/partial" "$PGDATA" /var/lib/postgresql/18
  sed -i '/CREATE ROLE/a SELECT 1/0;' /docker-entrypoint-initdb.d/10-application.sql
  if timeout 45 thinkflow-postgres postgres >/tmp/bootstrap.log 2>&1; then exit 1; fi
  grep -q 'division by zero' /tmp/bootstrap.log
  test -s "$PGDATA/PG_VERSION"
  test ! -e "$PGDATA/.thinkflow-ready"
  test "$(psql -XwAt -U postgres -d postgres -c "SELECT count(*) FROM pg_roles WHERE rolname='Writer_42'")" = 0
  gosu postgres pg_ctl -D "$PGDATA" -m fast -w stop
  refuse '初始化中断'
`)
console.log('PASS 未提供环境变量、非法配置、初始化中断与业务 SQL 回滚保护')

docker('network', 'create', '--internal', network)
let id
const exec = (...commands) => docker('exec', id, ...commands)
const sql = query => exec('psql', '-XwAt', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', 'postgres', '-c', query)
async function health(expected) {
  for (let i = 0; i < 120; i++) {
    const state = JSON.parse(docker('inspect', id, '-f', '{{json .State}}'))
    assert(state.Running, '数据库意外退出')
    if (state.Health.Status === expected) return
    await delay(500)
  }
  assert.fail('未等到数据库状态 ' + expected)
}
try {
  id = docker('create', '--pull', 'never', '--network', network, ...passEnv,
    '--health-interval', '1s', '--health-retries', '4', image)
  docker('start', id)
  await health('healthy')
  assert.equal(sql('SHOW server_version_num'), '180007')
  assert.equal(sql('SHOW data_directory'), '/var/lib/postgresql/18/docker')
  assert.equal(sql("SELECT rolsuper FROM pg_roles WHERE rolname='Writer_42'"), 'f')
  assert.equal(sql("SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname='Test-Notebook'"), 'Writer_42')
  sql('CREATE TABLE sentinel (n int); INSERT INTO sentinel VALUES (42)')
  exec('test', '!', '-e', '/run/doc-auth')
  assert.equal(exec('cat', '/var/lib/postgresql/18/docker/.thinkflow-ready'), 'Test-Notebook\nWriter_42')
  docker('restart', id)
  await health('healthy')
  assert.equal(sql('SELECT n FROM sentinel'), '42')
  console.log('PASS PostgreSQL 18.7 自定义用户名、库名、特殊字符密码及重启保留数据')

  docker('stop', id)
  // All mutations below are confined to this test's stopped disposable cluster.
  isolated(`
    ${refuse}
    DB_USER=other_user refuse '不匹配'
    DB_NAME=other_database refuse '不匹配'
    mv "$PGDATA/.thinkflow-ready" "$PGDATA/ready.saved"
    refuse '不匹配'
    mv "$PGDATA/ready.saved" "$PGDATA/.thinkflow-ready"
  `, '--volumes-from', id)
  docker('start', id)
  await health('healthy')
  assert.equal(sql('SELECT n FROM sentinel'), '42')
  console.log('PASS 初始化标记缺失或配置与原卷不匹配时拒绝启动，原配置可重启')

  for (const key of ['DB_PASSWORD', 'POSTGRES_PASSWORD']) {
    assert.equal(exec('bash', '-c', 'if "$@" >/dev/null 2>&1; then echo pass; else echo fail; fi',
      '--', 'env', key + '=incorrect', ...probe), 'fail')
  }
  sql('ALTER DATABASE "Test-Notebook" OWNER TO postgres')
  await health('unhealthy')
  sql('ALTER DATABASE "Test-Notebook" OWNER TO "Writer_42"')
  await health('healthy')
  sql('ALTER ROLE "Writer_42" PASSWORD NULL')
  await health('unhealthy')
  console.log('PASS 错误密码、错误数据库所有者均无法通过健康检查')

  sql('DROP DATABASE "Test-Notebook"')
  sql('DROP ROLE "Writer_42"')
  docker('restart', id)
  await health('unhealthy')
  exec('pg_isready', '-h', '127.0.0.1', '-U', database.DB_USER, '-d', database.DB_NAME)
  assert.equal(exec('bash', '-c', 'if "$@" >/dev/null 2>&1; then echo pass; else echo fail; fi', '--', ...probe), 'fail')
  assert.equal(sql("SELECT count(*) FROM pg_roles WHERE rolname='Writer_42'"), '0')
  assert.equal(sql("SELECT count(*) FROM pg_database WHERE datname='Test-Notebook'"), '0')
  assert.equal(sql('SELECT n FROM sentinel'), '42')
  const logs = spawnSync('docker', ['logs', id], { encoding: 'utf8', timeout: 10000 })
  assert.equal(logs.status, 0)
  for (const password of [database.DB_PASSWORD, database.POSTGRES_PASSWORD]) {
    assert(!(logs.stdout + logs.stderr).includes(password.slice(0, 36)), '数据库日志泄露密码')
  }
  console.log('PASS 业务库和角色缺失时保持 unhealthy，未自动重建，日志不包含密码')
} finally {
  if (id) docker('rm', '-fv', id)
  docker('network', 'rm', network)
}
