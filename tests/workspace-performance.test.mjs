import assert from 'node:assert/strict'
import { test } from 'node:test'
import { offlineHits, searchDelay } from '../web/searchResults.ts'

function cached(id, count) {
  return { id, doc: { content: Array.from({length: count}, (_, i) => ({
    type:'paragraph', attrs: {id:id + i}, content:[{text:'电控盒 ' + i}],
  })) } }
}
const pages = new Map([['a', {id:'a', title:'电控盒'}], ['b', {id:'b', title:'子页'}]])

test('离线搜索保留标题和块顺序，不截断长页，忽略范围外副本', async () => {
  assert(searchDelay('盒') > searchDelay('电控盒'))
  assert.equal(searchDelay('📦盒'), searchDelay('盒'))
  const partial = []
  async function* entries() { yield cached('a', 1200); yield cached('outside', 3); yield cached('b', 1) }
  const hits = await offlineHits(entries(), pages, '电控', new AbortController().signal, h => partial.push(h))
  assert(partial[0].length > 0 && partial[0].length < 1200)
  assert.deepEqual(partial[0], hits.slice(0,partial[0].length))
  assert.deepEqual(hits.map(h => h.blockId), [null, ...Array.from({length:1200}, (_,i) => 'a' + i), 'b0'])
})

test('切换搜索词可以中断单篇长文的转换', async () => {
  const controller = new AbortController()
  async function* entries() { yield cached('a', 2000); assert.fail('不应读取下一篇') }
  await assert.rejects(offlineHits(entries(), pages, '盒', controller.signal, () => controller.abort()), {name:'AbortError'})
})
