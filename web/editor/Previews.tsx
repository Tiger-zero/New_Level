import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { Editor, JSONContent } from '@tiptap/core'
import type { Node } from '@tiptap/pm/model'
import { NodeSelection, Plugin, PluginKey } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import { read, type Snapshot, type Page } from '../data'
import { hostedImage, validHref } from './schema'
import { blockOffset } from './sections'
import { Icon } from './icons'
import OcrPanel from './OcrPanel'
import './previews.css'

type Props = {
  editor: Editor | null
  pageId: string
  userId: string
  pages: Map<string, Page>
  readOnly: boolean
  onOpenPage: (id: string, block?: string) => void
  onReference: (id: string, block?: string) => void
}
type Reference = { id: string, block?: string }
type Target = { anchor: HTMLElement, ref: Reference } | HTMLImageElement

function internal(href: string) {
  if (!href) return
  let url: URL
  try { url = new URL(href, location.href) } catch { return }
  if (url.origin !== location.origin || url.search || !url.pathname.startsWith('/p/')) return
  if (!validHref(url.pathname + url.hash)) return
  return { id: url.pathname.slice(3).toLowerCase(), block: url.hash.slice(3) || undefined }
}

// In reading mode, links must still open on a single tap. Provide separate
// focusable controls without altering the document, clipboard or saved JSON.
const controls = new PluginKey<DecorationSet>('reader-previews')
function readerControls(doc: Node) {
  const widgets: Decoration[] = []
  doc.descendants((node, pos, parent, index) => {
    const image = node.type.name === 'image' && hostedImage(node.attrs.src)
    const link = node.marks.find(m => m.type.name === 'link')
    if (!image && (!link || !internal(link.attrs.href) || link.isInSet(parent?.maybeChild(index + 1)?.marks ?? []))) return
    widgets.push(Decoration.widget(pos + node.nodeSize, () => {
      const button = document.createElement('button')
      button.type = 'button'
      button.className = image ? 'editor-view-image' : 'editor-view-link'
      button.dataset.preview = image ? '' : link!.attrs.href
      button.setAttribute('aria-label', image ? '查看大图' : '预览链接')
      button.textContent = image ? '查看大图' : '预览'
      return button
    }, { side: -1, marks: [], stopEvent: () => true, ignoreSelection: true }))
  })
  return DecorationSet.create(doc, widgets)
}

function findBlock(node: JSONContent, id: string): JSONContent | undefined {
  if (node.attrs?.id === id) return node
  for (const child of node.content ?? []) {
    const result = findBlock(child,id)
    if (result) return result
  }
}

function excerpt(node: JSONContent) {
  let text = ''
  function visit(n: JSONContent) {
    if (n.type === 'text') text += n.text?.slice(0, 181) ?? ''
    else if (n.type === 'hardBreak') text += ' '
    else if (n.type === 'image') text += ' [图片] ' + (n.attrs?.alt || '')
    else if (n.type === 'attachment') text += ' [附件] ' + (n.attrs?.name || '')
    else {
      for (const child of n.content ?? []) {
        visit(child)
        if (text.length > 180) break
      }
      if (text && !text.endsWith(' ')) text += ' '
    }
  }
  visit(node)
  text = text.replace(/\s+/g, ' ').trim()
  return (text.length > 180 ? text.slice(0,180) + '…' : text) || '暂无文字摘要'
}

type Summary = { title?: string, text: string, offline?: boolean }
async function summarize({editor, pageId, userId, pages}: Props, {id, block}: Reference, signal: AbortSignal): Promise<Summary> {
  const missing = { text: '页面不存在或无权查看。' }
  const page = pages.get(id)
  if (!page || page.deletedAt) return missing
  let target: JSONContent | undefined, title = page.title, offline = false
  if (id === pageId && editor) {
    // Use unsaved local edits. Avoid serializing a long document on hover.
    const doc = editor.state.doc
    if (!block) return { title, text: doc.textBetween(0, Math.min(doc.content.size, 180), ' ').trim() || '暂无文字摘要' }
    const pos = blockOffset(doc,block)
    if (pos !== null) target = doc.nodeAt(pos)?.toJSON()
  } else {
    let snapshot: Snapshot | undefined
    try {
      const response = await fetch('/api/pages/' + id, { cache: 'no-store', redirect: 'manual', signal })
      // A denial or deletion must never be bypassed by a cached copy.
      if (!response.ok) return [401,403,404].includes(response.status) ? missing : {text: '暂时无法读取页面。'}
      snapshot = await response.json()
    } catch (error) {
      if (!(error instanceof TypeError) || signal.aborted) throw error
      snapshot = await read<Snapshot>(userId + '/page/' + id)
      if (!snapshot) return {text: '当前离线，本机没有此页面的副本。'}
      offline = true
    }
    if (!snapshot || snapshot.id !== id || snapshot.deletedAt) return missing
    target = block ? findBlock(snapshot.doc,block) : snapshot.doc
    title = snapshot.title
  }
  return target ? {title, text: excerpt(target), offline} : {text: '来源内容块已移除。'}
}

function ReferenceCard({anchor, target, props, close}: {
  anchor: HTMLElement, target: Reference, props: Props, close: () => void
}) {
  const card = useRef<HTMLElement>(null)
  const [summary, setSummary] = useState<Summary>()
  const {editor, pageId, userId, pages, onOpenPage} = props
  useEffect(() => {
    const controller = new AbortController()
    const signal = controller.signal
    summarize(props, target, signal).then(
      value => { if (!signal.aborted) setSummary(value) },
      () => { if (!signal.aborted) setSummary({text:'暂时无法读取页面。'}) },
    )
    return () => controller.abort()
  }, [editor, pageId, userId, pages, target.id, target.block])
  useLayoutEffect(() => {
    const el = card.current!, box = anchor.getBoundingClientRect()
    const top = box.bottom + 8
    const above = top + el.offsetHeight > innerHeight - 8 && box.top > innerHeight - box.bottom
    el.style.left = Math.max(8, Math.min(box.left, innerWidth - el.offsetWidth - 8)) + 'px'
    el.style.top = Math.max(8, Math.min(above ? box.top - el.offsetHeight - 8 : top, innerHeight - el.offsetHeight - 8)) + 'px'
  }, [anchor, summary])
  return <section className="editor-reference" aria-label="链接预览" ref={card}>
    <header><Icon name="page"/><strong>{summary?.title ?? '链接预览'}</strong>
      <button type="button" aria-label="关闭预览" onClick={close}><Icon name="close"/></button>
    </header>
    <p role="status">{summary?.text ?? '正在读取…'}</p>
    {summary?.title && <footer>
      {summary.offline && <span>离线副本</span>}
      <button type="button" onMouseDown={e => e.preventDefault()} onClick={() => { close(); props.onReference(target.id, target.block) }}>
        在右侧打开
      </button>
      <button type="button" onClick={() => { close(); onOpenPage(target.id, target.block) }}>
        {target.block ? '定位原文' : '打开页面'}<Icon name="right"/>
      </button>
    </footer>}
  </section>
}

function Lightbox({source, close}: {source: HTMLImageElement, close: () => void}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const image = useRef<HTMLImageElement>(null)
  const [size, setSize] = useState<'fit' | 'width' | number>('fit')
  const [failed, setFailed] = useState(false)
  const [ocr, setOcr] = useState(false)
  const id = hostedImage(source.src)
  useLayoutEffect(() => {
    const node = dialog.current!, frame = source.closest('.ws-document')
    const top = frame?.scrollTop ?? 0, left = frame?.scrollLeft ?? 0
    const trigger = source.nextElementSibling
    const previous = document.activeElement !== document.body ? document.activeElement :
      trigger?.matches('.editor-view-image') ? trigger : source.closest('.editor-prose')
    node.showModal()
    return () => {
      node.close()
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({preventScroll:true})
      frame?.scrollTo({top, left, behavior:'instant'})
    }
  }, [])
  function zoom(factor: number) {
    const el = image.current
    if (el?.naturalWidth) setSize(Math.max(.05, Math.min(12, el.width / el.naturalWidth * factor)))
  }
  return <dialog ref={dialog} className="editor-lightbox" aria-label="图片预览"
    onCancel={e => {e.preventDefault(); e.stopPropagation(); ocr ? setOcr(false) : close()}}
    onKeyDown={e => {
      e.stopPropagation()
      if (ocr || e.ctrlKey || e.metaKey || e.altKey) return
      if (e.key === '+' || e.key === '=') zoom(1.25)
      if (e.key === '-') zoom(.8)
      if (e.key === '0') setSize('fit')
    }}>
    <button type="button" className="editor-image-close" aria-label="关闭" onClick={close}><Icon name="close" size={23}/></button>
    <div className="editor-image-stage" onClick={e => {if (e.target === e.currentTarget) close()}}>
      {failed ? <p role="status">图片加载失败，请检查网络或文件是否可用。</p> :
        <img ref={image} src={source.src} alt={source.alt || '笔记图片'} onError={() => setFailed(true)}
          className={size === 'fit' ? 'fit' : ''} style={{width: size === 'width' ? '100%' : typeof size === 'number' ? source.naturalWidth * size : undefined}}/>}
    </div>
    {ocr && id ? <OcrPanel image={source} id={id} close={() => setOcr(false)} /> :
    !failed && <div className="editor-image-tools" role="group" aria-label="图片缩放">
      <button type="button" aria-label="缩小" onClick={() => zoom(.8)}>−</button>
      <button type="button" aria-label="放大" onClick={() => zoom(1.25)}>＋</button>
      <button type="button" onClick={() => setSize('width')}>适应宽度</button>
      <button type="button" onClick={() => setSize(1)}>实际大小</button>
      <button type="button" onClick={() => setSize('fit')}>复位</button>
      {id && <button type="button" onClick={() => setOcr(true)}>识别文字</button>}
    </div>}
  </dialog>
}

export default function Previews(props: Props) {
  const {editor, readOnly} = props
  const [target, setTarget] = useState<Target>()
  const [image, setImage] = useState<HTMLImageElement>()
  const timer = useRef(0)
  const show = useCallback((next?: Target, delay = 0) => {
    window.clearTimeout(timer.current)
    if (delay) timer.current = window.setTimeout(() => setTarget(next), delay)
    else setTarget(next)
  }, [])
  const close = useCallback(() => show(), [show])
  useLayoutEffect(() => {
    if (!editor || !readOnly) return
    editor.registerPlugin(new Plugin<DecorationSet>({
      key: controls,
      state: {
        init: (_, state) => readerControls(state.doc),
        apply: (tr, old) => tr.docChanged ? readerControls(tr.doc) : old,
      },
      props: { decorations: state => controls.getState(state) },
    }))
    return () => { editor.unregisterPlugin(controls) }
  }, [editor, readOnly])

  useEffect(() => {
    if (!editor) return
    const dom = editor.view.dom
    function reference(el: Element, delay = 0) {
      const anchor = el.closest<HTMLElement>('a[href],button.editor-view-link')
      if (!anchor || !dom.contains(anchor)) return
      const ref = internal(anchor.dataset.preview ?? anchor.getAttribute('href') ?? '')
      if (ref) show({anchor, ref}, delay)
      return !!ref
    }
    function enter(e: PointerEvent) {
      if (e.pointerType === 'touch' || e.buttons || !(e.target instanceof Element)) return
      if (!readOnly && e.target instanceof HTMLImageElement && hostedImage(e.target.src)) show(e.target)
      else reference(e.target, 240)
    }
    function leave(e: PointerEvent) {
      if (e.pointerType !== 'touch' && e.target instanceof Element && e.target.closest('a,img,.editor-view-link')) show(undefined, 160)
    }
    function click(e: MouseEvent) {
      if (!(e.target instanceof Element)) return
      if (e.target.matches('.editor-view-link')) { reference(e.target); return }
      const img = e.target.matches('.editor-view-image') ? e.target.previousElementSibling : e.target
      if (img instanceof HTMLImageElement && hostedImage(img.src) && (readOnly || e.type === 'dblclick')) {
        e.preventDefault()
        setImage(img)
      }
    }
    function focus(e: FocusEvent) {
      if (e.target instanceof Element && e.target.matches('a[href]')) reference(e.target)
    }
    function selectedImage() {
      if (readOnly || !editor || editor.isDestroyed) return
      const {selection} = editor.state
      if (!(selection instanceof NodeSelection) || selection.node.type.name !== 'image') return
      const img = editor.view.nodeDOM(selection.from)
      if (img instanceof HTMLImageElement && hostedImage(img.src)) return img
    }
    function selected() {
      const img = selectedImage()
      if (img) show(img)
    }
    function key(e: KeyboardEvent) {
      if (e.isComposing || e.ctrlKey || e.metaKey || e.shiftKey) return
      const img = selectedImage()
      if (img && e.key === ' ') {
        e.preventDefault()
        e.stopPropagation()
        setImage(img)
      } else if (e.altKey && e.key === 'Enter') {
        const el = document.getSelection()?.anchorNode?.parentElement
        if (el && reference(el)) { e.preventDefault(); e.stopPropagation() }
      }
    }
    const controller = new AbortController()
    const opts = {signal:controller.signal}
    dom.addEventListener('pointerover', enter, opts)
    dom.addEventListener('pointerout', leave, opts)
    dom.addEventListener('focusin', focus, opts)
    dom.addEventListener('click', click, opts)
    if (!readOnly) dom.addEventListener('dblclick', click, opts)
    dom.addEventListener('keydown', key, {...opts,capture:true})
    editor.on('selectionUpdate', selected)
    editor.on('update', close)
    return () => {
      controller.abort()
      editor.off('selectionUpdate', selected)
      editor.off('update', close)
      window.clearTimeout(timer.current)
    }
  }, [editor, readOnly, show, close])

  useEffect(() => {
    if (!target || image) return
    const dismiss = (e: Event) => {
      if (!(e.target instanceof Element && e.target.closest('.editor-preview'))) close()
    }
    const escape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing) return
      e.preventDefault()
      e.stopPropagation()
      close()
    }
    document.addEventListener('pointerdown', dismiss, true)
    document.addEventListener('focusin', dismiss, true)
    document.addEventListener('scroll', dismiss, true)
    document.addEventListener('keydown', escape, true)
    window.addEventListener('resize', close)
    return () => {
      document.removeEventListener('pointerdown', dismiss, true)
      document.removeEventListener('focusin', dismiss, true)
      document.removeEventListener('scroll', dismiss, true)
      document.removeEventListener('keydown', escape, true)
      window.removeEventListener('resize', close)
    }
  }, [target, image, close])
  const pic = target instanceof HTMLImageElement ? target : null
  const rect = pic?.getBoundingClientRect()
  return <>
    {target && !image && <div className="editor-preview" onPointerEnter={() => window.clearTimeout(timer.current)}
      onPointerLeave={() => show(undefined, 160)}>
      {pic && rect && !readOnly && <button type="button" className="editor-zoom-trigger" title="选中图片后按空格键"
        style={{left:Math.max(8,Math.min(innerWidth - 104,rect.width < 210 ? rect.right + 4 : rect.right - 104)),
          top:Math.min(innerHeight - 44, Math.max(8,rect.top + 8))}}
        onMouseDown={e => e.preventDefault()} onClick={() => setImage(pic)}><Icon name="image"/>查看大图</button>}
      {'ref' in target && <ReferenceCard key={target.ref.id + target.ref.block} anchor={target.anchor} target={target.ref} props={props} close={close}/>}
    </div>}
    {image && <Lightbox source={image} close={() => { close(); setImage(undefined) }}/>}
  </>
}
