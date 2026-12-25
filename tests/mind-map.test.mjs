import {test} from 'node:test'
import assert from 'node:assert/strict'
import { outlineTree, placeTopics } from '../web/mindMapLayout.ts'

const heading=(id,level,text)=>({type:'heading',attrs:{id,level},content:[{type:'text',text}]})
test('导图按顶层标题和块 ID 定位，跳级、重名、空标题与折叠不改变正文',()=>{
  const doc={type:'doc',content:[heading('a',1,'同名'),heading('b',3,'同名'),heading('c',2,''),
    {type:'blockquote',content:[heading('ignored',1,'引用中的标题')]},heading('d',1,'结尾')]}
  const before=structuredClone(doc)
  const {root,count,parents}=outlineTree(doc,'文档')
  assert.equal(count,4)
  assert.deepEqual([...parents],['a'])
  assert.equal(root.children[0].children[1].label,'未命名章节')
  const {rows,columns,positions}=placeTopics(root,new Set())
  assert.equal(rows,3)
  assert.equal(columns,3)
  assert.deepEqual(positions.map(({topic,depth,row})=>[topic.id,depth,row]),[
    ['',0,1.25],['a',1,.5],['b',2,0],['c',2,1],['d',1,2],
  ])
  assert.deepEqual(placeTopics(root,parents).positions.map(p=>p.topic.id),['','a','d'])
  assert.deepEqual(doc,before)
})
