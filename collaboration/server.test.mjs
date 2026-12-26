import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { gunzipSync } from 'node:zlib'
import { once } from 'node:events'
import { randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { HocuspocusProvider } from '@hocuspocus/provider'

// Simulate a reply lost *after* PostgreSQL committed. All tabs must resync
// from the database. Replaying the author's edit must not duplicate text.
test('ambiguous commit reloads every peer and replays once', { timeout: 15000 }, async t => {
  const room = randomUUID() + ':' + randomUUID()
  const ticket = () => randomBytes(32).toString('base64url')
  const secret = ticket()
  let seq = 0, joins = 0, state = '', compressed = 0
  let rejectCommit
  let doc = { type: 'doc', content: [
    { type: 'paragraph', attrs: { id: randomUUID() }, content: [{ type:'text', text:'起点' }] },
  ] }
  const app = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = Buffer.concat(chunks)
    const gzip = request.headers['content-encoding'] === 'gzip'
    const req = JSON.parse(gzip ? gunzipSync(body) : body)
    if (gzip) compressed++
    assert.equal(req.room,room)
    assert.equal(request.headers.authorization,'Bearer ' + secret)
    assert.equal(request.headers['content-type'], 'application/json')
    assert.equal(request.headers['x-thinkflow-profile'], undefined)
    if (req.action === 'join') {
      assert.equal(req.stateOnly, true)
      joins++
    }
    if (req.action === 'commit') {
      assert.equal(req.seq,seq)
      if (req.doc.content[0].content[0].text.startsWith('拒绝')) {
        rejectCommit = () => response.writeHead(422).end()
        return
      }
      seq++
      doc = req.doc
      state = req.state
      if (seq === 1) return response.writeHead(503).end()
    }
    response.end(JSON.stringify({ seq, version: 1, doc: state ? undefined : doc, state, gzip: true, permit: ticket() }))
  })
  app.listen(0, '127.0.0.1')
  await once(app,'listening')
  process.env.APP_URL = 'http://127.0.0.1:' + app.address().port
  process.env.BIND_HOST = '127.0.0.1'
  process.env.COLLAB_SECRET = secret
  delete process.env.THINKFLOW_LIVE_PROFILE
  const { server } = await import('./server.mjs')
  server.configuration.port = 0
  await server.listen()
  const clients = []
  t.after(async () => {
    for (const client of clients) {
      client.destroy()
      client.document.destroy()
    }
    await server.destroy()
    app.close()
  })
  const open = () => {
    const client = new HocuspocusProvider({
      url: 'ws://127.0.0.1:' + server.address.port, name: room,
      token: ticket, delay: 200, minDelay: 200, maxDelay: 500,
    })
    clients.push(client)
    return client
  }
  const a = open(), b = open()
  const done = c => c.synced && !c.hasUnsyncedChanges
  const text = c => c.document.getXmlFragment('default').get(0).get(0)
  async function until(condition) {
    for (let i = 0; i < 200; i++) {
      if (condition()) return
      await delay(30)
    }
    assert.fail('Timed out waiting for sync, joins=' + joins + ', seq=' + seq)
  }
  await until(() => clients.every(done))
  text(a).insert(0,'甲')
  await until(() => joins >= 4 && clients.every(done) && text(b).toString() === '甲起点')
  assert.equal(seq,1)
  text(b).insert(0,'乙')
  await until(() => clients.every(done) && text(a).toString() === '乙甲起点')
  assert.equal(seq,2)
  assert.equal(doc.content[0].content[0].text,'乙甲起点')
  assert.equal(compressed,0)
  const long = '正文'.repeat(25000)
  text(a).insert(0,long)
  await until(() => clients.every(done) && text(b).toString() === long + '乙甲起点')
  assert.equal(compressed,1)
  assert.equal(doc.content[0].content[0].text,long + '乙甲起点')

  // Hold Go's reply while another peer edits. The rejected update must
  // never be visible or become the base for the next queued commit.
  b.on('stateless', ({payload}) => {
    if (JSON.parse(payload).reason === 'invalid') b.disconnect()
  })
  text(b).insert(0,'拒绝')
  await until(() => rejectCommit)
  assert.equal(text(a).toString(), long + '乙甲起点')
  text(a).insert(0,'通过')
  rejectCommit()
  await until(() => done(a) && seq === 4)
  assert.equal(doc.content[0].content[0].text, '通过' + long + '乙甲起点')
  assert.equal(text(a).toString(), doc.content[0].content[0].text)
})
