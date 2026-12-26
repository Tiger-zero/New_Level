import { useCallback, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Doc } from './data'
import { slidesFor, type SlideMode } from './slides'
import { useSlideInk } from './SlideInk'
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

const modes = [
  ['manual','手动','M','按顶层分割线分页'],
  ['auto','自动','A','按标题和顶层分割线分页'],
  ['continuous','连续','C','整篇滚动阅读'],
] as const

function visibleBlock(view:Element|null, selector:string, inset=0) {
  if (!view) return
  const top = view.getBoundingClientRect().top + inset
  for (const el of view.querySelectorAll<HTMLElement>(selector+' > :is([data-id],.tableWrapper)')) {
    if (el.tagName==='HR' || !el.getClientRects().length || el.getBoundingClientRect().bottom<=top) continue
    // Table node views can expose only their row IDs.
    const id=el.dataset.id ?? el.querySelector<HTMLElement>('[data-id]')?.dataset.id
    if (id) return id
  }
}

function paginate(doc:Doc, mode:SlideMode, anchor?:string) {
  const {slides,initial}=slidesFor(doc,anchor,mode)
  return {slides,mode,index:initial,anchor}
}

export default function Presentation({doc, title, close}: {doc:Doc, title:string, close:()=>void}) {
  const article = useRef<HTMLElement>(null)
  const dialog = useRef<HTMLDialogElement>(null)
  const [deck,setDeck] = useState(() => paginate(doc,'manual',
    visibleBlock(document.querySelector('.ws-document'),'.editor-paper .editor-prose',64)))
  const {mode,slides,index}=deck
  const [layer,setLayer] = useState<'help'|'slides'|'outline'|null>(null)
  const last = slides.length-1
  const continuous=mode==='continuous'
  const pageKey=mode+'-'+index
  const ink=useSlideInk({pageKey,active:!layer,scroller:article})
  const headings=useMemo(()=>slides.flatMap((slide,page)=>slide.content
    .filter(n=>n.type==='heading' && n.attrs?.id)
    .map(n=>({id:n.attrs.id,level:n.attrs.level,title:excerpt(n) || '未命名章节',page}))),[slides])

  useLayoutEffect(() => {
    const node = dialog.current!
    const frame = document.querySelector('.ws-document')
    const scroll = frame?.scrollTop
    node.showModal()
    article.current?.focus({preventScroll:true})
    return () => {
      node.close()
      if (frame && scroll !== undefined) frame.scrollTop = scroll
    }
  }, [])
  // Tiptap mounts asynchronously. Wait for the actual view, even for a jump
  // to another heading on the same slide.
  const position = useCallback((root:HTMLElement)=>{
    const panel=article.current
    if (!panel) return
    const target=deck.anchor && root.querySelector('[data-id="'+CSS.escape(deck.anchor)+'"]')
    panel.scrollTop=target ? panel.scrollTop+target.getBoundingClientRect().top-panel.getBoundingClientRect().top-28 : 0
  },[deck])

  function switchMode(next:SlideMode) {
    if (next!==mode) {
      const anchor=visibleBlock(article.current,'.ws-preview .tiptap',24) ?? slides[index].content[0]?.attrs?.id
      setDeck(paginate(doc,next,anchor))
    }
    article.current?.focus({preventScroll:true})
  }
  function go(page:number,anchor?:string) {
    if (ink.boardOpen) ink.escape()
    setLayer(null)
    setDeck({...deck,index:page,anchor})
  }
  function step(by:number) {
    if (!continuous && index+by>=0 && index+by<=last) go(index+by)
    else if (ink.boardOpen) ink.escape()
    else if (continuous) {
      const panel=article.current!
      panel.scrollBy(0,by*panel.clientHeight*.88)
    }
  }
  const navigate=useEffectEvent((e:KeyboardEvent)=>{
    if (e.defaultPrevented || e.isComposing || e.altKey || e.metaKey || e.ctrlKey) return
    const k=e.key.toLowerCase()
    const popup=k==='?'?'help':k==='t'?'slides':k==='l'?'outline':null
    const next=modes.find(m=>m[2].toLowerCase()===k)
    if (popup) {
      if (!e.repeat) setLayer(old=>old===popup ? null : popup)
    } else if (layer) return
    else if ((k===' ' || k==='enter') && e.target instanceof Element && e.target.closest('button,a')) return
    else if (next) switchMode(next[0])
    else if (['arrowright','arrowdown','pagedown','n',' ','enter'].includes(k)) step(1)
    else if (['arrowleft','arrowup','pageup','p','backspace'].includes(k)) step(-1)
    else if (k==='home' || k==='r') go(0)
    else if (k==='end') {
      if (continuous) article.current!.scrollTop=article.current!.scrollHeight
      else go(last)
    } else return
    e.preventDefault()
    e.stopPropagation()
  })
  useLayoutEffect(()=>{
    // The read-only view can consume arrow keys before the dialog sees them.
    function key(e:KeyboardEvent) { navigate(e) }
    window.addEventListener('keydown',key,true)
    return ()=>window.removeEventListener('keydown',key,true)
  },[])
  return <><dialog className="tf-slides" aria-label="演示模式" ref={dialog}
    onCancel={e=>{e.preventDefault();if (!ink.escape()) close()}}>
    <header><strong title={title}>{title}</strong>
      <div role="group" aria-label="演示分页" className="tf-slide-modes">
        {modes.map(([value,label,key,hint])=>
          <button key={value} aria-pressed={mode===value} onClick={()=>switchMode(value)} title={hint+'（'+key+'）'}>
            {label}<kbd>{key}</kbd>
          </button>)}
      </div>
      <button onClick={()=>setLayer('slides')}>缩略页 <kbd>T</kbd></button>
      <button onClick={()=>setLayer('outline')}>目录 <kbd>L</kbd></button>
      <button onClick={()=>setLayer('help')}>快捷键 <kbd>?</kbd></button>
      <button onClick={close}>退出演示 <kbd>Esc</kbd></button></header>
    <article ref={article} tabIndex={0} onClickCapture={e=>{
      const target = (e.target as Element).closest('a')
      if (target && !target.hasAttribute('download')) e.preventDefault()
    }}>
      <div className="tf-slide-page">
        <VersionPreview key={pageKey} doc={slides[index]} onView={position}/>
        {ink.overlay}
      </div>
    </article>
    <footer>
      <button disabled={!continuous && !index && !ink.boardOpen} onClick={()=>step(-1)}>← {continuous?'上一屏':'上一页'}</button>
      <span aria-live="polite">{continuous?'连续':(index+1)+' / '+slides.length}</span>
      <button disabled={!continuous && index===last && !ink.boardOpen} onClick={()=>step(1)}>{continuous?'下一屏':'下一页'} →</button>
      {ink.toolbar}
    </footer>
  </dialog>
  {layer==='slides' && <Dialog title="演示缩略页" close={()=>setLayer(null)}>
    <div className="tf-slide-grid">{slides.map((slide,i) =>
      <SlideCard key={i} slide={slide} index={i} current={i===index} jump={()=>go(i)}/>)}
    </div>
  </Dialog>}
  {layer==='outline' && <Dialog title="演示标题目录" close={()=>setLayer(null)}>
    {!headings.length && <p>正文中还没有标题。可用 /h1 或 /h2 创建标题。</p>}
    <div className="tf-slide-outline">{headings.map(({id,level,title,page})=>
      <button key={id} onClick={()=>go(page,id)} style={{paddingLeft:10+(level-1)*14}}>
        <small>H{level}</small><span>{title}</span>{!continuous && <small>第 {page+1} 页</small>}
      </button>)}</div>
  </Dialog>}
  {layer==='help' && <Dialog title="演示快捷键" close={()=>setLayer(null)}>
    <dl className="tf-slide-keys">
      <dt>手动 / 自动 / 连续</dt><dd>M 分割线 · A 标题和分割线 · C 整篇滚动</dd>
      <dt>上一页或上一屏</dt><dd>← ↑ P Backspace PageUp</dd>
      <dt>下一页或下一屏</dt><dd>→ ↓ N 空格 Enter PageDown</dd>
      <dt>从头开始 / 末页</dt><dd>R 或 Home / End</dd>
      <dt>缩略页 / 标题目录</dt><dd>T / L</dd>
      <dt>激光笔 / 画笔 / 橡皮擦</dt><dd>G / 1 / 2</dd>
      <dt>撤销 / 重做标注</dt><dd>{/Mac|iPhone|iPad/.test(navigator.platform)?'⌘ Z / ⌘ Shift Z':'Ctrl + Z / Ctrl + Shift + Z'}</dd>
      <dt>清空当前笔迹</dt><dd>E</dd>
      <dt>黑板 / 白板</dt><dd>B 或句点 / W 或逗号</dd>
      <dt>快捷键提示</dt><dd>?</dd>
      <dt>关闭浮层或工具，再退出</dt><dd>Esc</dd>
    </dl>
    <p>标注按分页方式和页码分开保留，黑白板各自独立。退出演示后全部清除。</p>
  </Dialog>}</>
}
