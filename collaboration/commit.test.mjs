import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { test } from 'node:test'
import * as Y from 'yjs'
import { yDocToProsemirrorJSON } from '@tiptap/y-tiptap'

test('binary commits retry only a confirmed cache miss, without logging credentials or document data', async t => {
  const ticket = () => randomBytes(32).toString('base64url')
  const room = randomUUID() + ':' + randomUUID()
  const secret = ticket(), token = ticket(), permit = ticket(), id = randomUUID()
  const doc = {type:'doc',content:[{type:'paragraph',attrs:{id},content:[{type:'text',text:'起点'}]}]}
  process.env.COLLAB_SECRET = secret
  process.env.THINKFLOW_LIVE_PROFILE = '1'
  const { server } = await import('./server.mjs')
  const hooks = server.configuration
  const client = new Y.Doc()
  const root = client.getXmlFragment('default')
  t.after(() => client.destroy())
  const logs = [], calls = []
  t.mock.method(console, 'log', line => logs.push(line))
  const timing = {decode: 1, queue: 2, authorize: 3, validate: 4, index: 5, write: 6, commit: 7, total: 28}
  let closed = false
  t.mock.method(globalThis, 'fetch', async (_, {headers, body}) => {
    assert.equal(headers.Authorization, 'Bearer ' + secret)
    if (headers['Content-Type'] === 'application/json') {
      assert.deepEqual(JSON.parse(body), { action:'join', room, ticket:token, stateOnly:true })
      return Response.json({doc, seq:0, version:1, permit, gzip:true, binaryCommit:true})
    }
    assert.equal(headers['Content-Type'], 'application/vnd.thinkflow.commit')
    assert.equal(headers['Content-Encoding'], undefined)
    assert.equal(headers['X-Thinkflow-Profile'], '1')
    const split = 4 + body.readUInt32BE(0)
    const meta = JSON.parse(body.subarray(4, split))
    assert.equal(meta.action, 'commit')
    assert.equal(meta.room, room)
    assert.equal(meta.ticket, permit)
    const state = body.subarray(split)
    const full = new Y.Doc()
    full.getXmlFragment('default')
    Y.applyUpdate(full, state)
    assert.deepEqual(yDocToProsemirrorJSON(full, 'default'), yDocToProsemirrorJSON(client, 'default'))
    full.destroy()
    calls.push({ meta, state, bytes: body.length })
    if (meta.seq === 2 && meta.paragraph) return Response.json({needDoc:true})
    // Even a response body containing needDoc cannot authorize a retry on
    // HTTP errors. The original commit may have succeeded before the error.
    if (meta.seq === 3) return Response.json({needDoc:true}, {status:503})
    return Response.json({seq:meta.seq+1, timing:{...timing, ticket:permit, text:'起点'}})
  })
  const context = await hooks.onAuthenticate({token, documentName:room})
  const connection = {webSocket:{close: () => { closed = true }}}
  const document = {hasConnection: c => c === connection, getConnections: () => [connection]}
  Y.applyUpdate(client, await hooks.onLoadDocument({context, document}))
  async function edit(prefix) {
    const vector = Y.encodeStateVector(client)
    root.get(0).get(0).insert(0, prefix)
    const payload = Y.encodeStateAsUpdate(client, vector)
    try {
      await hooks.beforeSync({context, connection, document, type:2, payload})
    } finally {
      await hooks.afterHandleMessage({context})
    }
  }

  await edit('甲')
  await edit('乙😊')
  await edit('丙')
  assert.equal(closed, false)
  await assert.rejects(edit('丁'), /not acknowledged/)
  assert.equal(closed, true)
  assert.deepEqual(calls.map(c => c.meta.seq), [0,1,2,2,3])
  assert.deepEqual(calls.map(c => !!c.meta.paragraph), [false,true,true,false,true])
  assert.equal(calls[0].meta.doc.content[0].content[0].text, '甲起点')
  assert.deepEqual(calls[1].meta.paragraph, {index:0,id,text:'乙😊甲起点'})
  assert.equal(calls[1].meta.doc, undefined)
  assert.equal(calls[3].meta.doc.content[0].content[0].text, '丙乙😊甲起点')
  assert.deepEqual(calls[2].state, calls[3].state)

  const records = logs.map(line => {
    assert.ok(line.startsWith('TF_PROFILE '))
    const record = JSON.parse(line.slice('TF_PROFILE '.length))
    assert.deepEqual(Object.keys(record), ['id','seq','mode','queue','prepare','pack','request','total','bytes','go'])
    assert.deepEqual(record.go, timing)
    for (const key of ['queue','prepare','pack','request','total','bytes']) {
      assert.ok(Number.isFinite(record[key]) && record[key] >= 0)
    }
    return record
  })
  assert.deepEqual(records.map(r => r.mode), ['binary','paragraph','fallback'])
  assert.deepEqual(records.map(r => r.id), [1,2,3])
  assert.deepEqual(records.map(r => r.seq), [1,2,3])
  assert.deepEqual(records.map(r => r.bytes), [calls[0].bytes,calls[1].bytes,calls[2].bytes+calls[3].bytes])
})
