import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Schema, Fragment } from '@tiptap/pm/model'
import { EditorState, TextSelection, NodeSelection } from '@tiptap/pm/state'
import { history, undo, redo } from '@tiptap/pm/history'
import {
  chapters, moveSection, blockOffset, duplicateFragment, foldPlugin, applyFold, editedTextPath, keepsParagraphId, keepsTables, outlineRows, headingAtLine,
} from '../web/editor/sections.ts'
import { blockEdit, applyEdit, matchesEdit, paragraphPatch } from '../web/editor/changes.ts'

const attrs={id:{default:null}}
const schema=new Schema({nodes:{
  doc:{content:'block+'},text:{group:'inline'},
  paragraph:{group:'block',content:'inline*',attrs},
  heading:{group:'block',content:'inline*',attrs:{...attrs,level:{default:1}}},
  image:{group:'block',attrs:{...attrs,assetId:{default:null}}},
  table:{group:'block',content:'block+',attrs},
},marks:{link:{attrs:{href:{}}}}})
const text=(type,id,value,extra={})=>schema.node(type,{id,...extra},value ? schema.text(value):undefined)
const heading=(id,level,title)=>text('heading',id,title,{level})
const manual = schema.node('doc',null,[
  text('paragraph','intro','前言'),heading('assembly',1,'装配'),heading('control',2,'电控盒安装'),
  text('paragraph','body','装配顺序'),schema.node('image',{id:'picture',assetId:'diagram'}),
  heading('wiring',3,'接线'),schema.node('table',{id:'table'},[heading('table-heading',2,'单元格示例')]),
  heading('inspection',2,'检查'),text('paragraph','end','完成'),heading('next',1,'交付'),
])
const modelView=(doc,plugins=[])=>{
  const view={state:EditorState.create({schema,doc,plugins:[history(),...plugins]})}
  view.dispatch=tr=>{view.state=view.state.apply(tr)}
  return view
}
const ids=doc=>doc.content.content.map(n=>n.attrs.id)
test('move and undo an entire chapter with nested headings, a figure and table as one change',()=>{
  const view=modelView(manual)
  const outline=chapters(view.state.doc)
  assert.deepEqual(outline.map(c=>c.id),['assembly','control','wiring','inspection','next'])
  assert.equal(outline[1].end,outline[3].start)
  const original=manual.slice(outline[1].start,outline[1].end).toJSON()
  assert.ok(moveSection(view,'control','inspection',true))
  assert.deepEqual(ids(view.state.doc),['intro','assembly','inspection','end','control','body','picture','wiring','table','next'])
  const moved=chapters(view.state.doc).find(s=>s.id==='control')
  assert.deepEqual(view.state.doc.slice(moved.start,moved.end).toJSON(),original)
  assert.equal(view.state.doc.nodeAt(blockOffset(view.state.doc,'picture')).attrs.assetId,'diagram')
  assert.ok(undo(view.state,view.dispatch))
  assert.ok(view.state.doc.eq(manual))
  assert.ok(redo(view.state,view.dispatch))
  assert.equal(ids(view.state.doc)[4],'control')
})
test('reject illegal destinations and preserve preamble and separate parent chapters',()=>{
  const view=modelView(manual)
  for(const target of ['wiring','assembly','next','control','missing']) assert.equal(moveSection(view,'control',target,false),false)
  assert.ok(view.state.doc.eq(manual))
})
test('chapter fold is local decoration state and nested blocks remain addressable',()=>{
  const plugin=foldPlugin(),view=modelView(manual,[plugin])
  applyFold(view,new Set(['control']))
  assert.equal(plugin.getState(view.state).decorations.find().length,5)
  assert.ok(view.state.doc.eq(manual))
  assert.ok(blockOffset(view.state.doc,'table-heading') > blockOffset(view.state.doc,'control'))
  assert.equal(undo(view.state,view.dispatch),false)
  applyFold(view,new Set())
  assert.equal(plugin.getState(view.state).decorations.find().length,0)
})
test('duplicate assigns new persistent IDs and remaps links inside copied content only',()=>{
  const link=schema.mark('link',{href:'/p/manual#b-control'})
  const paragraph=schema.node('paragraph',{id:'source'},schema.text('跳转',[link]))
  const copied=duplicateFragment(Fragment.from([heading('control',2,'电控盒安装'),paragraph,schema.node('image',{id:'picture',assetId:'original-file'})]))
  const [h,p,img]=copied.content
  assert.notEqual(h.attrs.id,'control')
  assert.notEqual(p.attrs.id,'source')
  assert.equal(p.firstChild.marks[0].attrs.href,'#b-'+h.attrs.id)
  assert.notEqual(img.attrs.id,'picture')
  assert.equal(img.attrs.assetId,'original-file')
})

test('nested input persists only the edited paragraph and replays without changing an in-flight snapshot', () => {
  const rows = Array.from({length: 1000}, (_, i) => text('paragraph', 'cell-' + i, '单元格内容' + i))
  const doc = schema.node('doc', null, [
    heading('h', 1, '生产记录'), schema.node('table', {id: 't'}, rows), text('paragraph', 'footer', '底部'),
  ])
  const original = doc.toJSON()
  let cached = original
  let state = EditorState.create({schema, doc})
  const edits = []
  for (const input of ['新', '内容', '☀️']) {
    const pos = blockOffset(state.doc, 'cell-630') + 1
    const tr = state.tr.insertText(input, pos)
    const patch = blockEdit(state.doc, tr.doc, editedTextPath(tr))
    assert.deepEqual(patch.path, [1])
    assert.equal(patch.from, 630)
    assert.equal(patch.blocks.length, 1)
    assert.equal(patch.blocks[0].type, 'paragraph')
    assert.ok(JSON.stringify(patch).length < 256)
    assert.ok(matchesEdit(cached, state.doc, patch))
    const stale = structuredClone(cached)
    stale.content[1].attrs.id = 'different-table'
    assert.equal(matchesEdit(stale, state.doc, patch), false)
    cached = applyEdit(cached, patch)
    state = state.apply(tr)
    edits.push(structuredClone(patch))
    assert.deepEqual(cached, state.doc.toJSON())
    assert.equal(cached.content[1].content[631], original.content[1].content[631])
    assert.equal(cached.content[0], original.content[0])
  }
  assert.deepEqual(original, doc.toJSON())
  assert.deepEqual(edits.reduce(applyEdit, structuredClone(original)), structuredClone(cached))
})

test('structural edits, undo, and appended ID changes replay the final block positions', () => {
  const view = modelView(manual)
  let snapshot = manual.toJSON()
  const dispatch = view.dispatch
  view.dispatch = tr => {
    const before = view.state.doc
    dispatch(tr)
    const after = view.state.doc
    const patch = blockEdit(before, after)
    if (patch) {
      assert.ok(matchesEdit(snapshot, before, patch))
      snapshot = applyEdit(snapshot, patch)
    }
    assert.deepEqual(snapshot, after.toJSON())
  }
  assert.ok(moveSection(view, 'control', 'inspection', true))
  assert.ok(undo(view.state, view.dispatch))
  const tr = view.state.tr.insertText('A', 1)
  tr.setNodeMarkup(blockOffset(tr.doc, 'body'), null, {id: 'changed-id'})
  assert.equal(editedTextPath(tr), undefined)
  view.dispatch(tr)
  const pos = blockOffset(view.state.doc, 'body')
  assert.equal(pos, null)
  const replacement = text('paragraph', 'inserted', '新增')
  view.dispatch(view.state.tr.insert(0, replacement))
  const removed = view.state.tr.delete(0, replacement.nodeSize)
  const drifted = structuredClone(snapshot)
  drifted.content[1].attrs.id = 'wrong-next-block'
  assert.equal(matchesEdit(drifted, removed.before, blockEdit(removed.before, removed.doc)), false)
  view.dispatch(removed)
})

test('outline groups same-level siblings, hides folded descendants and shares large sibling lists', () => {
  const normal = outlineRows(chapters(manual), new Set())
  assert.deepEqual(normal.map(row => row.depth), [0, 1, 2, 1, 0])
  assert.equal(normal[1].siblings, normal[3].siblings)
  assert.equal(normal[3].index, 1)
  assert.deepEqual(outlineRows(chapters(manual), new Set(['assembly'])).map(row => row.chapter.id), ['assembly', 'next'])
  const headings = Array.from({length: 2000}, (_, i) => ({id: String(i), parent: 'h', level: i === 0 ? 3 : 2}))
  const rows = outlineRows(headings, new Set())
  assert.equal(rows[0].siblings.length, 1)
  assert.equal(rows[1].siblings.length, 1999)
  assert.equal(rows[1].siblings, rows.at(-1).siblings)
  assert.equal(rows.at(-1).index, 1998)
})

test('scroll tracking uses at most 13 layout reads for 4096 visible headings', () => {
  let reads = 0
  const headings = Array.from({length: 4096}, (_, i) => ({
    isConnected: true,
    getBoundingClientRect() { reads++; return {top: i * 10} },
  }))
  for (const [line, index] of [[-5, 0], [10, 1], [37291, 3729], [42000, 4095]]) {
    reads = 0
    assert.equal(headingAtLine(headings, line), headings[index])
    assert.ok(reads <= 13)
  }
  headings[2048].isConnected = false
  assert.equal(headingAtLine(headings, 10), undefined)
  assert.equal(headingAtLine([], 10), undefined)
})

test('long pages save only changed stable paragraphs and fall back on structural edits', () => {
  const content = Array.from({length: 1000}, () => text('paragraph', crypto.randomUUID(), '原文').toJSON())
  const base = {type: 'doc', content}
  const edit = (doc, from, id = content[from].attrs.id) =>
    applyEdit(doc, {from, removed: 1, blocks: [text('paragraph', id, '修改后').toJSON()]})
  const next = edit(edit(base, 900), 2)
  const patch = paragraphPatch(base, next)
  assert.deepEqual(patch.paragraphs.map(e => e.index), [2, 900])
  assert.ok(Buffer.byteLength(JSON.stringify(patch)) < 512)
  assert.equal(content[2].content[0].text, '原文')
  assert.equal(paragraphPatch(base, base), undefined)
  assert.equal(paragraphPatch(base, edit(base, 1, content[2].attrs.id)), undefined)
  assert.equal(paragraphPatch(base, {type: 'doc', content: content.slice(1)}), undefined)
  assert.equal(paragraphPatch(base, structuredClone(next)), undefined)
  const nested = manual.toJSON()
  assert.equal(paragraphPatch(nested, applyEdit(nested, {path: [6], from: 0, removed: 1, blocks: [content[0]]})), undefined)
  let many = base
  for (let i = 0; i < 64; i++) many = edit(many, i)
  assert.equal(paragraphPatch(base, many).paragraphs.length, 64)
  assert.equal(paragraphPatch(base, edit(many, 64)), undefined)
})

test('只在已分配 ID 的顶层段落内做单步编辑时跳过 ID 重算', () => {
  const state = EditorState.create({doc: manual})
  assert.equal(keepsParagraphId([state.tr.insertText('续', 2)]), true)
  assert.equal(keepsParagraphId([state.tr.delete(1, 3)]), true)
  assert.equal(keepsParagraphId([state.tr.insertText('中', 1, 3)]), true)
  assert.equal(keepsParagraphId([state.tr.split(2)]), false)
  assert.equal(keepsParagraphId([state.tr.insertText('中', 2).insertText('文', 3)]), false)
  assert.equal(keepsParagraphId([state.tr.insertText('中', 2).setMeta('y-sync$', {})]), false)
  assert.equal(keepsParagraphId([state.tr, state.tr.insertText('中', 2)]), false)
  const nested=blockOffset(manual, 'table')
  assert.equal(keepsParagraphId([state.tr.insertText('字',nested+2)]),false)
  const fresh=EditorState.create({schema})
  assert.equal(keepsParagraphId([fresh.tr.insertText('首字',1)]), false)
})

test('仅普通顶层段落的单步编辑和折叠文字光标可省略表格修复', () => {
  const state = EditorState.create({doc:manual})
  assert.equal(keepsTables([state.tr.insertText('新',2)]),true)
  const nested=blockOffset(manual,'table')
  assert.equal(keepsTables([state.tr.insertText('新',nested+2)]),false)
  assert.equal(keepsTables([state.tr.split(2)]),false)
  const range=state.tr.insertText('新',2)
  range.setSelection(TextSelection.create(range.doc,1,3))
  assert.equal(keepsTables([range]),false)
  const table=state.tr.insertText('新',2)
  table.setSelection(NodeSelection.create(table.doc,nested+1))
  assert.equal(keepsTables([table]),false)
  assert.equal(keepsTables([range,table]),false)
})
