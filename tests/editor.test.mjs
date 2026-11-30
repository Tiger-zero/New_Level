import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Schema, Fragment } from '@tiptap/pm/model'
import { EditorState } from '@tiptap/pm/state'
import { history, undo, redo } from '@tiptap/pm/history'
import { chapters, moveSection, blockOffset, duplicateFragment, foldPlugin, applyFold } from '../web/editor/sections.ts'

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
