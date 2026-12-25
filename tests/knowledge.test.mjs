import assert from 'node:assert/strict'
import {test} from 'node:test'
import {reviewPool, searchRange} from '../web/knowledge.ts'

test('回顾时仅抽取选定主题下的有效后代，排除当前页、最近访问和回收站', () => {
  const pages = [
    {id:'root'}, {id:'current',parentId:'root'}, {id:'recent',parentId:'root'},
    {id:'trash',parentId:'root',deletedAt:'2025-01-01'}, {id:'hidden',parentId:'trash'},
    {id:'nested',parentId:'recent'}, {id:'different'},
  ]
  assert.deepEqual(reviewPool(pages,'root','current',['recent']).map(p=>p.id),['nested'])
  assert.deepEqual(reviewPool(pages,'trash',undefined,[]),[])
  assert.deepEqual(reviewPool(pages,'root','current',['recent','nested']),[])
})

test('最近更新使用本地午夜边界，结束日也计入，支持闰日及夏令时', () => {
  const old = process.env.TZ
  process.env.TZ = 'America/New_York'
  try {
    const now = new Date('2024-03-10T15:00:00')
    const range = new URLSearchParams(searchRange('7','','',now))
    assert.equal(range.get('from'),'2024-03-04T05:00:00.000Z')
    assert.equal(range.get('until'),'2024-03-11T04:00:00.000Z')
    const start = new URLSearchParams(searchRange('custom','2024-02-29','2024-02-29'))
    assert.equal(start.get('from'),'2024-02-29T05:00:00.000Z')
    assert.equal(start.get('until'),'2024-03-01T05:00:00.000Z')
    assert.equal(searchRange('custom','2024-02-29','2024-02-28'), undefined)
    assert.equal(searchRange('custom','',''), undefined)
  } finally {
    if (old === undefined) delete process.env.TZ
    else process.env.TZ = old
  }
})
