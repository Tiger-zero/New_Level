import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getSchema } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { TableKit } from '@tiptap/extension-table'
import { TaskItem, TaskList } from '@tiptap/extension-list'
import UniqueID from '@tiptap/extension-unique-id'
import { history, undo } from '@tiptap/pm/history'
import { EditorState, TextSelection } from '@tiptap/pm/state'
import { TableMap } from '@tiptap/pm/tables'
import { Doc, applyUpdate, encodeStateAsUpdate } from 'yjs'
import { prosemirrorToYXmlFragment, yDocToProsemirrorJSON } from '@tiptap/y-tiptap'
import { snippets, commitBlock, convertBlock, insertSnippet, splitDistinctCells } from '../web/editor/blockActions.ts'
import { toggleInRoom, findTask } from '../web/editor/tasks.ts'

const schema = getSchema([StarterKit,TableKit,TaskList,TaskItem.configure({nested:true}),
  UniqueID.configure({types:['paragraph','heading','blockquote','taskList','taskItem','table','tableRow','tableCell']})])
const id = () => crypto.randomUUID()
function node(type, content, attrs) {
  return schema.node(type,{id:id(), ...attrs},content)
}
function viewOf(...blocks) {
  const doc = schema.node('doc',null,blocks)
  const view = {state:EditorState.create({schema,doc,plugins:[history()]}),editable:true}
  view.dispatch = tr => { view.state=view.state.apply(tr) }
  return view
}

test('snippets have disjoint IDs, preserve surrounding text, and undo one insertion at a time', () => {
  const view = viewOf(node('paragraph',schema.text('前 /snippet后')))
  commitBlock(view,insertSnippet(view.state,3,11,snippets[0]))
  const once = view.state.doc
  assert.equal(once.firstChild.textContent,'前 ')
  assert.equal(once.lastChild.textContent,'后')
  const end = once.content.size
  commitBlock(view,insertSnippet(view.state,end,end,snippets[0]))
  const tasks = []
  view.state.doc.descendants(n=>{ if(n.type.name==='taskItem') tasks.push(n.attrs.id) })
  assert.equal(new Set(tasks).size,6)
  assert(undo(view.state,view.dispatch))
  assert(view.state.doc.eq(once))
})

test('conversion keeps inline links and paragraph anchors and rejects lossy targets', () => {
  const href='https://example.org'
  const p=node('paragraph',schema.text('资料',[schema.mark('link',{href})]))
  const view = viewOf(p)
  for (const key of ['h1','h6','blockquote','taskList']) {
    const change=convertBlock(view.state,0,key)
    commitBlock(view,change)
    let textBlock
    view.state.doc.descendants(node=>{if(node.isTextblock) textBlock=node})
    assert.equal(textBlock.attrs.id,p.attrs.id)
    assert.equal(textBlock.firstChild.marks[0].attrs.href,href)
    assert(undo(view.state,view.dispatch))
    assert(view.state.doc.firstChild.eq(p))
  }
  assert.equal(convertBlock(view.state,0,'image'),undefined)
})

test('split gives every cell a distinct identity and preserves resized widths', () => {
  const cell=node('tableCell',node('paragraph'),{rowspan:2,colspan:2,colwidth:[123,231]})
  const view=viewOf(node('table',[node('tableRow',[cell]),node('tableRow',[])]))
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc,4)))
  assert(splitDistinctCells(view))
  const result=view.state.doc.firstChild
  assert.equal(TableMap.get(result).problems,null)
  const ids=[]
  result.descendants(n=>{if(n.type.name==='tableCell') ids.push(n.attrs.id)})
  assert.equal(new Set(ids).size,4)
  assert.equal(ids[0],cell.attrs.id)
  assert.deepEqual(result.child(1).child(1).attrs.colwidth,[231])
})

test('a one-attribute Yjs task change keeps concurrent text and refuses stale toggles', () => {
  const item=node('taskItem',node('paragraph',schema.text('写作')))
  const task={id:item.attrs.id,text:'写作',checked:false}
  const doc=schema.node('doc',null,[node('taskList',item)])
  const a=new Doc(), b=new Doc()
  try {
    prosemirrorToYXmlFragment(doc,a.getXmlFragment('default'))
    applyUpdate(b,encodeStateAsUpdate(a))
    b.getXmlFragment('default').get(0).get(0).get(0).get(0).insert(0,'每日')
    assert.throws(()=>toggleInRoom(b,task),/已变更/)
    toggleInRoom(a,task)
    assert.throws(()=>toggleInRoom(a,task),/已变更/)
    applyUpdate(b,encodeStateAsUpdate(a))
    const current=findTask(yDocToProsemirrorJSON(b,'default'),task.id)
    assert.equal(current.attrs.checked,true)
    assert.equal(current.content[0].content[0].text,'每日写作')
  } finally { a.destroy(); b.destroy() }
})
