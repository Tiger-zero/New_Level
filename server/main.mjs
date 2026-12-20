import Fastify from 'fastify'
import cookie from '@fastify/cookie'
import rateLimit from '@fastify/rate-limit'
import serve from '@fastify/static'
import {fileURLToPath} from 'node:url'
import {existsSync} from 'node:fs'
import {pool,migrate} from './db.mjs'
import {registerAuth} from './auth.mjs'
import {initializeSetup} from './setup.mjs'
import {startRetention} from './retention.mjs'
import {startBackups} from './backups.mjs'
import routes from './routes.mjs'

const app = Fastify({logger:true,bodyLimit:16*1024*1024})
await migrate()
await initializeSetup()
await app.register(cookie)
await app.register(rateLimit,{global:false})
registerAuth(app)
app.get('/api/health', async () => {
  await pool.query('SELECT 1')
  return {status:'ok'}
})
app.addHook('onSend', async (_req,reply) => { reply.header('X-Content-Type-Options','nosniff') })
app.setErrorHandler((error,req,reply) => {
  const status = error.statusCode >= 400 && error.statusCode < 600 ? error.statusCode : 500
  if (status >= 500) req.log.error({err:error}, 'request failed')
  reply.code(status).send({message:status >= 500 ? '服务暂时不可用，请重试' : error.message})
})
await app.register(routes)
startRetention(app)
startBackups(app)
const root = fileURLToPath(new URL('../dist/', import.meta.url))
if (existsSync(root)) {
  await app.register(serve,{root})
  app.setNotFoundHandler((req,reply) => {
    if (req.method==='GET' && /^\/p\/[\da-f-]+\/?$/i.test(req.url.split('?')[0])) return reply.sendFile('index.html')
    return reply.code(404).send({message:'未找到此资源'})
  })
}
for (const signal of ['SIGINT','SIGTERM']) process.once(signal,async () => {await app.close();await pool.end()})
await app.listen({host: process.env.BIND_HOST || '0.0.0.0',port:Number(process.env.PORT || 8923)})
