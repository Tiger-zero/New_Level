import assert from 'node:assert/strict'
import {after, test} from 'node:test'
import {Schema} from '@tiptap/pm/model'
import {EditorState, NodeSelection, TextSelection} from '@tiptap/pm/state'
import {initProseMirrorDoc, prosemirrorToYDoc, ySyncPlugin, ySyncPluginKey} from '@tiptap/y-tiptap'
import {Doc, applyUpdate, encodeStateAsUpdate} from 'yjs'
import {createServer} from 'vite'
import {isRemotePlainParagraph} from '../web/editor/remoteParagraph.js'
import {applyFold, editedTextPath, foldPlugin, keepsParagraphId} from '../web/editor/sections.ts'
import {footnotePlugin, notesOf} from '../web/editor/footnotes.ts'

const server=await createServer({configFile:false,logLevel:'silent',server:{middlewareMode:true,hmr:false},appType:'custom',optimizeDeps:{noDiscovery:true,include:[]}})
after(()=>server.close())
const {listFolding}=await server.ssrLoadModule('/web/editor/foldLists.ts')
if (typeof sessionStorage==='undefined') {
  globalThis.sessionStorage={setItem(){}}
  after(()=>{delete globalThis.sessionStorage})
}
const {excerptPlugin}=await server.ssrLoadModule('/web/editor/embeds.ts')

const attrs={id:{default:null}}
const schema=new Schema({nodes:{
  doc:{content:'block+'}, text:{group:'inline'},
  paragraph:{group:'block',content:'inline*',attrs},
  heading:{group:'block',content:'inline*',attrs:{...attrs,level:{default:1}}},
  footnote:{group:'block',content:'inline*',attrs},
  hardBreak:{group:'inline',inline:true},
  bulletList:{group:'block',content:'listItem+'},
  listItem:{content:'paragraph bulletList?',attrs},
},marks:{link:{attrs:{href:{}}},bold:{}}})
const id=()=>crypto.randomUUID()
const p=(text,key=id())=>schema.node('paragraph',{id:key},text ? schema.text(text) : undefined)
const linked=(text,href)=>schema.node('paragraph',{id:id()},schema.text(text,[schema.mark('link',{href})]))
const list=content=>schema.node('bulletList',null,schema.node('listItem',{id:id()},content))

test('Yjs 远端整段替换保留后续脚注、原文卡片和折叠列表的位置与控件', t=>{
  const noteId=id(), heading=id()
  const doc=schema.node('doc',null,[
    schema.node('heading',{id:heading},schema.text('标题')),
    ...Array.from({length:200},()=>p('正文')),
    linked('※','#b-'+noteId), linked('嵌入原文','/p/'+id()+'#b-'+id()),
    list([p('父级'),list(p('子级'))]),
    schema.node('footnote',{id:noteId},schema.text('说明')),
  ])
  const sender=prosemirrorToYDoc(doc,'default'), receiver=new Doc()
  applyUpdate(receiver,encodeStateAsUpdate(sender))
  const root=receiver.getXmlFragment('default')
  const initial=initProseMirrorDoc(root,schema)
  const sync=ySyncPlugin(root,{mapping:initial.mapping})
  const notes=footnotePlugin(), folded=foldPlugin(), lists=listFolding('owner','page'), excerpts=excerptPlugin('page',()=>{})
  const plugins=[sync,notes,folded,lists,excerpts]
  let incoming
  const view={
    state:EditorState.create({doc:initial.doc,plugins}),
    hasFocus:()=>false,
    dispatch(tr) {
      const previous=view.state
      // Count scans inside the plugins only. Yjs has already resolved the
      // receiver's selection before dispatching the transaction.
      const scans=[]
      if (tr.getMeta(ySyncPluginKey)?.isChangeOrigin) {
        if (!incoming)
          for (const name of ['forEach','descendants']) scans.push(t.mock.method(tr.doc,name))
        incoming=tr
      }
      view.state=previous.apply(tr)
      for(const scan of scans) {
        assert.equal(scan.mock.callCount(),0)
        scan.mock.restore()
      }
      syncView.update(view,previous)
    },
  }
  const syncView=sync.spec.view(view)
  t.after(()=>{syncView.destroy();sender.destroy();receiver.destroy()})
  const index=notes.getState(view.state)
  const ref=index.notes.get(noteId).refs[0]
  view.dispatch(view.state.tr.setMeta(notes,{id:noteId,from:ref}))
  const widgets=()=>[notes.getState(view.state).decorations.find()[0],
    lists.getState(view.state).marks.find()[0],excerpts.getState(view.state).find()[0]]
  const before=widgets()
  const text=sender.getXmlFragment('default').get(100).get(0)
  function send(value) {
    text.insert(text.length,value)
    applyUpdate(receiver,encodeStateAsUpdate(sender),'peer')
    assert.equal(isRemotePlainParagraph(incoming),true)
    assert.equal(editedTextPath(incoming),undefined)
    assert.equal(keepsParagraphId([incoming]),false)
  }
  send('续写')
  assert.equal(view.state.doc.child(100).textContent,'正文续写')
  const updated=notes.getState(view.state)
  assert.equal(updated.labels,index.labels)
  assert.equal(updated.last.get(noteId),ref+2)
  assert.deepEqual(updated.notes,notesOf(view.state.doc))
  widgets().forEach((widget,i)=>{
    assert.equal(widget.from,before[i].from+2)
    assert.equal(widget.type,before[i].type)
  })
  // A replaced hidden paragraph must not reappear after mapping drops its decoration.
  applyFold(view,new Set([heading]))
  const marks=folded.getState(view.state).decorations.find()
  send('改')
  const next=folded.getState(view.state).decorations.find()
  assert.equal(next.length,marks.length)
  assert.equal(next[100].from,marks[100].from)
  assert.equal(next[100].to,marks[100].to+1)
})

test('非协作、选区、标记、结构、撤销和标识变化均保留通用路径',()=>{
  const paragraph=p('原文'), key=paragraph.attrs.id
  const state=EditorState.create({doc:schema.node('doc',null,[paragraph,p('后文')])})
  const replace=(node=p('新',key))=>state.tr.replaceWith(0,paragraph.nodeSize,node)
  const remote=(tr,meta={})=>tr.setMeta(ySyncPluginKey,{isChangeOrigin:true,...meta})
  assert.equal(isRemotePlainParagraph(remote(replace())),true)
  assert.equal(isRemotePlainParagraph(remote(replace(p('',key)))),true)
  const range=replace(), node=replace()
  const nested=EditorState.create({doc:schema.node('doc',null,[list(paragraph)])})
  const nestedTr=nested.tr.replaceWith(2,2+paragraph.nodeSize,p('新',key))
  for(const tr of [
    replace(), remote(replace(),{isChangeOrigin:false}), remote(replace(),{isUndoRedoOperation:true}),
    remote(replace(),{snapshot:{}}), remote(replace(),{binding:{}}), remote(replace()).setMeta('appendedTransaction',state.tr),
    remote(range.setSelection(TextSelection.create(range.doc,1,2))),
    remote(node.setSelection(NodeSelection.create(node.doc,0))),
    remote(replace(p('换标识'))), remote(replace(p('无标识',null))), remote(nestedTr),
    remote(replace().setStoredMarks([schema.mark('bold')])),
    remote(replace(schema.node('heading',{id:key},schema.text('标题')))),
    remote(replace(schema.node('paragraph',{id:key},schema.text('粗体',[schema.mark('bold')])))),
    remote(replace(schema.node('paragraph',{id:key},schema.node('hardBreak')))),
    remote(replace().insertText('多步',1)),remote(state.tr.insertText('行内',1)),
    remote(state.tr.replaceWith(0,state.doc.content.size,[p('新',key),p('后文')])),
  ]) assert.equal(isRemotePlainParagraph(tr),false)
})

test('整段添加或移除链接时重建脚注和私有摘录，不保留失效装饰',()=>{
  const noteId=id(), paragraph=p('原文')
  const notes=footnotePlugin(), excerpts=excerptPlugin('page',()=>{})
  const doc=schema.node('doc',null,[paragraph,schema.node('footnote',{id:noteId},schema.text('来源'))])
  let state=EditorState.create({doc,plugins:[notes,excerpts]})
  function change(block) {
    const replacement=schema.node('paragraph',paragraph.attrs,block.content)
    const tr=state.tr.replaceWith(0,state.doc.firstChild.nodeSize,replacement)
      .setMeta(ySyncPluginKey,{isChangeOrigin:true})
    assert.equal(isRemotePlainParagraph(tr),false)
    state=state.apply(tr)
    assert.deepEqual(notes.getState(state).notes,notesOf(state.doc))
  }
  change(linked('※','#b-'+noteId))
  assert.equal(notes.getState(state).notes.get(noteId).refs.length,1)
  change(linked('嵌入原文','/p/'+id()+'#b-'+id()))
  assert.equal(notes.getState(state).notes.get(noteId).refs.length,0)
  assert.equal(excerpts.getState(state).find().length,1)
  change(paragraph)
  assert.equal(excerpts.getState(state).find().length,0)
})
