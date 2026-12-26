import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { api } from './data'
import { visitor, type Role } from './Participation'

type Counts = Record<string,number>
type Marker = {id: string, count: number, top: number, label: string}

// Keep controls outside ProseMirror so a comment never mutates a document,
// a shared selection, or its layout. The rail scrolls with the manuscript.
export function CommentBubbles({role, total, open}: {
  role: Role; total: number; open: (blockId:string) => void
}) {
  const layer = useRef<HTMLDivElement>(null)
  const [counts,setCounts] = useState<Counts>()
  const [markers,setMarkers] = useState<Marker[]>([])
  const guest = 'token' in role
  const key = guest ? role.token : role.pageId
  useEffect(() => {
    let active = true, loading = false
    async function refresh() {
      if (loading || document.hidden || !navigator.onLine) return
      loading = true
      try {
        const data = guest ? await visitor<{blocks?:Counts}>(key,'/feedback?blocks=1')
          : await api<{blocks:Counts}>('pages/'+key+'/feedback?blocks=1')
        if (active) setCounts(data.blocks)
      } catch {
        if (active) setCounts(undefined)
      } finally { loading = false }
    }
    void refresh()
    const timer = window.setInterval(refresh, 15000)
    window.addEventListener('focus',refresh)
    return () => {
      active=false
      clearInterval(timer)
      window.removeEventListener('focus',refresh)
    }
  }, [guest,key,total])

  useLayoutEffect(() => {
    const rail = layer.current
    const sheet = rail?.parentElement
    if (!sheet || !rail || !counts || !Object.keys(counts).length) {
      setMarkers([])
      return
    }
    let frame = 0
    let targets: HTMLElement[] | undefined
    function measure() {
      frame = 0
      const prose = sheet!.querySelector<HTMLElement>('.editor-prose')
      if (!prose) return setMarkers([])
      // Text and style changes can move every bubble without changing its
      // block. Only refresh the target list when IDs or block nodes change.
      targets ??= Array.from(prose.querySelectorAll<HTMLElement>('[data-id]'))
        .filter(block => counts![block.dataset.id!])
      const origin = rail!.getBoundingClientRect()
      const next:Marker[] = []
      for (const block of targets) {
        const rect = block.getClientRects()[0]
        if (!rect) continue
        const id = block.dataset.id!
        const label = Array.from((block.textContent || '').slice(0,48)).slice(0,24).join('')
        next.push({id,count:counts![id],top:rect.top-origin.top,label})
      }
      next.sort((a,b) => a.top-b.top)
      for (let i=1;i<next.length;i++) next[i].top = Math.max(next[i].top,next[i-1].top+23)
      const left = (prose.getBoundingClientRect().right - sheet!.getBoundingClientRect().left + sheet!.scrollLeft)+'px'
      if (rail!.style.left !== left) rail!.style.left = left
      setMarkers(old => old.length===next.length && old.every((m,i) => m.id===next[i].id &&
        m.count===next[i].count && m.top===next[i].top && m.label===next[i].label) ? old : next)
    }
    const schedule = () => { if (!frame) frame=requestAnimationFrame(measure) }
    const resize = new ResizeObserver(schedule)
    const mutations = new MutationObserver(records => {
      for (const record of records) {
        if (rail.contains(record.target)) continue
        if (record.attributeName==='data-id' || (record.type==='childList' &&
          [...record.addedNodes,...record.removedNodes].some(node =>
            node instanceof Element && (node.hasAttribute('data-id') || node.querySelector('[data-id]'))))) {
          targets = undefined
        }
        schedule()
      }
    })
    resize.observe(sheet)
    if (sheet.firstElementChild) resize.observe(sheet.firstElementChild)
    mutations.observe(sheet,{childList:true,subtree:true,characterData:true,attributes:true,attributeFilter:['class','data-id','style']})
    sheet.addEventListener('load',schedule,true)
    window.addEventListener('resize',schedule)
    schedule()
    return () => {
      cancelAnimationFrame(frame)
      resize.disconnect()
      mutations.disconnect()
      sheet.removeEventListener('load',schedule,true)
      window.removeEventListener('resize',schedule)
    }
  },[counts])
  return <div className="comment-bubbles" ref={layer}>
    {markers.map(m => <button type="button" key={m.id} style={{top:m.top}}
      title={m.label+' · 查看本段讨论'} aria-label={'本段有 '+m.count+' 条未解决评论 · '+m.label}
      onClick={() => open(m.id)}>{m.count>99?'99+':m.count}</button>)}
  </div>
}
