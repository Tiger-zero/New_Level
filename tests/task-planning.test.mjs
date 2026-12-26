import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fieldsOf, matchesTask, openTask, reminderDue, setStatus, shiftDate, statusOf, weekStart } from '../web/editor/tasks.ts'
import { taskPoll } from '../web/taskPoll.ts'

test('checkbox changes preserve active status and cancelled tasks never trigger reminders',()=>{
  const old = fieldsOf({checked:true})
  assert.equal(statusOf(old),'done')
  const task = {...old,...setStatus('doing'),id:'a',text:'续签',remindAt:'2029-01-01T08:00:00+08:00'}
  const instant = Date.parse('2029-01-01T00:00:00Z')
  assert.equal(statusOf(task),'doing')
  assert(reminderDue(task,instant))
  assert(!reminderDue(task,instant-1))
  const node={type:'taskItem',attrs:task,content:[{type:'paragraph',content:[{type:'text',text:'续签'}]}]}
  assert(matchesTask(node,task))
  assert(!matchesTask(node,{...task,taskDate:'2029-01-01'}))
  assert(!matchesTask(node,{...task,taskState:''}))
  for(const state of ['done','cancelled']) {
    const ended = {...task,...setStatus(state)}
    assert(!openTask(ended))
    assert(!reminderDue(ended,instant))
  }
})
test('calendar arithmetic follows local dates and Monday weeks',()=>{
  assert.equal(weekStart('2027-01-03'),'2026-12-28')
  assert.equal(weekStart('2027-01-04'),'2027-01-04')
  assert.equal(shiftDate('2028-02-28',2),'2028-03-01')
  assert.equal(shiftDate('2026-03-07',2),'2026-03-09')
})

test('尾部搜索摘要不替换勾选基线，协作中仅摘要改变也会刷新', async t => {
  const prefix = '甲'.repeat(300)
  const task = {id:'a',text:prefix,checked:false,excerpt:'…报销凭证'}
  const node = {type:'taskItem',attrs:{id:'a'},content:[
    {type:'paragraph',content:[{type:'text',text:prefix+'报销凭证'}]},
  ]}
  assert(matchesTask(node,task))
  assert(!matchesTask(node,{...task,text:task.excerpt}))
  const updates = []
  let current = task
  const feed = taskPoll(async () => [current], ([item]) => updates.push(item.excerpt), () => assert.fail(), () => true)
  t.after(() => feed.stop())
  await feed.refresh()
  current = {...task,excerpt:'…下月报销凭证'}
  await feed.refresh()
  assert.deepEqual(updates,['…报销凭证','…下月报销凭证'])
})
