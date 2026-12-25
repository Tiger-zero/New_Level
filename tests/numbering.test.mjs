import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Schema } from '@tiptap/pm/model'
import { EditorState } from '@tiptap/pm/state'
import { history, undo } from '@tiptap/pm/history'
import { chapters, moveSection, outlineRows, applyFold, foldPlugin } from '../web/editor/sections.ts'
import { applyNumbers, chapterNumbers, numberingPlugin } from '../web/editor/numbering.ts'

const schema = new Schema({nodes: {
  doc: {content: 'block+'},
  text: {group: 'inline'},
  paragraph: {group: 'block', content: 'inline*'},
  heading: {group: 'block', content: 'inline*', attrs: {id:{},level:{}}},
  blockquote: {group: 'block', content: 'block+'},
}})
const h = (id, level, text = id) => schema.node('heading', {id, level}, schema.text(text))
const doc = schema.node('doc', null, [
  schema.node('paragraph', null, schema.text('序')),
  h('a', 2), h('b', 5), h('c', 3), h('d', 6),
  schema.node('blockquote', null, h('nested', 1)), h('e', 3), h('f', 1),
])
const expected = {a:'1', b:'1.1', c:'1.2', d:'1.2.1', e:'1.3', f:'2'}

function setup() {
  const plugin = numberingPlugin()
  const view = {state: EditorState.create({doc, plugins: [plugin, foldPlugin(), history()]})}
  view.dispatch = tr => { view.state = view.state.apply(tr) }
  const labels = () => Object.fromEntries(plugin.getState(view.state).decorations.find().map(mark =>
    [view.state.doc.nodeAt(mark.from).attrs.id, mark.type.attrs['data-chapter-number']]))
  return {view, labels}
}

test('number actual chapter levels even when skipped or collapsed, without changing the document or history', () => {
  const {view, labels} = setup()
  assert.deepEqual(labels(), {})
  const items = chapters(doc)
  const numbers = chapterNumbers(items)
  applyNumbers(view, numbers)
  assert.deepEqual(labels(), expected)
  const folded = new Set(['c'])
  applyFold(view, folded)
  assert.deepEqual(labels(), expected)
  assert.deepEqual(outlineRows(items, folded).map(row => numbers.get(row.chapter.id)), ['1','1.1','1.2','1.3','2'])
  applyNumbers(view, null)
  assert.deepEqual(labels(), {})
  assert.equal(view.state.doc, doc)
  assert.equal(undo(view.state, view.dispatch), false)
})

test('numbering follows live IDs through typing, heading replacements, moves and undo', () => {
  const {view, labels} = setup()
  const numbers = chapterNumbers(chapters(doc))
  view.dispatch(view.state.tr.insertText('正文变长', 1))
  applyNumbers(view, numbers)
  assert.deepEqual(labels(), expected)
  const start = chapters(view.state.doc)[0].start
  view.dispatch(view.state.tr.insertText('改名', start + 1))
  assert.deepEqual(labels(), expected)
  view.dispatch(view.state.tr.replaceWith(start, start + view.state.doc.nodeAt(start).nodeSize, h('a', 2, '新章名')))
  const before = view.state
  applyNumbers(view, chapterNumbers(chapters(view.state.doc)))
  assert.equal(view.state, before, 'a title edit should not dispatch another transaction')
  assert.deepEqual(labels(), expected)
  assert.ok(moveSection(view, 'c', 'e', true))
  applyNumbers(view, chapterNumbers(chapters(view.state.doc)))
  assert.deepEqual(labels(), {...expected, e:'1.2', c:'1.3', d:'1.3.1'})
  assert.ok(undo(view.state, view.dispatch))
  applyNumbers(view, chapterNumbers(chapters(view.state.doc)))
  assert.deepEqual(labels(), expected)
})
