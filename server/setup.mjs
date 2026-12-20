import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { hash } from '@node-rs/argon2'
import { fail, pool, writeTransaction } from './db.mjs'

const digest = token => createHash('sha256').update(token).digest()
const pending = 'FROM pending_setup WHERE NOT EXISTS (SELECT 1 FROM users)'

// App startup, CLI init and web setup serialize on the one pending row.
// After setup, public requests no longer contend with normal account writes.
async function lockedSetup(client) {
  return (await client.query('SELECT token_hash ' + pending + ' FOR UPDATE')).rows[0]
}

export async function initializeSetup() {
  const issued = await writeTransaction(async client => {
    if (!await lockedSetup(client)) return
    const configured = process.env.ADMIN_SETUP_TOKEN
    const token = configured || randomBytes(24).toString('base64url')
    if (token.length < 24 || token.length > 256 || /\s/.test(token))
      throw new Error('ADMIN_SETUP_TOKEN 须为 24–256 位不含空白的随机字符串')
    await client.query('UPDATE pending_setup SET token_hash = $1', [digest(token)])
    if (!configured) return token
  })
  // Only disclose a generated code, once, after its transaction commits.
  if (issued) console.log('简册首次初始化码：' + issued)
}

function createAdmin({username, password, token}, fromCLI = false) {
  return writeTransaction(async client => {
    const setup = await lockedSetup(client)
    if (!setup) throw fail(409, '工作区已初始化')
    if (!fromCLI && (!setup.token_hash || typeof token !== 'string' ||
        !timingSafeEqual(setup.token_hash, digest(token))))
      throw fail(403, '初始化码无效，请核对当前初始化码')
    if (typeof username !== 'string' || !username || username.length > 100 ||
        username.trim() !== username || /[\x00-\x1f\x7f]/.test(username))
      throw fail(400, '用户名须为 1–100 个字符，首尾不能有空格')
    if (typeof password !== 'string' || password.length < 12 || password.length > 1024)
      throw fail(400, '密码长度须为 12–1024 个字符')
    await client.query('INSERT INTO users(username,password_hash) VALUES ($1,$2)', [username, await hash(password)])
    await client.query('DELETE FROM pending_setup')
  })
}

export function initializeFromCLI(username, password) {
  return createAdmin({username, password}, true)
}

export function registerSetup(app) {
  app.get('/api/setup', async () => {
    const {rowCount} = await pool.query('SELECT 1 ' + pending)
    return {required: rowCount > 0}
  })
  app.post('/api/setup', {
    bodyLimit: 8192,
    config: {rateLimit: {max: 10, timeWindow: '1 minute'}},
    // Never log setup query strings or exception details containing credentials.
    logSerializers: {
      req: () => ({method:'POST', url:'/api/setup'}),
      err: () => ({message:'初始化请求失败'}),
    },
  }, async (req, reply) => {
    await createAdmin(req.body ?? {})
    return reply.code(201).send({username:req.body.username})
  })
}
