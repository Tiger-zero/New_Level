import { useState } from 'react'
import Dialog from '../Dialog'
import { setStatus, statusOf, taskLabels, taskStatuses, timeInput, type TaskFields, type TaskStatus } from './tasks'
import './task-plan.css'

export type PlanProps = {
  source:TaskFields
  label:string
  privateSettings?:boolean
  remindAt?:string
  close:()=>void
  save:(change:Partial<TaskFields>, reminder?:string|null)=>Promise<void> | void
}

export function TaskPlan({source,label,privateSettings,remindAt,close,save}: PlanProps) {
  const [status,setChoice] = useState(statusOf(source))
  const [date,setDate] = useState(source.taskDate)
  const [reminder,setReminder] = useState(timeInput(remindAt))
  const [pending,setPending] = useState(false)
  const [error,setError] = useState('')
  const ended = status==='done' || status==='cancelled'
  return <Dialog title="安排待办" close={() => { if (!pending) close() }}>
    <form className="tf-plan" onSubmit={async e => {
      e.preventDefault()
      if (pending) return
      const next = {...source, ...setStatus(status), taskDate:date}
      const patch: Partial<TaskFields> = {}
      if (next.checked!==source.checked) patch.checked=next.checked
      if (next.taskState!==source.taskState) patch.taskState=next.taskState
      if (next.taskDate!==source.taskDate) patch.taskDate=next.taskDate
      const changedReminder = privateSettings && !ended && reminder !== timeInput(remindAt)
      if (changedReminder && reminder && timeInput(reminder)!==reminder) {
        setError('本地日历没有该时间，请选择其他时刻。')
        return
      }
      setPending(true)
      try {
        await save(patch,changedReminder ? (reminder ? new Date(reminder).toISOString() : null) : undefined)
        close()
      } catch(e) {
        setError(e instanceof Error ? e.message : '请刷新后再试。')
        setPending(false)
      }
    }}>
      <strong>{label || '空白待办'}</strong>
      <label>待办状态
        <select value={status} disabled={pending} onChange={e=>setChoice(e.target.value as TaskStatus)}>
          {taskStatuses.map(k=><option key={k} value={k}>{taskLabels[k]}</option>)}
        </select>
      </label>
      <label>截止日期
        <input type="date" max="9999-12-31" disabled={pending} value={date} onChange={e=>setDate(e.target.value)}/>
      </label>
      {privateSettings && !ended && <label>仅提醒我
        <input type="datetime-local" max="9999-12-31T23:59" disabled={pending} value={reminder} onChange={e=>setReminder(e.target.value)}/>
        <small>按设备当前时区设置，到时在「我的待办」显示。清空即取消提醒。</small>
      </label>}
      <small>状态与日期会写入原文，分享后访客可见。{ended ? '结束待办将停止提醒。' : ''}</small>
      {error && <p role="alert">{error}</p>}
      <footer>
        <button type="button" disabled={pending} onClick={close}>取消</button>
        <button type="submit" className="ws-primary" disabled={pending}>保存安排</button>
      </footer>
    </form>
  </Dialog>
}
