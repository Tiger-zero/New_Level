import {test} from 'node:test'
import assert from 'node:assert/strict'
import {getSchema} from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import {TaskItem, TaskList} from '@tiptap/extension-list'
import UniqueID from '@tiptap/extension-unique-id'
import {EditorState} from '@tiptap/pm/state'
import {menuOptions,typedCommand} from '../web/editor/commands.ts'
import {convertBlock} from '../web/editor/blockActions.ts'

const schema=getSchema([StarterKit, TaskList, TaskItem.configure({nested:true}),
  UniqueID.configure({types:['paragraph','heading','taskList','taskItem']})])
const id=()=>crypto.randomUUID()
const resolve=(doc, offset=0)=>doc.resolve(doc.content.size-1-offset)
const first=text=>{
  const doc=schema.node('doc',null,schema.node('paragraph',null,schema.text(text)))
  return menuOptions(typedCommand(resolve(doc)),new Map())[0].key
}

test('新建子页别名与页面目录命令互不干扰，/zh 只列转换项',()=>{
  for (const alias of ['/ym','/page','/页面','/yemian']) assert.equal(first(alias),'page')
  assert.equal(first('/ymml'),'toc')
  assert.equal(first('标题 /zhh2'),'convert:h2')
  assert.equal(first('清单 /zhdb'),'convert:taskList')
  assert.equal(first('正文 /zhwb'),'convert:paragraph')
  assert.equal(first('步骤 /zhszlb'),'convert:orderedList')
  assert.equal(first('摘录 /zhyswz'),'convert:blockquote')
})

test('原位转换只移除触发串和一个分隔空格，保留段内格式、锚点和余下文字',()=>{
  for (const type of ['paragraph','heading']) {
    const original=schema.node(type,{id:id()},[
      schema.text('检查备份',[schema.mark('bold'),schema.mark('link',{href:'https://example.org'})]),
      schema.text('  /zhdb周末'),
    ])
    const doc=schema.node('doc',null,original)
    const cursor=resolve(doc,2)
    const command=typedCommand(cursor)
    const tr=convertBlock(EditorState.create({schema,doc}),0,'taskList',{start:command.start,end:cursor.pos})
    const text=tr.doc.firstChild.firstChild.firstChild
    assert.equal(text.textContent,'检查备份 周末')
    assert.equal(text.attrs.id,original.attrs.id)
    assert.equal(text.firstChild.marks.length,2)
    assert(text.firstChild.eq(original.firstChild))
  }
})
