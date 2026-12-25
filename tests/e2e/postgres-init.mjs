// Uses only a local image, an isolated network, and fresh anonymous volumes.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

const image = process.argv[2] || 'localhost/thinkflow:postgres-18.7'
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', timeout: 90000 }).trim()
const network = 'thinkflow-init-' + randomUUID()
const [type, ...probe] = JSON.parse(docker('image', 'inspect', image, '-f', '{{json .Config.Healthcheck.Test}}'))
assert.equal(type, 'CMD')

function isolated(script, ...options) {
  docker('run', '--rm', '--pull', 'never', '--network', 'none', ...options, '--entrypoint', 'bash',
    image, '-euc', script)
}

// Interrupt the real bootstrap after the first DDL statement. A later start
// must stop before docker-entrypoint.sh can skip the incomplete initialization.
isolated(`
  test "$PGDATA" = /var/lib/postgresql/18/docker
  # Reject a nonempty parent even if the new PGDATA itself is absent.
  printf '17' > /var/lib/postgresql/PG_VERSION
  if timeout 10 thinkflow-postgres postgres >/tmp/parent.log 2>&1; then exit 1; fi
  grep -q '初始化中断' /tmp/parent.log
  test ! -e /run/doc-auth/db-password
  test ! -e "$PGDATA"
  test "$(cat /var/lib/postgresql/PG_VERSION)" = 17
  rm /var/lib/postgresql/PG_VERSION
  mkdir -p "$PGDATA/partial"
  if timeout 10 thinkflow-postgres postgres >/tmp/partial.log 2>&1; then exit 1; fi
  grep -q '初始化中断' /tmp/partial.log
  test ! -e /run/doc-auth/db-password
  rmdir "$PGDATA/partial" "$PGDATA" /var/lib/postgresql/18
  sed -i '/CREATE ROLE longdoc/a SELECT 1/0;' /docker-entrypoint-initdb.d/10-longdoc.sql
  if timeout 45 thinkflow-postgres postgres >/tmp/bootstrap.log 2>&1; then exit 1; fi
  grep -q 'division by zero' /tmp/bootstrap.log
  test -s "$PGDATA/PG_VERSION"
  test ! -e "$PGDATA/.thinkflow-ready"
  test "$(psql -XwAt -U postgres -d postgres -c "SELECT count(*) FROM pg_roles WHERE rolname='longdoc'")" = 0
  gosu postgres pg_ctl -D "$PGDATA" -m fast -w stop
  if timeout 10 thinkflow-postgres postgres >/tmp/restart.log 2>&1; then exit 1; fi
  grep -q '初始化中断' /tmp/restart.log
`)
console.log('PASS initdb 未完成、业务 SQL 中断回滚、重启拒绝放行')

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
  id = docker('create', '--pull', 'never', '--network', network, '--volume', '/run/doc-auth',
    '--health-interval', '1s', '--health-retries', '4', image)
  docker('start', id)
  await health('healthy')
  assert.equal(sql('SHOW server_version_num'), '180007')
  assert.equal(sql('SHOW data_directory'), '/var/lib/postgresql/18/docker')
  sql('CREATE TABLE sentinel (n int); INSERT INTO sentinel VALUES (42)')
  exec('cmp', '/run/doc-auth/.thinkflow-init', '/var/lib/postgresql/18/docker/.thinkflow-ready')
  docker('restart', id)
  await health('healthy')
  assert.equal(sql('SELECT n FROM sentinel'), '42')
  console.log('PASS PostgreSQL 18.7 全新安装与重启保留数据')

  docker('stop', id)
  // All mutations below are confined to this test's stopped disposable cluster.
  isolated(`
    auth=/run/doc-auth
    refuse() {
      if timeout 10 thinkflow-postgres postgres >/tmp/blocked.log 2>&1; then exit 1; fi
      grep -q "$1" /tmp/blocked.log
    }
    for name in admin-password db-password; do
      mv "$auth/$name" "$auth/$name.saved"
      refuse "缺少 $name"
      test ! -e "$auth/$name"
      mv "$auth/$name.saved" "$auth/$name"
    done
    mv "$auth/.thinkflow-init" "$auth/init.saved"
    refuse '不匹配'
    mv "$PGDATA/.thinkflow-ready" "$PGDATA/ready.saved"
    refuse '不匹配'
    mv "$PGDATA/ready.saved" "$PGDATA/.thinkflow-ready"
    printf 'wrong-volume' > "$auth/.thinkflow-init"
    refuse '不匹配'
    mv "$auth/init.saved" "$auth/.thinkflow-init"
  `, '--volumes-from', id)
  docker('start', id)
  await health('healthy')
  assert.equal(sql('SELECT n FROM sentinel'), '42')
  console.log('PASS 缺少凭据不补写、拒绝标记缺失或不匹配的卷，原配对可重启')

  sql("ALTER ROLE longdoc PASSWORD NULL")
  await health('unhealthy')
  exec('psql', '-Xw', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', 'postgres', '-c',
    "DO $$ BEGIN EXECUTE format('ALTER ROLE longdoc PASSWORD %L',pg_read_file('/run/doc-auth/db-password')); END $$")
  await health('healthy')
  sql('ALTER DATABASE longdoc OWNER TO postgres')
  await health('unhealthy')
  sql('ALTER DATABASE longdoc OWNER TO longdoc')
  await health('healthy')
  console.log('PASS 错误密码、错误数据库所有者均无法通过健康检查')

  sql('DROP DATABASE longdoc')
  sql('DROP ROLE longdoc')
  docker('restart', id)
  await health('unhealthy')
  exec('pg_isready', '-h', '127.0.0.1', '-U', 'longdoc', '-d', 'longdoc')
  assert.equal(exec('bash', '-c', 'if "$@" >/dev/null 2>&1; then echo pass; else echo fail; fi', '--', ...probe), 'fail')
  assert.equal(sql("SELECT count(*) FROM pg_roles WHERE rolname='longdoc'"), '0')
  assert.equal(sql("SELECT count(*) FROM pg_database WHERE datname='longdoc'"), '0')
  assert.equal(sql('SELECT n FROM sentinel'), '42')
  console.log('PASS 仅有 PostgreSQL 就绪但缺少业务库和角色时保持 unhealthy，未自动重建')
} finally {
  if (id) docker('rm', '-fv', id)
  docker('network', 'rm', network)
}
