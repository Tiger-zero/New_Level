import {test} from 'node:test'
import assert from 'node:assert/strict'
import {getSchema, Node} from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import UniqueID from '@tiptap/extension-unique-id'
import {EditorState} from '@tiptap/pm/state'
import {history, undo} from '@tiptap/pm/history'
import {Footnote, footnotePlugin, insertFootnote, notesOf} from '../web/editor/footnotes.ts'

const schema=getSchema([Node.create({name:'doc',topNode:true,content:'(block | footnote)+'}),
  StarterKit.configure({document:false}),Footnote,
  UniqueID.configure({types:['paragraph','footnote']})])
const id=()=>crypto.randomUUID()
const paragraph=text=>schema.node('paragraph',{id:id()},schema.text(text))
const start=()=>EditorState.create({doc:schema.node('doc',null,[paragraph('甲'),paragraph('乙')]),plugins:[history(),footnotePlugin()]})
const at=(doc,pos)=>({doc,from:pos,to:pos})

test('新增脚注与引用可一次撤销，选区变化不覆盖他人编辑',()=>{
  let state=start()
  const initial=state.doc, range=at(initial,2)
  state=state.apply(insertFootnote(state,range,'','甲文献\n上册'))
  assert.equal(state.doc.lastChild.child(1).type.name,'hardBreak')
  assert.equal(state.doc.firstChild.textContent,'甲※')
  assert.equal(state.selection.from,3)
  assert.equal(insertFootnote(state,range,'','不同步'),undefined)
  assert.equal(insertFootnote(state,at(state.doc,2),id(),''),undefined)
  assert(undo(state,tr=>{state=state.apply(tr)}))
  assert(state.doc.eq(initial))
})

test('按出现顺序编号，移动段落后重新排序，删除单处引用不移除脚注',()=>{
  let state=start()
  const insert=(pos,text,reuse='')=>{
    state=state.apply(insertFootnote(state,at(state.doc,pos),reuse,text))
    return state.doc.lastChild.attrs.id
  }
  const first=insert(5,'第一本')
  const second=insert(2,'第二本')
  insert(3,'',second)
  const {doc}=state
  const notes=notesOf(doc)
  assert.equal(notes.get(second).number,1)
  assert.equal(notes.get(first).number,2)
  assert.equal(notes.get(second).refs.length,2)
  const moved=schema.node('doc',null,[doc.child(1),doc.child(0),doc.child(2),doc.child(3)])
  const sorted=notesOf(moved)
  assert.equal(sorted.get(first).number,1)
  assert.equal(sorted.get(second).number,2)
  assert.equal(notesOf(state.apply(state.tr.delete(2,3)).doc).get(second).refs.length,1)
  assert.equal(notesOf(state.apply(state.tr.delete(2,4)).doc).get(second).number,0)
})

test('浏览器和协作端传入带脚注链接的续写时，仅标记保留链接，其他样式与普通链接不变',()=>{
  let state=start()
  state=state.apply(insertFootnote(state,at(state.doc,2),'','出处'))
  const marker=state.doc.firstChild.lastChild
  const bold=schema.mark('bold')
  const fragment=schema.text('前※续※尾',[...marker.marks,bold])
  state=state.apply(state.tr.replaceWith(2,3,fragment))
  const pieces=state.doc.firstChild.content.content.slice(1)
  assert.deepEqual(pieces.map(n=>n.text),['前','※','续','※','尾'])
  assert.deepEqual(pieces.map(n=>!!schema.marks.link.isInSet(n.marks)),[false,true,false,true,false])
  assert(pieces.every(n=>bold.isInSet(n.marks)))
  assert.equal(notesOf(state.doc).get(state.doc.lastChild.attrs.id).refs.length,2)
  const ordinary=schema.text('网址※续',[schema.mark('link',{href:'https://example.com/'})])
  state=state.apply(state.tr.insert(1,ordinary))
  assert(state.doc.firstChild.firstChild.eq(ordinary))
})

test('普通输入只映射已有脚注及返回位置，插删后与完整索引一致',()=>{
  const plugin=footnotePlugin()
  const doc=schema.node('doc',null,[paragraph('甲'),paragraph('乙'),paragraph('丙')])
  let state=EditorState.create({doc,plugins:[plugin]})
  state=state.apply(insertFootnote(state,at(state.doc,8),'','出处'))
  const before=plugin.getState(state)
  const note=before.notes.values().next().value
  state=state.apply(state.tr.setMeta(plugin,{id:note.id,from:note.refs[0]}))
  const widget=before.decorations.find().find(d=>d.spec.key?.startsWith('note-ref-'))
  for (const tr of [s=>s.tr.insertText('中文',2),s=>s.tr.insertText('新',1,2),s=>s.tr.delete(1,3)]) {
    state=state.apply(tr(state))
    const index=plugin.getState(state)
    assert.deepEqual(index.notes,notesOf(state.doc))
    const ref=index.notes.get(note.id).refs[0]
    assert.equal(index.last.get(note.id),ref)
    // Mapping keeps the existing button renderer, even when its position moves.
    const mapped=index.decorations.find().find(d=>d.spec.key===widget.spec.key)
    assert.equal(mapped.from,ref)
    assert.equal(mapped.type,widget.type)
  }
  assert.equal(note.refs[0],8)
  const index=plugin.getState(state)
  const atNote=index.notes.get(note.id).pos+1
  state=state.apply(state.tr.insertText('新',atNote))
  assert.equal(plugin.getState(state).notes.get(note.id).text,'新出处')
  const ref=index.notes.get(note.id).refs[0]
  state=state.apply(state.tr.delete(ref,ref+1))
  assert.deepEqual(plugin.getState(state).notes,notesOf(state.doc))
  assert.equal(plugin.getState(state).last.has(note.id),false)
  assert.equal(plugin.getState(state).decorations.find().length,1)
})

test('单步插入引用、链接续写与撤销后，脚注编号与链接格式保持正确',()=>{
  const plugin=footnotePlugin()
  let state=EditorState.create({doc:start().doc,plugins:[plugin,history()]})
  state=state.apply(insertFootnote(state,at(state.doc,5),'','出处'))
  const marker=state.doc.child(1).lastChild
  const noteId=state.doc.lastChild.attrs.id
  state=state.apply(state.tr.insert(1,marker))
  assert.deepEqual(plugin.getState(state).notes.get(noteId).refs,[1,6])
  state=state.apply(state.tr.insert(2,schema.text('续写',marker.marks)))
  assert.equal(state.doc.firstChild.firstChild.text,'※')
  assert.equal(state.doc.firstChild.child(1).marks.length,0)
  assert.deepEqual(plugin.getState(state).notes,notesOf(state.doc))
  assert(undo(state,tr=>{state=state.apply(tr)}))
  assert.deepEqual(plugin.getState(state).notes,notesOf(state.doc))
})

test('长文连续输入复用脚注装饰，访问时才解析嵌套、相邻和复用引用的精确位置', t=>{
  const plugin=footnotePlugin(), noteId=id(), unused=id()
  const mark=schema.mark('link',{href:'#b-'+noteId})
  const nested=schema.node('paragraph',{id:id()},[schema.text('正文之前'),schema.text('※※',[mark])])
  const repeated=schema.node('paragraph',{id:id()},[schema.text('后文'),schema.text('※',[mark])])
  const doc=schema.node('doc',null,[
    schema.node('blockquote',null,[nested]),...Array.from({length:100},()=>paragraph('另一段')),
    repeated,schema.node('footnote',{id:noteId},schema.text('说明')),schema.node('footnote',{id:unused}),
  ])
  let state=EditorState.create({doc,plugins:[plugin]})
  const first=plugin.getState(state)
  const second=first.notes.get(noteId).refs[1]
  state=state.apply(state.tr.setMeta(plugin,{id:noteId,from:second}))
  const original=first.decorations.find().map(d=>d.type)
  const find=t.mock.method(Object.getPrototypeOf(first.decorations),'find')
  for (let i=0;i<40;i++) state=state.apply(state.tr.insertText('新',3))
  const index=plugin.getState(state)
  assert.equal(find.mock.callCount(),0)
  assert.equal(index.labels,first.labels)
  assert.equal(index.last.get(noteId),second+40)
  assert.deepEqual(index.notes,notesOf(state.doc))
  assert.equal(index.notes.get(noteId).refs[1],second+40)
  assert.equal(find.mock.callCount(),1)
  assert.equal(first.notes.get(noteId).refs[1],second)
  const mapped=index.decorations.find()
  assert.equal(mapped.length,original.length)
  mapped.forEach((d,i)=>assert.equal(d.type,original[i]))
})

test('相邻插删、跨步修改和撤销后，脚注位置与全量重建相同，删除跳转点会清除返回位置',()=>{
  const plugin=footnotePlugin(), noteId=id()
  const mark=schema.mark('link',{href:'#b-'+noteId})
  const cited=schema.node('paragraph',{id:id()},[schema.text('甲乙丙'),schema.text('※※',[mark])])
  const doc=schema.node('doc',null,[cited,paragraph('另段'),schema.node('footnote',{id:noteId},schema.text('说明'))])
  let state=EditorState.create({doc,plugins:[plugin,history()]})
  const apply=tr=>{
    state=state.apply(tr)
    const index=plugin.getState(state)
    const expected=notesOf(state.doc)
    assert.deepEqual(index.notes,expected)
    const note=expected.get(noteId), widgets=index.decorations.find()
    assert.deepEqual(widgets.filter(d=>d.spec.noteRef===noteId).map(d=>d.from),note.refs)
    assert.equal(widgets.find(d=>d.spec.noteBack===noteId).from,note.pos+1)
    return note.refs
  }
  const refs=apply(state.tr.insertText('改',2))
  apply(state.tr.setMeta(plugin,{id:noteId,from:refs[1]}))
  const after=apply(state.tr.insert(refs[1],schema.text('续',[mark])))
  assert.equal(state.doc.firstChild.child(2).marks.length,0)
  assert.equal(plugin.getState(state).last.get(noteId),after[1])
  const moved=apply(state.tr.delete(1,after[0]).insertText('前言',1))
  assert.equal(plugin.getState(state).last.get(noteId),moved[1])
  apply(state.tr.delete(moved[1],moved[1]+1))
  assert.equal(plugin.getState(state).last.has(noteId),false)
  assert(undo(state,apply))
})
