import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import cookie from '@fastify/cookie'
import rateLimit from '@fastify/rate-limit'
import Fastify from 'fastify'
import pg from 'pg'

test('first administrator setup', {skip: !process.env.TEST_DATABASE_URL && 'set TEST_DATABASE_URL to run PostgreSQL integration tests'}, async t => {
  const admin = new pg.Client({connectionString:process.env.TEST_DATABASE_URL})
  await admin.connect()
  const name = 'new_level_setup_' + randomUUID().replaceAll('-', '')
  await admin.query('CREATE DATABASE ' + name)
  const uri = new URL(process.env.TEST_DATABASE_URL)
  uri.pathname = '/' + name
  process.env.DATABASE_URL = uri.href
  process.env.APP_ORIGIN = 'https://docs.example.com'
  delete process.env.ADMIN_SETUP_TOKEN
  const {pool, migrate} = await import('../server/db.mjs')
  const {registerAuth} = await import('../server/auth.mjs')
  const {initializeSetup, initializeFromCLI} = await import('../server/setup.mjs')
  let log = ''
  const app = Fastify({logger:{stream:{write(line) { log += line }}}})
  t.after(async () => {
    await app.close()
    await pool.end()
    try { await admin.query('DROP DATABASE ' + name) } finally { await admin.end() }
  })
  await migrate()
  await app.register(cookie)
  await app.register(rateLimit, {global:false})
  registerAuth(app)
  const output = []
  t.mock.method(console, 'log', line => output.push(line))
  const status = () => app.inject({method:'GET', url:'/api/setup'})
  const account = {username:'管理者', password:randomUUID()}
  const headers = {origin:process.env.APP_ORIGIN}
  const setup = (token, fields = {}, options = {}) => app.inject({
    method:'POST', url:'/api/setup', headers, payload:{...account, token, ...fields}, ...options,
  })

  await initializeSetup()
  await initializeSetup()
  assert.equal(output.length, 2)
  const [old, code] = output.map(line => {
    assert.match(line, /^简册首次初始化码：[A-Za-z0-9_-]{32}$/)
    return line.split('：')[1]
  })
  const initial = await status()
  assert.equal(initial.headers['cache-control'], 'no-store')
  assert.deepEqual(initial.json(), {required:true})
  assert.equal((await setup(old)).statusCode, 403)
  const invalid = await setup(code, {password:'short'}, {url:'/api/setup?token=' + code})
  assert.equal(invalid.statusCode, 400)
  assert.equal((await setup(undefined, {fromCLI:true})).statusCode, 403)
  assert.equal((await setup(code, {}, {headers:{origin:'https://example.org'}})).statusCode, 403)
  assert.equal((await setup(code, {}, {headers:{...headers, 'sec-fetch-site':'cross-site'}})).statusCode, 403)
  assert.equal((await setup(code, {username:'  '})).statusCode, 400)
  const attempts = await Promise.all([setup(code), setup(code)])
  assert.deepEqual(attempts.map(r => r.statusCode).sort(), [201, 409])
  const created = attempts.find(r => r.statusCode === 201)
  assert.deepEqual(created.json(), {username:account.username})
  assert.equal(created.headers['set-cookie'], undefined)
  assert.equal((await pool.query('SELECT * FROM pending_setup')).rowCount, 0)
  const login = await app.inject({method:'POST', url:'/api/login', headers, payload:account})
  assert.equal(login.statusCode, 200)
  assert.match(login.headers['set-cookie'], /Secure/)
  assert.equal((await setup(code)).statusCode, 409)
  await assert.rejects(initializeFromCLI('other', account.password), {statusCode:409})

  // A restart, a restored database or even removal of the last account must
  // never open setup again. An unused configuration must not block startup.
  process.env.ADMIN_SETUP_TOKEN = 'unused'
  await initializeSetup()
  await pool.query('DELETE FROM users')
  await migrate()
  await initializeSetup()
  assert.deepEqual((await status()).json(), {required:false})
  assert.equal(output.length, 2)

  // Reset the isolated fixture for a NAS with a custom setup token.
  await pool.query('INSERT INTO pending_setup (singleton) VALUES (true)')
  await assert.rejects(initializeSetup(), /ADMIN_SETUP_TOKEN/)
  const custom = process.env.ADMIN_SETUP_TOKEN = randomUUID()
  await initializeSetup()
  assert.equal(output.length, 2)
  for (let i = 0; i < 11; i++) {
    const res = await setup('incorrect', {}, {remoteAddress:'192.0.2.1'})
    assert.equal(res.statusCode, i === 10 ? 429 : 403)
    assert.ok(!res.body.includes(custom) && !res.body.includes(account.password))
  }
  const [web, cli] = await Promise.all([
    setup(custom, {}, {remoteAddress:'192.0.2.2'}),
    initializeFromCLI('cli', account.password).then(() => 201, err => err.statusCode),
  ])
  assert.deepEqual([web.statusCode, cli].sort(), [201, 409])
  assert.equal((await pool.query('SELECT * FROM users')).rowCount, 1)
  assert.deepEqual((await status()).json(), {required:false})

  // Simulate upgrading an older backup that already has an administrator.
  await pool.query("DROP TABLE pending_setup; DELETE FROM schema_migrations WHERE name = '004_setup.sql'")
  delete process.env.ADMIN_SETUP_TOKEN
  await migrate()
  await initializeSetup()
  assert.deepEqual((await status()).json(), {required:false})
  assert.equal(output.length, 2)
  assert.equal((await pool.query('SELECT 1 FROM pending_setup')).rowCount, 0)
  for (const secret of [code, old, custom, account.password]) assert.ok(!log.includes(secret))
})
