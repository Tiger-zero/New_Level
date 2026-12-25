import {useEffect, useLayoutEffect, useRef, useState, type MouseEvent} from 'react'
import {api, read, type Snapshot} from './data'
import {Tool} from './Controls'
import {feature} from './feature'

import type {AttachmentFile} from './AttachmentReader'
const Reader=feature('附件预览',()=>import('./AttachmentReader'))
const Preview = feature('参考页', () => import('./VersionPreview'))

export type Reference = {seq:number, id:string, scroll?:number,file?:AttachmentFile, block?:string, local?: Snapshot}
type Props = {
  target: Reference
  userId: string
  mobile: boolean
  back?:()=>void;swap?:()=>void
  close: () => void
  onReference: (id:string, block?:string) => void
  onOpen: (id:string, block?:string) => void
}

// A passive snapshot with no Writer, autosave, history or collaboration room.
export default function ReferencePane({target, userId, mobile, close, back, swap, onReference, onOpen}:Props) {
  const {id, block, local} = target
  const [snapshot, setSnapshot] = useState(local)
  const [offline, setOffline] = useState(false)
  const [error, setError] = useState('')
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    if (local || target.file) return
    let current = true
    async function load() {
      let page: Snapshot | undefined, cached = false
      try {
        page = await api<Snapshot>('pages/' + id)
      } catch (e) {
        // Never use the cache after a server-side deletion or denial.
        if (!(e instanceof TypeError)) throw e
        page = await read<Snapshot>(userId + '/page/' + id)
        if (!page) throw new Error('当前离线，本机没有此页面的副本。')
        cached = true
      }
      if (!current) return
      if (page.id !== id || page.deletedAt) throw new Error('页面不存在或无权查看。')
      setOffline(cached)
      setSnapshot(page)
    }
    load().catch(e => {
      if (current) setError(e instanceof Error ? e.message : '暂时无法读取参考页')
    })
    return () => { current = false }
  }, [id, local, userId])
  useLayoutEffect(() => {
    const el = dialog.current
    if (!el || !mobile) return
    el.showModal()
    return () => el.close()
  }, [mobile])
  useLayoutEffect(()=>{
    if(target.scroll===undefined)return
    const body=document.querySelector<HTMLElement>('.ws-reference-body')
    if(!body)return
    const restore=()=>{body.scrollTop=target.scroll!}
    const watch=new MutationObserver(()=>{if(body.querySelector('.tiptap,pre,canvas')){restore();watch.disconnect()}})
    watch.observe(body,{childList:true,subtree:true})
    const frame=requestAnimationFrame(restore)
    return ()=>{watch.disconnect();cancelAnimationFrame(frame)}
  },[target,snapshot])
  function follow(e:MouseEvent) {
    const a = e.target instanceof Element && e.target.closest<HTMLAnchorElement>('a[href]')
    if (!a || a.hasAttribute('download')) return
    e.preventDefault()
    const href = a.getAttribute('href') || ''
    if (href.startsWith('#b-')) return onReference(id, href.slice(3))
    if (a.origin === location.origin && !a.search && /^\/p\/[a-f\d-]{36}$/i.test(a.pathname) &&
      (!a.hash || /^#b-[a-f\d-]{36}$/i.test(a.hash))) {
      return onReference(a.pathname.slice(3), a.hash.slice(3) || undefined)
    }
    if (['http:', 'https:', 'mailto:'].includes(a.protocol)) window.open(a.href, '_blank', 'noopener,noreferrer')
  }
  const body = <>
    <header>
      {back&&<button onClick={back}>← 后退</button>}
      <span>{target.file?'附件预览':offline?'参考页 · 离线副本':'参考页 · 只读'}</span>
      {snapshot&&swap&&<button onClick={swap}>左右互换</button>}
      {snapshot && <button onClick={() => {close(); onOpen(id,block)}}>在正文打开</button>}
      <Tool name="close" label="关闭参考页" click={close}/>
    </header>
    {target.file?<Reader file={target.file}/>:snapshot ?
      <div className="ws-reference-body" onClickCapture={follow}>
        <h2>{snapshot.title}</h2>
        <Preview doc={snapshot.doc} reference={target}/>
      </div> : <p role="status">{error || '正在读取参考页…'}</p>}
  </>
  return mobile ? <dialog ref={dialog} aria-label="参考页" className="ws-reference" onCancel={e => {
    e.preventDefault()
    close()
  }}>{body}</dialog> : <aside aria-label="参考页" className="ws-reference">{body}</aside>
}
