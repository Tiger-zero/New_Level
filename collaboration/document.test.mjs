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

function paragraphs(count) {
  return initialState({doc: {type: 'doc', content: Array.from({length:count}, () =>
    block('paragraph', {}, [text('云端笔记与长文编辑器')]))}})
}

test('5,000 paragraph warm edits match cold snapshots and never alias previous results', () => {
  const cache = new Candidates()
  const room = {seq: 0, state: paragraphs(5000)}
  const draft = cache.take(room)
  try {
    const first = prepareUpdate(room.state, update(root => root.get(2500).get(0).insert(2, '甲'), room.state), draft)
    room.state = first.state
    room.seq++
    cache.keep(room, draft)
    assert.equal(cache.take(room), draft)
    first.doc.content[0].attrs.id = 'altered'
    first.doc.content[2500].content[0].text = 'altered'
    const payload = update(root => root.get(4999).get(0).insert(0, '乙😊'), room.state)
    const next = prepareUpdate(room.state, payload, draft)
    assert.deepEqual(next, prepareUpdate(room.state, payload))
    assert.equal(first.doc.content[4999].content[0].text, '云端笔记与长文编辑器')
  } finally { draft.destroy() }
})

test('warm validation preserves formatting, raw attributes and structural edits', () => {
  for (const edit of [
    root => root.get(0).get(0).format(0, 1, {bold:{}}),
    root => root.get(1).setAttribute('unknown', 'preserve for Go'),
    root => root.get(1).get(0).delete(0, 10),
    root => root.delete(0, 1),
    root => {
      root.get(0).get(0).insert(2, '左')
      root.get(1).get(0).insert(1, '右')
    },
  ]) {
    const draft = new Y.Doc()
    try {
      const state = paragraphs(3)
      const first = prepareUpdate(state, update(root => root.get(2).get(0).insert(0, '甲'), state), draft)
      const payload = update(edit, first.state)
      assert.deepEqual(prepareUpdate(first.state, payload, draft, true), prepareUpdate(first.state, payload))
    } finally { draft.destroy() }
  }
})

test('external transactions invalidate checked rows and invalid marks still fail', () => {
  const draft = new Y.Doc()
  try {
    const state = paragraphs(3)
    const first = prepareUpdate(state, update(root => root.get(0).get(0).insert(0, '甲'), state), draft)
    draft.getXmlFragment('default').get(1).get(0).insert(0, '外部')
    const changed = Y.encodeStateAsUpdate(draft)
    const next = update(root => root.get(2).get(0).insert(0, '访客'), changed)
    const second = prepareUpdate(changed, next, draft, true)
    assert.deepEqual(second, prepareUpdate(changed, next))
    const malformed = update(root => root.get(1).get(0).format(0, 1, {badMark:{}}), second.state)
    assert.throws(() => prepareUpdate(second.state, malformed, draft, true))
    assert.notDeepEqual(second.state, first.state)
  } finally { draft.destroy() }
})

test('negotiated plain edits retain an exact full fallback across later changes', () => {
  const state = paragraphs(3)
  const draft = new Y.Doc()
  try {
    const first = prepareUpdate(state, update(root => root.get(1).get(0).insert(0, '甲'), state), draft, true)
    assert.equal(first.paragraph, undefined)
    const payload = update(root => root.get(2).get(0).insert(0, '乙'), first.state)
    const full = prepareUpdate(first.state, payload)
    const patch = prepareUpdate(first.state, payload, draft, true)
    assert.equal(patch.doc, undefined)
    assert.deepEqual(patch.state, full.state)
    const block = full.doc.content[2]
    assert.deepEqual(patch.paragraph, {index: 2, id: block.attrs.id, text: block.content[0].text})
    const next = update(root => root.get(2).get(0).insert(0, '丙'), patch.state)
    const third = prepareUpdate(patch.state, next, draft, true)
    assert.notEqual(third.paragraph.text, patch.paragraph.text)
    patch.paragraph.text = 'ignored'
    assert.deepEqual(patch.fullDoc(), full.doc)
    assert.deepEqual(third.fullDoc(), prepareUpdate(patch.state, next).doc)
  } finally { draft.destroy() }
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
