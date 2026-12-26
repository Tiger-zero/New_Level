import {test} from 'node:test'
import assert from 'node:assert/strict'
import { foldToDepth, outlineTree, placeTopics } from '../web/mindMapLayout.ts'
import { imageLayout, imageScale, MapExportError, wrapLabel } from '../web/mindMapExport.ts'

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

test('层级按真实嵌套深度展开，手动折叠可形成自定义层级',()=>{
  const content=Array.from({length:6},(_,i)=>heading(String(i+1),i+1,'章节'))
  content.push(heading('a',1,'另一章'),heading('b',5,'跳级'))
  const {root,maxDepth,parents}=outlineTree({content},'标题')
  assert.equal(maxDepth,6)
  assert.deepEqual(foldToDepth(root,1),parents)
  for (let depth=1;depth<=6;depth++) {
    const {positions,level}=placeTopics(root,foldToDepth(root,depth))
    assert.equal(level,depth)
    assert.equal(positions.at(-1).topic.id,depth===1?'a':'b')
    assert.deepEqual(positions.filter(p=>p.branch===0).map(p=>p.depth),Array.from({length:depth},(_,i)=>i+1))
  }
  assert.equal(placeTopics(root,new Set(['a'])).level,undefined)
})

test('导出 PNG 时保留长标题中的中文和组合表情，层级折叠后不再为隐藏章节留白',()=>{
  const text='文章👩‍💻🖊️和标题'
  assert.deepEqual(wrapLabel(text,1,s=>[...s].length),['文','章','👩‍💻','🖊️','和','标','题'])
  const {root}=outlineTree({content:[heading('a',1,'章'),heading('b',2,text.repeat(20)),heading('c',1,'下一章')]},'图')
  const measure=s=>[...s].length*14
  const full=imageLayout(placeTopics(root,new Set()).positions,measure)
  const folded=imageLayout(placeTopics(root,new Set(['a'])).positions,measure)
  assert.ok(full.w>folded.w && full.h>folded.h)
  const [,a,b,c]=full.boxes.values()
  assert.equal(b.lines.join(''),text.repeat(20))
  assert.equal(a.y,b.y)
  assert.ok(b.y+b.height/2<c.y-c.height/2)
  assert.equal(folded.boxes.size,3)
})

test('PNG 默认两倍清晰度，限制像素总量和边长，超大导图拒绝分配画布',()=>{
  assert.equal(imageScale(2200,960),2)
  const scale=imageScale(1900,6000)
  assert.ok(scale>=1 && scale<2)
  assert.ok(Math.floor(1900*scale)*Math.floor(6000*scale)<=12_000_000)
  assert.throws(()=>imageScale(900,9000),MapExportError)
  assert.throws(()=>imageScale(1900,8000),MapExportError)
  const {root}=outlineTree({content:Array.from({length:120},(_,i)=>heading(String(i),1,'标题'))},'图')
  assert.throws(()=>imageLayout(placeTopics(root,new Set()).positions,s=>s.length*14),/导图过大/)
})
