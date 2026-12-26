import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import * as Y from 'yjs'
import { Candidates, initialState, prepareUpdate, safeCursor } from './document.mjs'

const block = (type, attrs, content) => ({ type, attrs: { id: randomUUID(), ...attrs }, content })
const text = (text, marks) => ({ type: 'text', text, marks })
const doc = { type: 'doc', content: [
  block('paragraph', {}, [text('计划')]), block('tableOfContents'),
  block('heading', { level: 2 }, [text('章节', [{ type: 'bold' }])]),
  block('taskList', {}, [block('taskItem', { checked: true }, [block('paragraph')])]),
  block('table', {}, [block('tableRow', {}, [block('tableCell', {}, [block('paragraph')])])]),
  block('image', { assetId: randomUUID(), src: '/image' }),
  block('attachment', { name: '测试文件', assetId: randomUUID() }),
] }
const base = initialState({ doc })

function update(edit, state = base) {
  const replica = new Y.Doc()
  try {
    const root = replica.getXmlFragment('default')
    Y.applyUpdate(replica, state)
    const vector = Y.encodeStateVector(replica)
    edit(root, replica)
    return Y.encodeStateAsUpdate(replica, vector)
  } finally { replica.destroy() }
}

test('stable first-open identities, schema attributes and idempotent replay', () => {
  assert.deepEqual(initialState({ doc }), base)
  assert.equal(prepareUpdate(base, base), null)
  const change = update(root => root.get(0).get(0).insert(0,'今日'))
  const result = prepareUpdate(base, change)
  assert.equal(result.doc.content[0].content[0].text, '今日计划')
  assert.deepEqual(result.doc.content.map(b => b.attrs.id), doc.content.map(b => b.attrs.id))
  assert.equal(result.doc.content[2].content[0].marks[0].type, 'bold')
  assert.equal(result.doc.content[3].content[0].attrs.checked, true)
  assert.equal(result.doc.content[4].content[0].content[0].attrs.id, doc.content[4].content[0].content[0].attrs.id)
  assert.equal(result.doc.content[5].attrs.assetId, doc.content[5].attrs.assetId)
  assert.equal(result.doc.content[6].attrs.name, '测试文件')
  const restored = initialState({ state: Buffer.from(result.state).toString('base64') })
  assert.equal(prepareUpdate(restored, change), null)
})

test('two independent updates converge after reloading persisted state', () => {
  const edits = ['甲', '乙'].map(s => update(root => root.get(0).get(0).insert(0, s)))
  const apply = (a,b) => prepareUpdate(prepareUpdate(base, a).state, b).doc
  const merged = apply(...edits)
  assert.match(merged.content[0].content[0].text,/^(甲乙|乙甲)计划$/)
  assert.deepEqual(merged,apply(...edits.reverse()))
})

test('only the exact committed room snapshot can supply the next isolated draft', () => {
  const cache = new Candidates()
  const room = {seq: 0, state: base}
  const first = update(root => root.get(0).get(0).insert(0, '甲'))
  const second = update(root => root.get(0).get(0).insert(0, '乙'))
  const draft = cache.take(room)
  const accepted = prepareUpdate(room.state, first, draft)
  room.seq++
  room.state = accepted.state
  cache.keep(room, draft)
  cache.take({...room}).destroy()
  const warm = cache.take(room)
  assert.equal(warm, draft)
  assert.deepEqual(prepareUpdate(room.state, second, warm), prepareUpdate(room.state, second))
  // Discard the uncommitted draft. A retry must start from the accepted edit.
  warm.destroy()
  const next = cache.take(room)
  assert.equal(prepareUpdate(room.state, first, next), null)
  assert.equal(prepareUpdate(room.state, first, next), null)
  cache.keep(room, next)
  room.seq++
  const stale = cache.take(room)
  assert.ok(next.isDestroyed)
  cache.keep(room, stale)
  room.state = base
  cache.take(room).destroy()
  assert.ok(stale.isDestroyed)
})

test('candidate eviction releases old, closed and oversized drafts', () => {
  const cache = new Candidates()
  const entries = Array.from({length:5}, () => {
    const room = {seq: 0, state: base}
    const draft = cache.take(room)
    cache.keep(room, draft)
    return {room, draft}
  })
  assert.ok(entries[0].draft.isDestroyed)
  for (const {room,draft} of entries.slice(1)) {
    assert.ok(!draft.isDestroyed)
    cache.discard(room)
    assert.ok(draft.isDestroyed)
  }
  for (const room of [{closed:true, state:base}, {state:new Uint8Array(1024*1024+1)}]) {
    const draft = cache.take(room)
    cache.keep(room, draft)
    assert.ok(draft.isDestroyed)
  }
})

test('invalid structures, unrelated roots and incomplete updates cannot change room state', () => {
  const previous = base.slice()
  assert.throws(() => prepareUpdate(base,update(root => root.delete(0, root.length))))
  assert.throws(() => prepareUpdate(base,update((_,d) => d.getMap('extra').set('a', 'b'))))
  const first = update(root => root.get(0).get(0).insert(0,'A'))
  const second = update(root => root.get(0).get(0).insert(1,'B'), prepareUpdate(base,first).state)
  assert.throws(() => prepareUpdate(base, second))
  assert.deepEqual(base, previous)
})

test('only relative cursor positions are relayed', () => {
  const anchor = { type: { client: 1, clock: 2 }, item: null, tname: null, assoc: 0 }
  const head = { type: null, item: { client: 5, clock: 1 }, tname: 'default', assoc: -1 }
  assert.deepEqual(safeCursor({ anchor, head, user: 'ignore' }), {anchor, head})
  for (const value of [null, {}, {anchor}, {anchor, head: {}}, {anchor, head:{tname:'extra'}},
    {anchor, head:{item:{client:-1,clock:0}}}]) assert.equal(safeCursor(value),null)
})

test('highlights preserve their palette color and other marks across room edits', () => {
  for (const color of ['yellow','green','blue','pink','purple']) {
    const marks=[{type:'bold'},{type:'highlight',attrs:{color}}]
    const state=initialState({doc:{type:'doc',content:[block('paragraph',{},[text('检查',marks)]),block('paragraph',{},[text('磁盘')])]}})
    const edit=update(root=>root.get(1).get(0).insert(0,'硬'),state)
    const saved=prepareUpdate(state,edit).doc.content[0].content[0].marks
    assert.equal(saved.find(m=>m.type==='highlight').attrs.color,color)
    assert.ok(saved.some(m=>m.type==='bold'))
  }
})
