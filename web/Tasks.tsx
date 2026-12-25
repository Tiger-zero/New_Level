import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import type { Editor } from '@tiptap/core'
import { HocuspocusProvider } from '@hocuspocus/provider'
import { Doc } from 'yjs'
import { api, HttpError, uuid, type Snapshot, type Writer } from './data'
import { findTask, matchesTask, staleTask, toggleInRoom, type Task } from './editor/tasks'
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
async function toggleLive(task: Task) {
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
          try { toggleInRoom(doc,task) } catch (e) { reject(e) }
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

async function toggle(task: Task, {userId, active, editor, writer}: Props) {
  if (localStorage.getItem('thinkflow-protection:' + userId + '/' + task.pageId) === '1')
    throw new Error('此页已开启编辑保护，请先到原页解锁。')
  const w = writer(task.pageId)
  if (w?.dirty || w?.saving || w?.paused || w?.room?.dirty)
    throw new Error('此页还有未同步的修改，请先到原页确认保存。')
  if (task.live) return toggleLive(task)
  if (active && active === w) {
    // Keep the active editor's undo stack, local journal and save mechanism.
    const ed = editor.current
    if (!ed?.isEditable || ed.isDestroyed || active.page.live) throw new Error('当前页面暂时无法编辑。')
    const at = blockOffset(ed.state.doc, task.id)
    if (at === null || !matchesTask(ed.state.doc.nodeAt(at)?.toJSON(),task)) throw new Error(staleTask)
    ed.view.dispatch(ed.state.tr.setNodeAttribute(at,'checked',!task.checked))
    await active.flush()
    if (active.dirty) throw new Error('修改尚未保存，请到原页核对草稿。')
    return
  }
  const path = 'pages/' + task.pageId
  const page = await api<Snapshot>(path)
  const node = findTask(page.doc, task.id)
  if (page.live || !node?.attrs || !matchesTask(node,task)) throw new Error(staleTask)
  node.attrs.checked = !task.checked
  await api(path + '/content', 'PUT', {
    baseVersion: page.version, baseInstanceId: page.instanceId, key: uuid(), doc: page.doc,
  })
}

export default function Tasks(props: Props) {
  const [tasks,setTasks] = useState<Task[]>()
  const [filter,setFilter] = useState<'all'|'todo'|'done'>('todo')
  const [query,setQuery] = useState('')
  const [busy,setBusy] = useState(false)
  const [error,setError] = useState('')
  const serial = useRef(0)
  const refresh = useCallback(async () => {
    const ticket = ++serial.current
    try {
      if (props.active?.dirty) await props.active.flush()
      const result = await api<Task[]>('tasks')
      if (ticket === serial.current) setTasks(result)
    } catch {
      if (ticket === serial.current) setError('无法读取待办，请检查网络后刷新。')
    }
  },[props.active])
  useEffect(() => {
    void refresh()
    return () => { serial.current++ }
  },[refresh])
  useEffect(() => {
    if (busy) return
    const poll = () => { if (!document.hidden) void refresh() }
    const timer = window.setInterval(poll,8000)
    window.addEventListener('focus',poll)
    return () => { clearInterval(timer); window.removeEventListener('focus',poll) }
  },[refresh,busy])
  async function change(task: Task) {
    serial.current++
    setBusy(true)
    setError('')
    try {
      await toggle(task,props)
    } catch (e) {
      setError(e instanceof HttpError && e.status === 409 ? staleTask :
        e instanceof Error ? e.message : '更新失败，请刷新清单核对。')
    } finally {
      await refresh()
      setBusy(false)
    }
  }
  const q = query.trim().toLocaleLowerCase()
  const found = (tasks || []).filter(t => (t.title + ' ' + t.text).toLocaleLowerCase().includes(q))
  const done = found.filter(t => t.checked).length
  const visible = found.filter(t => filter === 'all' || t.checked === (filter === 'done'))
  return <section className="task-center">
    <input type="search" placeholder="搜索待办或来源页" aria-label="搜索待办或来源页" value={query}
      onChange={e => setQuery(e.target.value)} />
    <div role="group" aria-label="待办状态">
      {([['todo','未完成',found.length - done],['done','已完成',done],['all','全部',found.length]] as const)
        .map(([key,label,count]) => <button key={key} aria-pressed={filter === key} onClick={() => setFilter(key)}>
          {label} {count}
        </button>)}
      <button disabled={busy} onClick={() => { setError(''); void refresh() }}>刷新</button>
    </div>
    <small>汇总已保存的待办。勾选可更新原文，点击文字跳转到来源页。</small>
    {error && <p role="alert">{error}</p>}
    <div className="ws-list" aria-busy={busy}>
      {!tasks && !error && <p role="status">正在读取待办…</p>}
      {tasks && !visible.length && <p>{q ? '没有匹配的待办' : filter === 'todo' ? '没有未完成的待办' : '暂无待办'}</p>}
      {visible.map(task => <div key={task.id}>
        <input type="checkbox" aria-label={(task.text || '空白待办') + ' · ' + task.title}
          disabled={busy} checked={task.checked} onChange={() => void change(task)} />
        <button disabled={busy} onClick={() => props.onOpen(task.pageId, task.id)}>
          <span>{task.text || '空白待办'}</span>
          <small>{task.title}{task.live && ' · 协作中'}</small>
        </button>
      </div>)}
    </div>
  </section>
}
