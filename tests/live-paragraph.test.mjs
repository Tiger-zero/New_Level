import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Schema } from '@tiptap/pm/model'
import { EditorState, TextSelection } from '@tiptap/pm/state'
import {
  initProseMirrorDoc, prosemirrorToYDoc, redo, undo,
  ySyncPlugin, ySyncPluginKey, yUndoPlugin, yUndoPluginKey,
} from '@tiptap/y-tiptap'
import { Doc, applyUpdate, encodeStateAsUpdate } from 'yjs'
import { liveParagraphPlugin } from '../web/editor/liveParagraph.ts'

const schema = new Schema({
  nodes: {
    doc: {content:'block+'},
    paragraph: {group:'block',content:'inline*',attrs:{id:{default:null}}},
    heading: {group:'block',content:'inline*',attrs:{id:{default:null}}},
    blockquote: {group:'block',content:'paragraph+'},
    hardBreak: {group:'inline',inline:true},
    text: {group:'inline'},
  },
  marks: {bold:{}},
})
const p = (text, id = crypto.randomUUID()) => schema.node('paragraph', {id}, schema.text(text))
function seed(blocks = [p('前'), p('正文'), p('后')]) {
  const doc = prosemirrorToYDoc(schema.node('doc', null, blocks), 'default')
  const bytes = encodeStateAsUpdate(doc)
  doc.destroy()
  return bytes
}

// Exercise the actual sync, history and remote observer lifecycles. Only
// the browser's DOM is absent; the view dispatches every Yjs transaction.
function open(t, bytes, fast = true) {
  const y = new Doc()
  applyUpdate(y, bytes)
  const root = y.getXmlFragment('default')
  const {doc, mapping} = initProseMirrorDoc(root, schema)
  const sync = ySyncPlugin(root, {mapping})
  const history = yUndoPlugin()
  const view = {
    state:EditorState.create({doc, plugins:[sync, history]}),
    hasFocus:()=>false,
    dispatch(tr) {
      const previous = view.state
      view.state = previous.apply(tr)
      syncView.update(view, previous)
    },
  }
  const syncView = sync.spec.view(view)
  const undoView = history.spec.view(view)
  const binding = ySyncPluginKey.getState(view.state).binding
  const original = binding._prosemirrorChanged
  const pluginView = fast ? liveParagraphPlugin().spec.view(view) : undefined
  t.after(()=>{
    pluginView?.destroy()
    undoView.destroy()
    syncView.destroy()
    y.destroy()
  })
  // Initial reconciliation populates the root mapping through the library.
  view.dispatch(view.state.tr)
  const scan = t.mock.method(root, 'toArray')
  return {view, y, root, binding, original, pluginView, scans:()=>scan.mock.callCount()}
}

test('plain paragraph edits match full Yjs reconciliation without enumerating sibling blocks', t=>{
  const initial = seed()
  const direct = open(t, initial), full = open(t, initial, false)
  // Two isolated replicas of the same client allow byte-for-byte comparison.
  full.y.clientID = direct.y.clientID
  const runs = [direct, full].map(({view, y, binding})=>{
    const updates = [], selections = []
    y.on('update', (bytes, origin)=>{
      assert.equal(origin, ySyncPluginKey)
      updates.push(bytes)
      selections.push(binding.beforeTransactionSelection)
    })
    view.dispatch(view.state.tr.insertText('甲', 5))
    view.dispatch(view.state.tr.insertText('输入法', 4, 6).setMeta('composition', 1))
    view.dispatch(view.state.tr.delete(4, 8))
    view.dispatch(view.state.tr.insertText('重写', 4))
    assert.equal(view.state.doc.child(1).textContent, '重写')
    assert.equal(updates.length, 4)
    assert(selections.every(s=>s?.anchor && s.head))
    return {updates, selections, doc:view.state.doc.toJSON()}
  })
  assert.deepEqual(runs[0], runs[1])
  assert.equal(direct.scans(), 0)
  assert.equal(full.scans(), 4)
})

test('mapped text carets match the official selection and skip both root lookups', t=>{
  // Seed is [前][正文][后]. Use identical replica/client IDs so Yjs positions
  // pointing at newly inserted text are comparable as well.
  const initial = seed()
  const cases = [
    ['first position', tr=>tr.insertText('甲', 1), 1, 1, true],
    ['middle after emoji', tr=>tr.insertText('🌈', 5), 7, 7, true],
    ['last position', tr=>tr.insertText('乙', 9), 10, 10, true],
    ['cursor in another paragraph', tr=>tr.insertText('甲', 5), 1, 1, false],
    ['backwards range', tr=>tr.insertText('甲', 5), 6, 4, false],
    ['cross-paragraph range', tr=>tr.insertText('甲', 5), 2, 6, false],
    ['emptied paragraph', tr=>tr.delete(4, 6), 4, 4, false],
  ]
  for (const [label, edit, anchor, head, local] of cases) {
    const direct = open(t, initial), full = open(t, initial, false)
    full.y.clientID = direct.y.clientID
    const results = [direct, full].map(({view, y, root, binding})=>{
      // Each absolutePositionToRelativePosition walk starts at root._first.
      // The ordinary undo and before-transaction captures must remain intact.
      const walks = t.mock.getter(root, '_first')
      let captured
      y.on('update', ()=>{ captured = binding.beforeTransactionSelection })
      const tr = edit(view.state.tr)
      view.dispatch(tr.setSelection(TextSelection.create(tr.doc, anchor, head)))
      assert.equal(captured.absAnchor, anchor, label)
      assert.equal(captured.absHead, head, label)
      return {captured, walks:walks.mock.callCount()}
    })
    assert.deepEqual(results[0].captured, results[1].captured, label)
    assert.equal(results[1].walks - results[0].walks, local ? 2 : 0, label)
  }
})

test('concurrent edits converge and undo/redo preserve the other client and the selection', t=>{
  const bytes = seed()
  const a = open(t, bytes), b = open(t, bytes)
  const {view} = a
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 5)))
  view.dispatch(view.state.tr.insertText('甲'))
  b.view.dispatch(b.view.state.tr.insertText('乙', 6))
  const send = (from, to)=>applyUpdate(to.y, encodeStateAsUpdate(from.y), 'remote')
  send(a, b)
  send(b, a)
  assert.equal(view.state.doc.child(1).textContent, '正甲文乙')
  assert(view.state.doc.eq(b.view.state.doc))
  assert(undo(view.state))
  assert.equal(view.state.doc.child(1).textContent, '正文乙')
  assert.equal(view.state.selection.from, 5)
  assert(redo(view.state))
  assert.equal(view.state.doc.child(1).textContent, '正甲文乙')
  assert.equal(view.state.selection.from, 6)
  view.dispatch(view.state.tr.insertText('续'))
  send(a, b)
  assert.equal(view.state.doc.child(1).textContent, '正甲续文乙')
  assert(view.state.doc.eq(b.view.state.doc))
})

test('non-text, nested, multi-step, unmapped and structural edits use the original binding', t=>{
  const cases = [
    [p('甲', null), tr=>tr.insertText('乙', 1)],
    [schema.node('heading', {id:'h'}, schema.text('甲')), tr=>tr.insertText('乙', 1)],
    [schema.node('blockquote', null, p('甲')), tr=>tr.insertText('乙', 2)],
    [p('甲'), tr=>tr.insert(1, schema.text('乙', [schema.mark('bold')]))],
    [p('甲'), tr=>tr.insert(1, schema.node('hardBreak'))],
    [p('甲'), tr=>tr.insertText('乙', 1).insertText('丙', 1)],
    [p('甲'), tr=>tr.split(2)],
    [p('甲'), (tr, a)=>{ a.binding.mapping.delete(a.root); return tr.insertText('乙', 1) }],
    [p('甲'), (tr, a)=>{ a.binding.mapping.delete(a.root.get(0)); return tr.insertText('乙', 1) }],
  ]
  for (const [node, edit] of cases) {
    const a = open(t, seed([node]))
    a.view.dispatch(edit(a.view.state.tr, a))
    assert.equal(a.scans(), 1)
    assert(initProseMirrorDoc(a.root, schema).doc.eq(a.view.state.doc))
  }
})

test('non-history edits stay out of undo and detaching restores just this binding', t=>{
  const a = open(t, seed()), b = open(t, seed())
  const {view} = a
  view.dispatch(view.state.tr.insertText('不撤销', 4).setMeta('addToHistory', false))
  assert.equal(yUndoPluginKey.getState(view.state).undoManager.undoStack.length, 0)
  assert.equal(a.scans(), 0)
  assert.notEqual(a.binding._prosemirrorChanged, a.original)
  a.pluginView.destroy()
  assert.equal(a.binding._prosemirrorChanged, a.original)
  view.dispatch(view.state.tr.insertText('甲', 4))
  b.view.dispatch(b.view.state.tr.insertText('乙', 4))
  assert.equal(a.scans(), 1)
  assert.equal(b.scans(), 0)
})

test('caret and metadata changes skip only an identical reconciled document', t=>{
  const initial = seed()
  const a = open(t, initial)
  const changes = []
  a.y.on('update', bytes=>changes.push(bytes))
  const {view, root, binding} = a
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 5)))
  view.dispatch(view.state.tr.setMeta('focus', true))
  assert.equal(a.scans(), 0)
  assert.equal(changes.length, 0)
  assert.equal(view.state.selection.from, 5)
  binding.mapping.delete(root)
  view.dispatch(view.state.tr.setMeta('focus', true))
  assert.equal(a.scans(), 1)
  assert.equal(changes.length, 0)
  assert.equal(binding.mapping.get(root), view.state.doc)
  const b = open(t, initial, false)
  b.view.dispatch(b.view.state.tr.insertText('远端', 5))
  applyUpdate(a.y, encodeStateAsUpdate(b.y), 'remote')
  assert(view.state.doc.eq(b.view.state.doc))
  view.dispatch(view.state.tr.setMeta('focus', true))
  assert.equal(binding.mapping.get(root), view.state.doc)
  assert.equal(changes.length, 1)
})

test('plain appends on first edit match Yjs update bytes, selection, undo and redo', t=>{
  const initial = seed()
  const direct = open(t, initial), full = open(t, initial, false)
  full.y.clientID = direct.y.clientID
  const results = [direct, full].map(({view, y, binding, root})=>{
    const updates = [], selections = []
    const delta = t.mock.method(root.get(1).get(0), 'applyDelta')
    y.on('update', bytes=>{
      updates.push(bytes)
      selections.push(binding.beforeTransactionSelection)
    })
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 6)))
    for (const value of ['文','文','😀','合并输入']) view.dispatch(view.state.tr.insertText(value))
    const count = delta.mock.callCount()
    assert.equal(view.state.doc.child(1).textContent, '正文文文😀合并输入')
    assert(undo(view.state))
    assert.equal(view.state.doc.child(1).textContent, '正文')
    assert(redo(view.state))
    assert.equal(view.state.doc.child(1).textContent, '正文文文😀合并输入')
    return {updates, selections, count}
  })
  assert.equal(results[0].count, 0)
  assert.equal(results[1].count, 4)
  assert.deepEqual(results[0].updates, results[1].updates)
  assert.deepEqual(results[0].selections, results[1].selections)
})

test('middle edits and removed formatting keep the original text reconciliation', t=>{
  const {view, root} = open(t, seed())
  const text = root.get(1).get(0)
  const delta = t.mock.method(text, 'applyDelta')
  view.dispatch(view.state.tr.insertText('中', 5))
  assert.equal(delta.mock.callCount(), 1)
  view.dispatch(view.state.tr.addMark(4, 6, schema.mark('bold')))
  view.dispatch(view.state.tr.removeMark(4, 6, schema.marks.bold))
  const count = delta.mock.callCount()
  view.dispatch(view.state.tr.insertText('末', 7))
  assert.equal(delta.mock.callCount(), count + 1)
  assert.deepEqual(text.toDelta(), [{insert:'正中文末'}])
  assert(initProseMirrorDoc(root, schema).doc.eq(view.state.doc))
})

test('unchanged mapped document resolves a plain caret once and preserves ranges', t=>{
  const bytes=seed()
  for (const [anchor,head] of [[4,4],[6,6],[6,4]]) {
    const results=[true,false].map(fast=>{
      const {view,root,binding}=open(t,bytes,fast)
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc,anchor,head)))
      let capture
      binding.doc.transact(()=>{
        const walks=t.mock.getter(root,'_first')
        binding._prosemirrorChanged(view.state.doc)
        capture={count:walks.mock.callCount(),selection:binding.beforeTransactionSelection}
      },ySyncPluginKey)
      return capture
    })
    assert.deepEqual(results[0].selection,results[1].selection)
    assert.equal(results[0].count,anchor===head ? 1 : 2)
  }
})
