import { nextTaskUpdate, taskPoll } from './taskPoll'
import { useEffect, useRef, useState, type RefObject } from 'react'
import type { Editor } from '@tiptap/core'
import { HocuspocusProvider } from '@hocuspocus/provider'
import { Doc } from 'yjs'
import { api, HttpError, rejectedPatch, uuid, type Snapshot, type Writer } from './data'
import {
  findTask, matchesTask, staleTask, toggleInRoom, localDate, openTask, reminderDue, setStatus, shiftDate,
  statusOf, taskLabels, taskStatuses, timeInput, weekStart, type Task, type TaskFields,
} from './editor/tasks'
import {TaskPlan} from './editor/TaskPlan'
import './task-views.css'
import { blockOffset } from './editor/sections'

type Props = {
  userId: string
  active?: Writer
  writer: (id: string) => Writer | undefined
  editor: RefObject<Editor | null>
  onOpen: (id: string, block: string) => void
}

// Use an owner ticket for a short-lived, cursorless connection. Never write
// the HTTP snapshot back over a live document, even if it looks up to date.
async function updateLive(task: Task, patch:Partial<TaskFields>) {
  const grant = await api<{room: string, ticket: string}>('pages/' + task.pageId + '/live', 'POST')
  const doc = new Doc()
  doc.getXmlFragment('default')
  let socket: HocuspocusProvider | undefined, timer: number | undefined
  try {
    await new Promise<void>((resolve,reject) => {
      const fail = () => reject(new Error('未能确认协作更新，请刷新清单核对。'))
      timer = window.setTimeout(fail, 12000)
      let changed = false
      socket = new HocuspocusProvider({
        url: (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/api/live/socket',
        document: doc, awareness: null, name: grant.room, token: grant.ticket,
        onAuthenticationFailed: fail, onDisconnect: fail,
        onStateless({payload}) { if (JSON.parse(payload).reason) fail() },
        onSynced() {
          if (changed) return
          changed = true
          try { toggleInRoom(doc,task,patch) } catch (e) { reject(e) }
        },
        onUnsyncedChanges({number}) { if (changed && !number) resolve() },
      })
    })
  } finally {
    clearTimeout(timer)
    socket?.destroy()
    doc.destroy()
  }
}

async function updateTask(task: Task, patch:Partial<TaskFields>, {userId, active, editor, writer}: Props) {
  if (localStorage.getItem('thinkflow-protection:' + userId + '/' + task.pageId) === '1')
    throw new Error('此页已开启编辑保护，请先到原页解锁。')
  const w = writer(task.pageId)
  if (w?.dirty || w?.saving || w?.paused || w?.room?.dirty)
    throw new Error('此页还有未同步的修改，请先到原页确认保存。')
  if (task.live) return updateLive(task,patch)
  if (active && active === w) {
    // Keep the active editor's undo stack, local journal and save mechanism.
    const ed = editor.current
    // On narrow screens only the paper is read-only. Users can still
    // explicitly edit a task in this dialog unless page protection is on.
    if (!ed || ed.isDestroyed || active.page.live ||
        (!ed.isEditable && !matchMedia('(max-width:760px)').matches)) throw new Error('当前页面暂时无法编辑。')
    const at = blockOffset(ed.state.doc, task.id)
    if (at === null || !matchesTask(ed.state.doc.nodeAt(at)?.toJSON(),task)) throw new Error(staleTask)
    const tr = ed.state.tr
    for (const [key,value] of Object.entries(patch)) tr.setNodeAttribute(at,key,value)
    if (tr.docChanged) ed.view.dispatch(tr)
    await active.flush()
    if (active.dirty) throw new Error('修改尚未保存，请到原页核对草稿。')
    return
  }
  // Apply only the selected attributes to the exact page version in the list.
  const path = 'pages/' + task.pageId
  if (task.version && task.instanceId) {
    try {
      await api(path + '/content', 'PUT', {
        baseVersion: task.version, baseInstanceId: task.instanceId, key: uuid(),
        patch: {task: {id: task.id, set: patch}},
      })
      return
    } catch (error) {
      if (!rejectedPatch(error)) throw error
    }
  }
  // Legacy lists have no version fields. A rejected patch may only retry
  // against its original baseline, even when the task still looks identical.
  const page = await api<Snapshot>(path)
  const node = findTask(page.doc, task.id)
  if (page.live || (task.version !== undefined && page.version !== task.version) ||
      (task.instanceId !== undefined && page.instanceId !== task.instanceId) ||
      !node?.attrs || !matchesTask(node,task)) throw new Error(staleTask)
  Object.assign(node.attrs,patch)
  await api(path + '/content', 'PUT', {
    baseVersion: page.version, baseInstanceId: page.instanceId, key: uuid(), doc: page.doc,
  })
}

type Filter = 'todo' | 'done' | 'cancelled' | 'all'
type View = 'list' | 'board' | 'calendar'
const views = [['list','列表'],['board','看板'],['calendar','周历']] as const
type Lane = { key:string, label:string, items:Task[], patch:Partial<TaskFields> }

export default function Tasks(props: Props) {
  const [result,setResult] = useState<{term:string, tasks:Task[]}>()
  const [filter,setFilter] = useState<Filter>('todo')
  const [period,setPeriod] = useState('')
  const [view,setView] = useState<View>('list')
  const [offset,setOffset] = useState(0)
  const [query,setQuery] = useState('')
  const term = query.trim()
  const tasks = result?.term === term ? result.tasks : undefined
  const [busy,setBusy] = useState(false)
  const [error,setError] = useState('')
  const [readFailed,setReadFailed] = useState(false)
  const [editing,setEditing] = useState<Task>()
  const [over,setOver] = useState('')
  const [now,setNow] = useState(() => Date.now())
  const dragged = useRef<Task|null>(null)
  const feed = useRef<ReturnType<typeof taskPoll> | null>(null)
  useEffect(() => {
    const path = term ? 'tasks?q=' + encodeURIComponent(term) : 'tasks'
    setReadFailed(false)
    const visible = () => !document.hidden && !dragged.current
    const poll = taskPoll(async signal => {
      if (props.active?.dirty) await props.active.flush()
      signal.throwIfAborted()
      const rows = await api<Task[]>(path, 'GET', undefined, signal)
      if (!signal.aborted) setReadFailed(false)
      return rows
    }, tasks => {
      setResult({term, tasks})
      setNow(Date.now())
    }, () => setReadFailed(true), visible)
    feed.current = poll
    const focus = () => {
      if (!visible()) return
      setNow(Date.now())
      void poll.refresh()
    }
    // A new term gets its own poll. Stop the old read before waiting for
    // typing to settle so its results cannot replace the new query.
    const timer = term ? window.setTimeout(focus, 180) : undefined
    if (!term) focus()
    window.addEventListener('focus', focus)
    document.addEventListener('visibilitychange', focus)
    return () => {
      clearTimeout(timer)
      poll.stop()
      window.removeEventListener('focus', focus)
      document.removeEventListener('visibilitychange', focus)
    }
  }, [props.active, term])
  // A quiet server must not delay a local reminder or a calendar day change.
  useEffect(() => {
    if (!tasks) return
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, nextTaskUpdate(tasks, now) - Date.now()))
    return () => clearTimeout(timer)
  }, [tasks, now])
  async function change(task: Task, patch:Partial<TaskFields>, reminder?:string|null) {
    if (busy) return
    const poll = feed.current
    poll?.pause()
    setBusy(true)
    setError('')
    let saved = false
    try {
      if (Object.keys(patch).length) {
        await updateTask(task,patch,props)
        saved = true
      }
      if (reminder!==undefined) {
        await api('tasks/'+task.id+'/reminder','PUT',{pageId:task.pageId,remindAt:reminder,previous:task.remindAt})
      }
    } catch (e) {
      const message = saved ? '原文已保存，但提醒未能确认，请刷新后重新设置。' :
        e instanceof HttpError && e.status === 409 ? staleTask :
        e instanceof Error ? e.message : '更新失败，请刷新清单核对。'
      setError(message)
      if (editing) throw new Error(message)
    } finally {
      await poll?.resume()
      window.dispatchEvent(new Event('thinkflow:reminders'))
      setBusy(false)
    }
  }
  const today=localDate(new Date(now))
  const start=shiftDate(weekStart(today),7*offset)
  const nextWeek=shiftDate(today,7)
  const overdue = (t:Task) => openTask(t) && !!t.taskDate && t.taskDate<today
  const searched = tasks || []
  const reminders = searched.filter(t=>reminderDue(t,now))
  const found = searched.filter(t=>{
    switch (period) {
      case 'late': return overdue(t)
      case 'today': return t.taskDate===today
      case 'next': return t.taskDate>today && t.taskDate<=nextWeek
      case 'undated': return !t.taskDate
      case 'reminded': return reminderDue(t,now)
      default: return true
    }
  })
  const groups = {
    all:found,
    todo:found.filter(openTask),
    done:found.filter(t=>t.checked),
    cancelled:found.filter(t=>statusOf(t)==='cancelled'),
  }
  const lanes:Lane[] = view==='board' ? taskStatuses.map(key=>({
    key, label:taskLabels[key], items:found.filter(t=>statusOf(t)===key), patch:setStatus(key),
  })) : view==='calendar' ? ['一','二','三','四','五','六','日',''].map((name,i)=>{
    const date = name ? shiftDate(start,i) : ''
    return {key:date || 'none',label:date ? '周'+name+' · '+date.slice(5) : '无日期',
      items:found.filter(t=>t.taskDate===date),patch:{taskDate:date}}
  }) : []
  function switchView(v:View) {
    setView(v)
    setPeriod('')
    setOffset(0)
  }
  function render(task:Task) {
    const status=statusOf(task), due=reminderDue(task,now)
    const when=timeInput(task.remindAt).replace('T',' ')
    const label=task.excerpt || task.text || '空白待办'
    return <div key={task.id} className="tf-task-row" data-status={status} draggable={view!=='list' && !busy}
      onDragStart={e=>{
        dragged.current=task
        e.dataTransfer.effectAllowed='move'
        e.dataTransfer.setData('application/x-thinkflow-task',task.id)
      }}
      onDragEnd={()=>{dragged.current=null;setOver('')}}>
      <input type="checkbox" aria-label={label+' · '+task.title} disabled={busy} checked={task.checked}
        onChange={()=>void change(task,{checked:!task.checked})}/>
      <button className="tf-source" disabled={busy} onClick={()=>props.onOpen(task.pageId,task.id)}>
        <span>{label}</span>
        <small>{task.title}{task.live && ' · 协作中'}</small>
      </button>
      <div className="tf-when">
        <button type="button" aria-label={'安排待办 · '+taskLabels[status]+' · '+(task.taskDate || '无日期')}
           disabled={busy} onClick={()=>setEditing(task)}>
          <b>{taskLabels[status]}</b>
          {task.taskDate && <time dateTime={task.taskDate} className={overdue(task)?'past':''}>
            {overdue(task) ? '逾期 · ' : task.taskDate===today ? '今天 · ' : ''}{task.taskDate}
          </time>}
        </button>
        {due ? <button className="tf-dismiss" disabled={busy} title={when}
          onClick={()=>void change(task,{},null)}>已知晓</button> :
          when && <small>提醒 {when}</small>}
      </div>
    </div>
  }
  return <section className="task-center" data-view={view}>
    <div role="group" aria-label="视图">
      {views.map(([key,label])=><button key={key} aria-pressed={key===view} onClick={()=>switchView(key)}>{label}</button>)}
      <button disabled={busy} onClick={()=>{setError(''); void feed.current?.refresh()}}>刷新</button>
    </div>
    <div className="tf-filter">
      <input type="search" placeholder="搜索待办或来源页" aria-label="搜索待办或来源页" value={query} readOnly={busy}
        onChange={e => setQuery(e.target.value)} />
      {view!=='calendar' && <select value={period} aria-label="日期筛选" onChange={e=>{
        setPeriod(e.target.value)
        setFilter('all')
      }}>
        <option value="">不限日期</option>
        <option value="late">已逾期</option>
        <option value="today">今天</option>
        <option value="next">未来七天</option>
        <option value="undated">无日期</option>
        <option value="reminded">到时提醒</option>
      </select>}
    </div>
    {reminders.length>0 && <button className="tf-alerts" onClick={()=>{
      switchView('list'); setFilter('todo'); setPeriod('reminded')
    }}>{reminders.length} 条到时提醒 · 点此处理</button>}
    {view==='list' && <div role="group" aria-label="待办状态">
      {([['todo','未完成'],['done','已完成'],['cancelled','已取消'],['all','全部']] as const)
        .map(([key,label]) => <button key={key} aria-pressed={filter === key} onClick={() => setFilter(key)}>
          {label} {groups[key].length}
        </button>)}
    </div>}
    {view==='calendar' && <div role="group" aria-label="切换周">
      <button onClick={()=>setOffset(v=>v-1)}>上一周</button>
      <button onClick={()=>setOffset(0)}>本周</button>
      <button onClick={()=>setOffset(v=>v+1)}>下一周</button>
      <strong>{start} — {shiftDate(start,6)}</strong>
    </div>}
    <small className="tf-usage">{view==='board' ? '拖到另一列更改状态。' :
      view==='calendar' ? '拖动更改日期，私人提醒时间保持不变。' : '汇总已保存的待办。'}
      点击状态设置日期与提醒，点文字返回原文。</small>
    {error && <p role="alert">{error}</p>}
    {readFailed && <p role="alert">无法读取待办，请检查网络后刷新。</p>}
    {!tasks && !readFailed && <p role="status">正在读取待办…</p>}
    {view==='list' ? <div className="ws-list" aria-busy={busy}>
      {tasks && !groups[filter].length && <p>{term || period ? '没有匹配的待办' : filter === 'todo' ? '没有未完成的待办' : '暂无待办'}</p>}
      {groups[filter].map(render)}
    </div> : <div className="tf-lanes" aria-busy={busy}>
      {lanes.map(lane=><section key={lane.key} aria-label={lane.label}
        className={'tf-lane'+(over===lane.key?' is-target':'')+(today===lane.key?' is-today':'')}
        onDragOver={e=>{
          if (!busy && dragged.current) { e.preventDefault(); e.dataTransfer.dropEffect='move'; setOver(lane.key) }
        }}
        onDrop={e=>{
          const task=dragged.current
          if (!task || busy) return
          e.preventDefault()
          dragged.current=null; setOver('')
          if (!lane.items.some(t=>t.id===task.id)) void change(task,lane.patch)
        }}>
        <h3>{lane.label}<span>{lane.items.length}</span></h3>
        {lane.items.map(render)}
      </section>)}
    </div>}
    {editing && <TaskPlan source={editing} label={editing.excerpt || editing.text} privateSettings remindAt={editing.remindAt}
      close={()=>setEditing(undefined)} save={(patch,reminder)=>change(editing,patch,reminder)}/>}
  </section>
}
