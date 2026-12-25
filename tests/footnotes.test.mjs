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
