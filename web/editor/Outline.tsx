import { useLayoutEffect, useRef, useState } from 'react'
import type { Chapter } from './sections'
import { Icon } from './icons'

export interface OutlineProps {
  items: Chapter[], active: string, folded: Set<string>, readOnly: boolean, open: boolean,
  onClose: () => void, onJump: (id: string) => void, onFold: (id: string) => void,
  onMove: (source: string, target: string, after: boolean) => void,
  moving: string | null, setMoving: (id: string | null) => void,
}

export function MoveDialog({ source, siblings, close, move }: {
  source: Chapter, siblings: Chapter[], close: () => void, move: (targetId: string, after: boolean) => void
}) {
  const i = siblings.findIndex(s => s.id === source.id)
  const neighbor = siblings[i + 1] ?? siblings[i - 1]
  const [target, setTarget] = useState(neighbor?.id || '')
  const [after, setAfter] = useState(!!siblings[i + 1])
  const changes = siblings.findIndex(s => s.id === target) + Number(after)
  const noop = !target || changes === i || changes === i + 1
  return <div className="editor-shade" onMouseDown={e => { if (e.target === e.currentTarget) close() }}>
    <section className="editor-move-modal" role="dialog" aria-modal="true" aria-label="移动整章" onKeyDown={e => { if (e.key === 'Escape') close() }}>
      <div className="editor-modal-title"><h3>移动整章</h3><button type="button" onClick={close} aria-label="关闭"><Icon name="close"/></button></div>
      <p>将「{source.title}」及其下属内容移到同级章节旁。</p>
      <label>目标章节<select autoFocus value={target} aria-label="目标章节" onChange={e => setTarget(e.target.value)}>
        {siblings.filter(s => s.id !== source.id).map(c => <option key={c.id} value={c.id}>{c.title}</option>)}
      </select></label>
      <label>放置位置<select value={after ? 'after' : 'before'} aria-label="放置位置" onChange={e => setAfter(e.target.value === 'after')}>
        <option value="before">目标章节之前</option><option value="after">目标章节之后</option>
      </select></label>
      {target && <div className="editor-move-preview">
        {after && <span>{siblings.find(s => s.id === target)?.title}</span>}
        <strong>↳ {source.title}</strong>
        {!after && <span>{siblings.find(s => s.id === target)?.title}</span>}
      </div>}
      <div className="editor-modal-actions"><button onClick={close}>取消</button><button className="ws-primary" disabled={noop} onClick={() => move(target, after)}>确认移动</button></div>
    </section>
  </div>
}

// Only scroll the outline list. scrollIntoView() could also move the document.
function revealChapter(list: HTMLElement) {
  const row = list.querySelector<HTMLElement>('.editor-outline-row.active')
  if (!row || !list.clientHeight) return
  const top = row.offsetTop
  const bottom = top + row.offsetHeight
  if (top < list.scrollTop || bottom > list.scrollTop + list.clientHeight) {
    list.scrollTop = top - (list.clientHeight - row.offsetHeight) / 2
  }
}

export default function Outline(p: OutlineProps) {
  const nav = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    if (nav.current) revealChapter(nav.current)
  }, [p.active, p.open, p.folded, p.items])
  useLayoutEffect(() => {
    const list = nav.current!
    // The desktop panel can also be hidden by focus mode or a breakpoint.
    const observer = new ResizeObserver(() => revealChapter(list))
    observer.observe(list)
    return () => observer.disconnect()
  }, [])
  const source = p.items.find(s => s.id === p.moving)
  const hidden = new Set<string>()
  const depths = new Map<string, number>()
  return <>
    {p.open && <button className="editor-outline-backdrop" aria-label="收起目录" onClick={p.onClose}/>}
    <aside className={'editor-outline' + (p.open ? ' is-open' : '')} aria-label="页内大纲">
      <div className="editor-outline-title"><span><Icon name="outline"/>文档大纲</span><button type="button" title="收起大纲" aria-label="收起大纲" onMouseDown={e => e.preventDefault()} onClick={p.onClose}><Icon name="panel"/></button></div>
      {!p.items.length && <p className="editor-outline-empty">添加标题后将在这里显示。</p>}
      <nav ref={nav}>{p.items.map(c => {
        if (c.parent && (p.folded.has(c.parent) || hidden.has(c.parent))) { hidden.add(c.id); return null }
        const depth = c.parent ? (depths.get(c.parent) ?? 0) + 1 : 0
        depths.set(c.id, depth)
        const siblings = p.items.filter(s => s.level === c.level && s.parent === c.parent)
        const i = siblings.findIndex(s => s.id === c.id)
        return <div className={'editor-outline-row' + (c.id === p.active ? ' active' : '')} key={c.id} data-outline-id={c.id} style={{paddingLeft: Math.min(4,depth)*9}}>
          <button type="button" className="editor-outline-link" aria-current={c.id === p.active ? 'location' : undefined} onClick={() => p.onJump(c.id)} title={c.title}>{c.title}</button>
          <span className="editor-outline-actions">
            <button type="button" aria-label={p.folded.has(c.id) ? '展开章节' : '折叠章节'} title={p.folded.has(c.id) ? '展开章节' : '折叠章节'} aria-expanded={!p.folded.has(c.id)} onClick={() => p.onFold(c.id)}><Icon size={16} name={p.folded.has(c.id) ? 'right' : 'fold'}/></button>
            {!p.readOnly && <>
              <button className="editor-outline-step" type="button" aria-label="上移章节" title="上移章节" disabled={!i} onClick={() => p.onMove(c.id, siblings[i-1].id, false)}><Icon size={13} name="up"/></button>
              <button className="editor-outline-step" type="button" aria-label="下移章节" title="下移章节" disabled={i+1 === siblings.length} onClick={() => p.onMove(c.id, siblings[i+1].id, true)}><Icon size={13} name="down"/></button>
              <button type="button" aria-label="移动整章" title="移动整章…" disabled={siblings.length < 2} onClick={() => p.setMoving(c.id)}><Icon size={14} name="move"/></button>
            </>}
          </span>
        </div>
      })}</nav>
    </aside>
    {source && <MoveDialog key={source.id} source={source} siblings={p.items.filter(s => s.level === source.level && s.parent === source.parent)}
      close={() => p.setMoving(null)} move={(target, after) => { p.onMove(source.id, target, after); p.setMoving(null) }}/>}
  </>
}
