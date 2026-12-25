import { XmlElement, type Doc as YDoc } from 'yjs'
import { yXmlFragmentToProsemirrorJSON } from '@tiptap/y-tiptap'
import type { JSONContent } from '@tiptap/core'

export type Task = { pageId: string, id: string, text: string, title: string, checked: boolean, live: boolean }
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
      !!node.attrs?.checked !== task.checked) return false
  const label = (node.content?.[0]?.content || []).map(n => n.type === 'hardBreak' ? '\n' : n.text).join('')
  return Array.from(label).slice(0,300).join('') === task.text
}

// Change precisely one Yjs attribute. A concurrent insertion or deletion
// never turns a stale array index into a write to another task or paragraph.
export function toggleInRoom(doc: YDoc, task: Task) {
  const root = doc.getXmlFragment('default')
  const walker = root.createTreeWalker(n => n instanceof XmlElement && n.nodeName === 'taskItem')
  for (const item of walker) {
    if (!(item instanceof XmlElement) || item.getAttribute('id')?.toLowerCase() !== task.id) continue
    const target: XmlElement<{ checked: boolean }> = item
    const node = { ...yXmlFragmentToProsemirrorJSON(item), type: 'taskItem', attrs: item.getAttributes() }
    if (!matchesTask(node, task)) break
    target.setAttribute('checked', !task.checked)
    return
  }
  throw new Error(staleTask)
}
