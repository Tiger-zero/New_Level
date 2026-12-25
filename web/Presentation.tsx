import { useLayoutEffect, useRef, useState } from 'react'
import type { Doc } from './data'
import { slidesFor } from './slides'
import type { JSONContent } from '@tiptap/core'
import Dialog from './Dialog'
import VersionPreview from './VersionPreview'
import './presentation.css'

function excerpt(node:JSONContent):string {
  if (node.text) return node.text.slice(0,90)
  let text=''
  for (const child of node.content || []) {
    if (text.length >= 90) break
    text += excerpt(child)
  }
  return text || node.attrs?.alt || ''
}

function SlideCard({slide,index,current,jump}:{slide:Doc,index:number,current:boolean,jump:()=>void}) {
  const heading=slide.content.find(n=>n.type==='heading' && n.content?.length)
  const first=slide.content.find(n=>n!==heading && n.content?.length)
  return <button type="button" aria-current={current?'page':undefined} onClick={jump}>
    <small>第 {index+1} 页</small>
    <strong>{excerpt(heading || slide) || '无标题'}</strong>
    {heading && first && <span>{excerpt(first)}</span>}
  </button>
}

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
  const [layer,setLayer] = useState<'help'|'slides'|null>(null)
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
      if (e.key==='?' || e.key.toLowerCase()==='t') {
        const key=e.key==='?'?'help':'slides'
        if (!e.repeat) setLayer(old=>old===key ? null : key)
      }
      else if (layer) return
      else if (e.key==='ArrowRight' || e.key==='PageDown') setIndex(i=>Math.min(last, i+1))
      else if (e.key==='ArrowLeft' || e.key==='PageUp') setIndex(i=>Math.max(0, i-1))
      else if (e.key==='Home') setIndex(0)
      else if (e.key==='End') setIndex(last)
      else return
      e.preventDefault()
      e.stopPropagation()
    }
    window.addEventListener('keydown',navigate,true)
    return () => window.removeEventListener('keydown',navigate,true)
  }, [last,layer])
  return <><dialog className="tf-slides" aria-label="演示模式" ref={dialog} onCancel={e=>{e.preventDefault();close()}}>
    <header><strong>{title}</strong>
      <button onClick={()=>setLayer('slides')}>缩略页 <kbd>T</kbd></button>
      <button onClick={()=>setLayer('help')}>快捷键 <kbd>?</kbd></button>
      <button onClick={close}>退出演示 <kbd>Esc</kbd></button></header>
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
  {layer==='slides' && <Dialog title="演示缩略页" close={()=>setLayer(null)}>
    <div className="tf-slide-grid">{slides.map((slide,i) =>
      <SlideCard key={i} slide={slide} index={i} current={i===index} jump={()=>{setIndex(i);setLayer(null)}}/>)}
    </div>
  </Dialog>}
  {layer==='help' && <Dialog title="演示快捷键" close={()=>setLayer(null)}>
    <dl className="tf-slide-keys">
      <dt>上一页 / 下一页</dt><dd>← / → 或 PageUp / PageDown</dd>
      <dt>首页 / 末页</dt><dd>Home / End</dd>
      <dt>缩略页</dt><dd>T</dd>
      <dt>快捷键提示</dt><dd>?</dd>
      <dt>关闭浮层，随后退出演示</dt><dd>Esc</dd>
    </dl>
  </Dialog>}</>
}
