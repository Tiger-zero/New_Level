import {test} from 'node:test'
import assert from 'node:assert/strict'
import {slidesFor} from '../web/slides.ts'

test('演示忽略头尾和连续空白页，支持从阅读位置开始，且不改源文档',()=>{
  const rule={type:'horizontalRule'}, blank={type:'paragraph'}
  const first={type:'heading',attrs:{id:'one'}}, second={type:'image',attrs:{id:'two'}}
  const doc={type:'doc',content:[rule,first,rule,blank,rule,second,rule]}
  const before=structuredClone(doc)
  const {slides,initial}=slidesFor(doc,'two')
  assert.deepEqual(slides.map(s=>s.content),[[first],[second]])
  assert.equal(initial,1)
  assert.deepEqual(doc,before)
  assert.equal(slidesFor({type:'doc',content:[rule]}).slides.length,1)
})

test('可凭表格行 ID 从当前表格所在页开始演示',()=>{
  const table={type:'table',content:[{type:'tableRow',attrs:{id:'row'}}]}
  const doc={type:'doc',content:[{type:'heading'},{type:'horizontalRule'},table]}
  assert.equal(slidesFor(doc,'row').initial,1)
})

test('自动演示按 H1 和 H2 分页，保留手动分页，忽略嵌套标题和分割线',()=>{
  const heading=(id,level)=>({type:'heading',attrs:{id,level},content:[{type:'text',text:'同名标题'}]})
  const first=heading('a',1), second=heading('b',2), sub=heading('c',3), rule={type:'horizontalRule'}
  const quote={type:'blockquote',content:[heading('d',1),rule]}
  const doc={type:'doc',content:[first,quote,second,sub,rule,quote]}
  const before=structuredClone(doc)
  const {slides,initial}=slidesFor(doc,'c','auto')
  assert.deepEqual(slides.map(s=>s.content),[[first,quote],[second,sub],[quote]])
  assert.equal(initial,1)
  assert.deepEqual(slidesFor(doc,'d','continuous'),{slides:[doc],initial:0})
  assert.deepEqual(doc,before)
  const deep={type:'doc',content:[sub,heading('e',6),heading('f',3)]}
  assert.equal(slidesFor(deep,'f','auto').initial,1)
  assert.equal(slidesFor({type:'doc',content:[quote,rule,quote]},'','auto').slides.length,2)
})
