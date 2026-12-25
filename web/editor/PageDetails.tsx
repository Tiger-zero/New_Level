import { memo, useCallback, useEffect, useId, useState } from 'react'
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

type Counts = { characters: number, tasks: number, done: number, cancelled: number, images: number, files: number, tables: number }
// ProseMirror nodes are immutable. Editing one paragraph need not inspect
// the text or checkboxes of every other paragraph, list or table again.
const counts = new WeakMap<Node, Counts>()
function measure(node: Node): Counts {
  const cached = counts.get(node)
  if (cached) return cached
  const kind = node.type.name
  const task = kind === 'taskItem'
  const cancelled = task && !node.attrs.checked && node.attrs.taskState === 'cancelled'
  const result = {
    characters: 0, tasks: Number(task && !cancelled), done: Number(task && !!node.attrs.checked),
    cancelled: Number(cancelled), images: Number(kind === 'image'),
    files: Number(kind === 'attachment'), tables: Number(kind === 'table'),
  }
  if (node.text) {
    for (const ch of node.text) if (!/\s/.test(ch)) result.characters++
  }
  node.forEach(child => {
    const part = measure(child)
    result.characters += part.characters
    result.tasks += part.tasks
    result.done += part.done
    result.cancelled += part.cancelled
    result.images += part.images
    result.files += part.files
    result.tables += part.tables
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
  const {characters, tasks, done, cancelled, images, files, tables} = measure(doc)
  const [expanded,setExpanded] = useState(false)
  const details = useId()
  const shortcut = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl'
  const label = locked ? '解除编辑保护' : '开启编辑保护'
  return <div className="editor-page-details" role="group" aria-label="页面统计与编辑保护">
    <button type="button" aria-expanded={expanded} aria-controls={details}
      title="查看分类统计。字数不含空白，块数按顶层内容统计。"
      onClick={() => setExpanded(v => !v)}
      onFocus={e => { if (e.currentTarget.matches(':focus-visible')) setExpanded(true) }}
      onKeyDown={e => { if (e.key === 'Escape') setExpanded(false) }}>
      {characters} 字 · {doc.childCount} 个块
      <svg width="12" height="12" aria-hidden="true" viewBox="0 0 12 12" fill="none" stroke="currentColor">
        <path d={expanded ? 'M2 8l4-4 4 4' : 'M2 4l4 4 4-4'}/>
      </svg>
    </button>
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
    {expanded && <span id={details} style={{flexBasis:'100%', flexWrap:'wrap', gap:'4px 15px'}}>
      <span>图片 {images}</span><span>附件 {files}</span><span>表格 {tables}</span>
      <span>未完成 {tasks-done}</span><span>已完成 {done}</span><span>已取消 {cancelled}</span>
    </span>}
  </div>
})
