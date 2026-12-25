import { memo, useCallback, useEffect, useState } from 'react'
import type { Editor } from '@tiptap/core'
import type { Node } from '@tiptap/pm/model'

// A personal guard against accidental edits. Share permissions live on the
// server and are deliberately unaffected by this per-browser preference.
export function useEditProtection(userId: string, pageId: string, readOnly?: boolean) {
  const key = 'thinkflow-protection:' + userId + '/' + pageId
  const [locked, setLocked] = useState(() => {
    try { return localStorage.getItem(key) === '1' } catch { return false }
  })
  const toggle = useCallback(() => {
    if (readOnly) return
    setLocked(!locked)
    try {
      if (locked) localStorage.removeItem(key)
      else localStorage.setItem(key, '1')
    } catch { /* Remain protected in this tab if storage is unavailable. */ }
  }, [key, locked, readOnly])
  useEffect(() => {
    const sync = (e: StorageEvent) => {
      if (e.key === key) setLocked(e.newValue === '1')
    }
    const shortcut = (e: KeyboardEvent) => {
      if (readOnly || e.defaultPrevented || e.isComposing || e.repeat || e.altKey ||
        !(e.metaKey || e.ctrlKey) || !e.shiftKey || e.code !== 'KeyC') return
      if (document.querySelector('dialog[open],.editor-shade,.editor-outline.is-open,.nav-open') ||
        (e.target instanceof Element && e.target.closest('input,textarea,select'))) return
      e.preventDefault()
      toggle()
    }
    window.addEventListener('storage', sync)
    window.addEventListener('keydown', shortcut)
    return () => {
      window.removeEventListener('storage', sync)
      window.removeEventListener('keydown', shortcut)
    }
  }, [key, readOnly, toggle])
  return {locked, toggle}
}

type Counts = { characters: number, tasks: number, done: number }
// ProseMirror nodes are immutable. Editing one paragraph need not inspect
// the text or checkboxes of every other paragraph, list or table again.
const counts = new WeakMap<Node, Counts>()
function measure(node: Node): Counts {
  const cached = counts.get(node)
  if (cached) return cached
  const task = node.type.name === 'taskItem'
  const result = { characters: 0, tasks: Number(task), done: Number(task && !!node.attrs.checked) }
  if (node.text) {
    for (const ch of node.text) if (!/\s/.test(ch)) result.characters++
  }
  node.forEach(child => {
    const part = measure(child)
    result.characters += part.characters
    result.tasks += part.tasks
    result.done += part.done
  })
  counts.set(node, result)
  return result
}

export const PageDetails = memo(function PageDetails({editor, locked, toggle}: {
  editor: Editor, locked: boolean, toggle?: () => void
}) {
  const [doc, setDoc] = useState(editor.state.doc)
  useEffect(() => {
    let timer: number
    const update = () => {
      clearTimeout(timer)
      timer = window.setTimeout(() => setDoc(editor.state.doc), 160)
    }
    editor.on('update', update)
    return () => { editor.off('update', update); clearTimeout(timer) }
  }, [editor])
  const {characters, tasks, done} = measure(doc)
  const shortcut = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl'
  const label = locked ? '解除编辑保护' : '开启编辑保护'
  return <div className="editor-page-details" role="group" aria-label="页面统计与编辑保护">
    <span title="正文不含空白字符，块数按顶层内容统计">{characters} 字 · {doc.childCount} 个块</span>
    {tasks > 0 && <span title="包括子任务">
      <progress value={done} max={tasks} aria-label="待办进度"/>待办 {done}/{tasks}
    </span>}
    {toggle && <button type="button" aria-label={label} aria-pressed={locked}
      title={label + '（' + shortcut + ' + Shift + C） · 仅本机生效，不影响分享权限'} onClick={toggle}>
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
        <rect x="5" y="10" width="14" height="11" rx="2"/>
        <path d={locked ? 'M8 10V7a4 4 0 0 1 8 0v3M12 14v3' : 'M8 10V7a4 4 0 0 1 8 0M12 14v3'}/>
      </svg>
      {locked ? '已保护 · 点击解锁' : '编辑保护'}
    </button>}
  </div>
})
