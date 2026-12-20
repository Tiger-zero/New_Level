import { createHash, randomBytes } from 'node:crypto'
import { verify } from '@node-rs/argon2'
import { pool, writeTransaction } from './db.mjs'
import { registerSetup } from './setup.mjs'

const cookie = 'new_level_session'
const ttl = 60 * 60 * 24 * 30
const digest = token => createHash('sha256').update(token).digest('hex')

export function registerAuth(app) {
  const configuredOrigin = process.env.APP_ORIGIN && new URL(process.env.APP_ORIGIN).origin
  app.decorateRequest('user', null)
  app.addHook('onRequest', async (req, reply) => {
    const route = req.url.split('?')[0]
    if (!route.startsWith('/api/')) return
    reply.header('Cache-Control', 'no-store')
    if (route === '/api/health') return

    // Same-origin browser writes, including file uploads and login.
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      const origin = req.headers.origin
      const expected = configuredOrigin || req.protocol + '://' + req.host
      if (req.headers['sec-fetch-site'] === 'cross-site' || (origin && origin !== expected))
        return reply.code(403).send({message:'仅允许从当前站点提交'})
    }
    if (route === '/api/login' || route === '/api/setup') return
    const token = req.cookies[cookie]
    if (typeof token === 'string' && /^[0-9a-f]{64}$/.test(token)) {
      const { rows } = await pool.query(
        'SELECT u.id,u.username FROM auth_sessions s JOIN users u ON s.user_id=u.id WHERE s.token_hash=$1 AND s.expires_at>now()', [digest(token)])
      req.user = rows[0] ?? null
    }
    if (!req.user) return reply.code(401).send({message:'请登录工作区'})
  })

  registerSetup(app)
  app.post('/api/login', {
    config: {rateLimit: {max: 20, timeWindow: '1 minute'}},
    schema: {body: {type:'object', required:['username','password'], properties:{
      username:{type:'string',minLength:1,maxLength:100},password:{type:'string',minLength:1,maxLength:1024}
    }}},
  }, async (req, reply) => {
    const {rows:[user]} = await pool.query('SELECT * FROM users WHERE username=$1', [req.body.username])
    if (!user || !(await verify(user.password_hash, req.body.password)))
      return reply.code(401).send({message:'账号或密码错误'})
    const token = randomBytes(32).toString('hex')
    await writeTransaction(async client => {
      await client.query('DELETE FROM auth_sessions WHERE expires_at <= now()')
      await client.query("INSERT INTO auth_sessions(token_hash,user_id,expires_at) VALUES($1,$2,now()+interval '30 days')", [digest(token),user.id])
    })
    reply.setCookie(cookie, token, {path:'/',httpOnly:true,sameSite:'strict',secure:configuredOrigin ? configuredOrigin.startsWith('https:') : req.protocol === 'https',maxAge:ttl})
    return {id:user.id,username:user.username}
  })
  app.get('/api/me', async req => req.user)
  app.post('/api/logout', async (req, reply) => {
    await writeTransaction(client => client.query('DELETE FROM auth_sessions WHERE token_hash=$1', [digest(req.cookies[cookie])]))
    return reply.clearCookie(cookie,{path:'/'}).code(204).send()
  })
}
