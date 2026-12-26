import assert from 'node:assert/strict'
import { test } from 'node:test'
import { offlineHits, searchDelay } from '../web/searchResults.ts'
import { nextTaskUpdate, taskPoll } from '../web/taskPoll.ts'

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

test('离线搜索与 Go 索引一样拼接脚注文字、保留硬换行，按优先级提取附件说明', async () => {
  const inline = [{type:'text',text:'安装'}, {type:'text',text:'说明',marks:[{type:'bold'}]}]
  const broken = [inline[0], {type:'hardBreak'}, inline[1]]
  const content = [
    {type:'footnote',attrs:{id:'note'},content:inline},
    {type:'paragraph',attrs:{id:'line'},content:broken},
    {type:'heading',attrs:{id:'heading'},content:broken},
    {type:'attachment',attrs:{id:'file',name:'安装说明.pdf',title:'其他'}},
    {type:'image',attrs:{id:'alt',alt:'安装说明图',name:'其他',title:'其他'}},
    {type:'image',attrs:{id:'title',alt:'',title:'安装说明草图'}},
    {type:'image',attrs:{id:'ignore',alt:'另图',name:'安装说明被覆盖'}},
  ]
  async function* entries() { yield {id:'b',doc:{content}} }
  const find = q => offlineHits(entries(), pages, q, new AbortController().signal, ()=>{})
  const hits = await find('安装说明')
  assert.deepEqual(hits.map(h=>[h.blockId,h.text]), [
    ['note','安装说明'], ['file','安装说明.pdf'], ['alt','安装说明图'], ['title','安装说明草图'],
  ])
  assert.deepEqual((await find('安装\n说明')).map(h=>h.blockId), ['line','heading'])
})

test('离线搜索分别定位嵌套段落，不重复返回容器或跨块匹配', async () => {
  const content = ['aBc', 'ABC'].map((text,i)=>({
    type:'paragraph', attrs:{id:'p'+i}, content:[{type:'text',text}],
  }))
  async function* entries() {
    yield {id:'b',doc:{content:[{type:'blockquote',attrs:{id:'outer'},content}]}}
  }
  const find = q => offlineHits(entries(), pages, q, new AbortController().signal, ()=>{})
  assert.deepEqual((await find('abc')).map(h=>h.blockId), ['p0','p1'])
  assert.deepEqual(await find('abc\nabc'), [])
})

test('切换搜索词可以中断单篇长文的转换', async () => {
  const controller = new AbortController()
  async function* entries() { yield cached('a', 2000); assert.fail('不应读取下一篇') }
  await assert.rejects(offlineHits(entries(), pages, '盒', controller.signal, () => controller.abort()), {name:'AbortError'})
})

test('待办轮询合并并发刷新，提交时作废旧结果，版本或站点变化也更新', async t => {
  const reads = [], updates = []
  const feed = taskPoll(signal => {
    const read = Promise.withResolvers()
    reads.push({...read, signal})
    return read.promise
  }, tasks => updates.push(tasks), () => assert.fail(), () => true)
  t.after(() => feed.stop())
  const first = feed.refresh()
  assert.equal(feed.refresh(), first)
  feed.pause()
  const resumed = feed.resume()
  assert(reads[0].signal.aborted)
  assert.equal(reads.length, 1)
  const task = {id:'a', version:2, instanceId:'source'}
  reads[0].resolve([{...task,version:1}])
  await first
  reads[1].resolve([task])
  await resumed
  for (const item of [{...task}, {...task,version:3}, {...task,version:3,instanceId:'restore'}]) {
    const refresh = feed.refresh()
    reads.at(-1).resolve([item])
    await refresh
  }
  assert.deepEqual(updates.map(([t]) => [t.version, t.instanceId]), [[2,'source'],[3,'source'],[3,'restore']])
})

test('静默轮询期间按最近的未完成提醒或本地午夜刷新', () => {
  const now = new Date(2026, 10, 8, 12).getTime()
  const remindAt = new Date(now+300).toISOString()
  const ignored = [{remindAt,checked:true}, {remindAt,taskState:'cancelled'}, {remindAt:new Date(now).toISOString()}]
  assert.equal(nextTaskUpdate(ignored, now), new Date(2026,10,9).getTime())
  assert.equal(nextTaskUpdate([...ignored, {remindAt}], now), now+300)
})

test('待办数据未变化时退避，变更后恢复间隔，隐藏时停止网络读取', async t => {
  t.mock.timers.enable({apis:['setTimeout']})
  let count = 0, visible = true
  const feed = taskPoll(async () => {
    count++
    return [{id:'a',version:count < 3 ? 1 : 2}]
  }, () => {}, () => assert.fail(), () => visible)
  t.after(() => feed.stop())
  const tick = async ms => {
    t.mock.timers.tick(ms)
    await new Promise(resolve => setImmediate(resolve))
  }
  await feed.refresh()
  await tick(8000)
  assert.equal(count, 2)
  await tick(8000)
  assert.equal(count, 2)
  await tick(8000)
  assert.equal(count, 3)
  await tick(8000)
  assert.equal(count, 4)
  visible = false
  await tick(16000)
  assert.equal(count, 4)
})
