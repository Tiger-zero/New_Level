import {useEffect, useLayoutEffect, useRef, useState, type MouseEvent} from 'react'
import {api, read, type Snapshot} from './data'
import {Tool} from './Controls'
import {feature} from './feature'

const Preview = feature('参考页', () => import('./VersionPreview'))

export type Reference = {seq:number, id:string, block?:string, local?: Snapshot}
type Props = {
  target: Reference
  userId: string
  mobile: boolean
  close: () => void
  onReference: (id:string, block?:string) => void
  onOpen: (id:string, block?:string) => void
}

// A passive snapshot with no Writer, autosave, history or collaboration room.
export default function ReferencePane({target, userId, mobile, close, onReference, onOpen}:Props) {
  const {id, block, local} = target
  const [snapshot, setSnapshot] = useState(local)
  const [offline, setOffline] = useState(false)
  const [error, setError] = useState('')
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    if (local) return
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
      <span>参考页 · {offline ? '离线副本' : '只读'}</span>
      {snapshot && <button onClick={() => {close(); onOpen(id,block)}}>在正文打开</button>}
      <Tool name="close" label="关闭参考页" click={close}/>
    </header>
    {snapshot ?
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
