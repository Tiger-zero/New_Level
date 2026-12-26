import { XmlElement, type Doc as YDoc } from 'yjs'
import { yXmlFragmentToProsemirrorJSON } from '@tiptap/y-tiptap'
import type { JSONContent } from '@tiptap/core'

export const taskLabels = { todo:'未开始', doing:'进行中', done:'已完成', cancelled:'已取消' } as const
export type TaskStatus = keyof typeof taskLabels
export const taskStatuses = Object.keys(taskLabels) as TaskStatus[]
export type TaskFields = { checked: boolean, taskState: '' | 'doing' | 'cancelled', taskDate: string }
export type Task = TaskFields & {
  pageId: string, id: string, text: string, excerpt?: string, title: string, live: boolean, remindAt?: string,
  version?: number, instanceId?: string, // Missing on older servers.
}

export function fieldsOf(attrs: Record<string,any>): TaskFields {
  return {
    checked: !!attrs.checked,
    taskState: attrs.taskState === 'doing' || attrs.taskState === 'cancelled' ? attrs.taskState : '',
    taskDate: attrs.taskDate ?? '',
  }
}

// A plain checkbox continues to work. Unchecking resumes the previous
// unfinished state, including "doing", across the editor and every view.
export function statusOf(task: TaskFields): TaskStatus {
  return task.checked ? 'done' : (task.taskState || 'todo')
}

export function setStatus(status: TaskStatus): Partial<TaskFields> {
  return status === 'done' ? {checked:true} :
    {checked:false, taskState:status === 'todo' ? '' : status}
}

export function openTask(task: TaskFields) { return !task.checked && task.taskState !== 'cancelled' }

export function localDate(d: Date) {
  const pad = (n:number) => String(n).padStart(2,'0')
  return String(d.getFullYear()).padStart(4,'0')+'-'+pad(d.getMonth()+1)+'-'+pad(d.getDate())
}

export function shiftDate(iso: string, offset: number) {
  const d = new Date(iso+'T12:00:00')
  d.setDate(d.getDate()+offset)
  return localDate(d)
}

export function weekStart(iso:string) {
  return shiftDate(iso, -((new Date(iso+'T12:00:00').getDay()+6)%7))
}

export function timeInput(remindAt?:string) {
  if (!remindAt) return ''
  const d = new Date(remindAt)
  return localDate(d)+'T'+d.toTimeString().slice(0,5)
}

export function reminderDue(task:Task, now:number) {
  return openTask(task) && !!task.remindAt && Date.parse(task.remindAt) <= now
}
export const staleTask = '待办内容或状态已变更，请刷新清单后再试。'

export function findTask(doc: JSONContent, id: string): JSONContent | undefined {
  if (doc.type === 'taskItem' && doc.attrs?.id?.toLowerCase() === id) return doc
  for (const node of doc.content || []) {
    const task = findTask(node, id)
    if (task) return task
  }
}

export function matchesTask(node: JSONContent | undefined, task: Task) {
  if (!node || node.type !== 'taskItem' || node.attrs?.id?.toLowerCase() !== task.id ||
      !!node.attrs?.checked !== task.checked ||
      (node.attrs?.taskState || '') !== (task.taskState || '') ||
      (node.attrs?.taskDate || '') !== (task.taskDate || '')) return false
  const label = (node.content?.[0]?.content || []).map(n => n.type === 'hardBreak' ? '\n' : n.text).join('')
  return Array.from(label).slice(0,300).join('') === task.text
}

// Change only the requested Yjs attributes. A concurrent insertion or deletion
// never turns a stale array index into a write to another task or paragraph.
export function toggleInRoom(doc: YDoc, task: Task, change:Partial<TaskFields> = {checked:!task.checked}) {
  const root = doc.getXmlFragment('default')
  const walker = root.createTreeWalker(n => n instanceof XmlElement && n.nodeName === 'taskItem')
  for (const item of walker) {
    if (!(item instanceof XmlElement) || item.getAttribute('id')?.toLowerCase() !== task.id) continue
    const target: XmlElement<TaskFields> = item
    const node = { ...yXmlFragmentToProsemirrorJSON(item), type: 'taskItem', attrs: item.getAttributes() }
    if (!matchesTask(node, task)) break
    doc.transact(() => {
      if (change.checked !== undefined) target.setAttribute('checked',change.checked)
      if (change.taskState !== undefined) target.setAttribute('taskState',change.taskState)
      if (change.taskDate !== undefined) target.setAttribute('taskDate',change.taskDate)
    })
    return
  }
  throw new Error(staleTask)
}
