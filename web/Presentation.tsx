import { useLayoutEffect, useRef, useState } from 'react'
import type { Doc } from './data'
import { slidesFor } from './slides'
import VersionPreview from './VersionPreview'
import './presentation.css'

export default function Presentation({doc, title, close}: {doc:Doc, title:string, close:()=>void}) {
  const article = useRef<HTMLElement>(null)
  const dialog = useRef<HTMLDialogElement>(null)
  const [{slides, initial}] = useState(() => {
    const top = document.querySelector('.ws-document')?.getBoundingClientRect().top ?? 0
    const blocks = document.querySelectorAll<HTMLElement>('.editor-paper .editor-prose > :is([data-id],.tableWrapper)')
    for (const el of blocks) {
      if (el.tagName === 'HR' || !el.getClientRects().length || el.getBoundingClientRect().bottom <= top + 64) continue
      // Resizable tables are wrapped in a node view. Some views only expose
      // the row IDs, which are just as stable as the table's own ID.
      const id = el.dataset.id ?? el.querySelector<HTMLElement>('[data-id]')?.dataset.id
      if (id) return slidesFor(doc,id)
    }
    return slidesFor(doc)
  })
  const [index, setIndex] = useState(initial)
  const last = slides.length - 1
  useLayoutEffect(() => {
    const node = dialog.current!
    const frame = document.querySelector('.ws-document')
    const scroll = frame?.scrollTop
    node.showModal()
    return () => {
      node.close()
      if (frame && scroll !== undefined) frame.scrollTop = scroll
    }
  }, [])
  useLayoutEffect(() => {
    const panel = article.current!
    panel.scrollTop = 0
    if (!dialog.current?.contains(document.activeElement) || document.activeElement?.matches(':disabled'))
      panel.focus({preventScroll:true})
  }, [index])
  useLayoutEffect(() => {
    // A read-only ProseMirror view can consume arrow keys, and clicking
    // selectable text can leave focus on the document rather than the dialog.
    function navigate(e:KeyboardEvent) {
      if (e.isComposing || e.altKey || e.metaKey || e.ctrlKey) return
      if (e.key==='ArrowRight' || e.key==='PageDown') setIndex(i=>Math.min(last, i+1))
      else if (e.key==='ArrowLeft' || e.key==='PageUp') setIndex(i=>Math.max(0, i-1))
      else if (e.key==='Home') setIndex(0)
      else if (e.key==='End') setIndex(last)
      else return
      e.preventDefault()
      e.stopPropagation()
    }
    window.addEventListener('keydown',navigate,true)
    return () => window.removeEventListener('keydown',navigate,true)
  }, [last])
  return <dialog className="tf-slides" aria-label="演示模式" ref={dialog} onCancel={e=>{e.preventDefault();close()}}>
    <header><strong>{title}</strong><button onClick={close}>退出演示 <kbd>Esc</kbd></button></header>
    <article ref={article} tabIndex={0} onClickCapture={e=>{
      const target = (e.target as Element).closest('a')
      if (target && !target.hasAttribute('download')) e.preventDefault()
    }}>
      <VersionPreview key={index} doc={slides[index]} />
    </article>
    <footer>
      <button disabled={!index} onClick={()=>setIndex(index-1)}>← 上一页</button>
      <span aria-live="polite">{index+1} / {slides.length}</span>
      <button disabled={index===last} onClick={()=>setIndex(index+1)}>下一页 →</button>
    </footer>
  </dialog>
}
