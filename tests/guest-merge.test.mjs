import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Schema } from '@tiptap/pm/model'
import { mergeGuest } from '../web/editor/mergeGuest.ts'

const attrs = {id: {default: null}}
const schema = new Schema({
  nodes: {
    doc: {content:'block+'}, text: {},
    paragraph: {group:'block', content:'text*', attrs},
    heading: {group:'block', content:'text*', attrs},
    table: {group:'block', content:'tableRow+', attrs},
    tableRow: {content:'tableCell+', attrs},
    tableCell: {content:'paragraph+', attrs:{...attrs, colspan:{default:1}}},
    taskList: {group:'block', content:'taskItem+', attrs},
    taskItem: {content:'paragraph+', attrs:{...attrs, checked:{default:false}}},
  },
  marks: {bold:{}},
})
const doc = (...children) => schema.node('doc',null,children)
const p = (id,text,bold = false) => schema.node('paragraph',{id},
  schema.text(text, bold ? [schema.mark('bold')] : []))
const table = (a,b,span = 1) => schema.node('table',{id:'t'},schema.node('tableRow',{id:'r'},[
  schema.node('tableCell',{id:'c1',colspan:span},p('p1',a)),
  schema.node('tableCell',{id:'c2'},p('p2',b)),
]))
const tasks = (a,b,label = '预约') => schema.node('taskList',{id:'list'},[
  schema.node('taskItem',{id:'first',checked:a},p('first-text',label)),
  schema.node('taskItem',{id:'last',checked:b},p('last-text','出发')),
])
function proposal(base,local,remote,expected) {
  const originals = [base,local,remote].map(n => JSON.stringify(n))
  for (const result of [mergeGuest(base,local,remote),mergeGuest(base,remote,local)]) {
    if (expected === null) assert.equal(result,null)
    else {
      assert(result?.eq(expected))
      result.check()
    }
  }
  assert.deepEqual([base,local,remote].map(n => JSON.stringify(n)),originals)
}

test('独立段落保留格式和文字，共同修改只应用一次', () => {
  const body = (text,bold,last) => doc(p('a',text),p('b','标题',bold),p('c',last))
  proposal(body('旧',false,'草稿'),body('新',false,'完成'),body('旧',true,'完成'),body('新',true,'完成'))
})
test('同一表格不同单元格、同一清单不同待办可合并', () => {
  proposal(doc(table('一','二'),tasks(false,false)),doc(table('甲','二'),tasks(true,false)),
    doc(table('一','乙'),tasks(false,true)),doc(table('甲','乙'),tasks(true,true)))
})
test('同一段落的文字和格式冲突、同一待办改名及勾选都交由人工处理', () => {
  const base = doc(p('a','原文'))
  proposal(base,doc(p('a','新原文')),doc(p('a','原文改')),null)
  proposal(base,doc(p('a','新原文')),doc(p('a','原文',true)),null)
  proposal(doc(tasks(false,false)),doc(tasks(true,false)),doc(tasks(false,false,'取消预约')),null)
})
test('同时编辑时拒绝兄弟换序、增删、替换、改类型或调整表格结构', () => {
  const a = p('a','原文'), b = p('b','小节')
  const base = doc(a,b,table('一','二')), other = doc(a,b,table('一','新'))
  for (const nodes of [[b,a],[a],[a,b,p('c','新增')],[a,p('z','小节')],
    [a,schema.node('heading',{id:'b'},schema.text('小节'))]]) {
    proposal(base,doc(...nodes,table('一','二')),other,null)
  }
  proposal(base,doc(a,b,table('一','二',2)),doc(p('a','变化'),b,table('一','二')),null)
  proposal(base,doc(b,a,table('一','二')),doc(a,table('一','二'),b),null)
})
test('单方变更或双方相同可直接采用，重复或缺失的块 ID 始终拒绝', () => {
  const a = p('a','原文'), b = p('b','小节')
  const base = doc(a,b), next = doc(b,a)
  proposal(base,base,next,next)
  proposal(base,next,next,next)
  for (const invalid of [doc(a,a),doc(a,p(null,'未编号')),doc(p('P2','重复'),table('一','二'))]) {
    proposal(base,invalid,base,null)
    proposal(invalid,invalid,invalid,null)
  }
})
