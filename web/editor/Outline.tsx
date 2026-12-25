import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import type { Editor } from '@tiptap/core'
import { outlineRows, type Chapter } from './sections'
import { applyNumbers, chapterNumbers, type HeadingNumbers } from './numbering'
import { Icon } from './icons'
import { Icon as WorkspaceIcon } from '../icons'
import { useReadingDrawer } from '../reading'
import './numbering.css'
import './outline-ui.css'

export interface OutlineProps {
  numbers: HeadingNumbers, toggleNumbering: () => void,
  subpages: {id: string, title: string}[], onOpenPage: (id: string) => void,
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

// The outline can hide descendants independently of the manuscript. Keep
// the full sibling lists for reordering and locate a hidden item's visible row.
function outlineTree(items: Chapter[], folded: Set<string>, collapsed: Set<string>) {
  const chapters = outlineRows(items, folded)
  const branches = new Set<string>()
  const hiddenBy = new Map<string, string>()
  const visible = chapters.filter(({chapter: {id, parent}}) => {
    if (!parent) return true
    branches.add(parent)
    const ancestor = hiddenBy.get(parent) ?? (collapsed.has(parent) ? parent : null)
    if (!ancestor) return true
    hiddenBy.set(id, ancestor)
    return false
  })
  return { chapters, branches, hiddenBy, visible }
}

function TitleInfo({title}: {title: string}) {
  return <button type="button" className="editor-outline-info" aria-label={'查看完整标题「' + title + '」'}>
    <svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
      <circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-9v.5"/>
    </svg>
  </button>
}

// A touch reader needs a separate target, since tapping a title always jumps.
// Only measure the list for that mode. Count back the button's width so it
// disappears if resizing gives the title enough room without it.
function useTouchTitles(nav: RefObject<HTMLElement | null>, rows: ReturnType<typeof outlineRows>,
  pages: OutlineProps['subpages'] | null, numbers: HeadingNumbers, wrap: boolean) {
  const [clipped, setClipped] = useState(new Set<string>())
  useLayoutEffect(() => {
    const list = nav.current!
    const touch = matchMedia('(any-pointer: coarse), (max-width: 760px)')
    const measure = () => {
      const next = new Set<string>()
      if (!wrap && touch.matches && list.clientWidth) {
        for (const label of list.querySelectorAll<HTMLElement>('.editor-outline-link')) {
          const row = label.closest<HTMLElement>('[data-outline-id],[data-subpage-id]')!
          const extra = row.querySelector<HTMLElement>('.editor-outline-info')?.offsetWidth || 0
          if (label.scrollWidth > label.clientWidth + extra) next.add(row.dataset.outlineId ?? row.dataset.subpageId!)
        }
      }
      setClipped(prev => prev.size === next.size && [...next].every(id => prev.has(id)) ? prev : next)
    }
    const observer = new ResizeObserver(measure)
    observer.observe(list)
    touch.addEventListener('change', measure)
    measure()
    return () => { observer.disconnect(); touch.removeEventListener('change', measure) }
  }, [nav, rows, pages, numbers, wrap])
  return clipped
}

function TitleTip({anchor, close}: {anchor: HTMLElement, close: () => void}) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const tip = ref.current!
    const row = anchor.closest<HTMLElement>('[data-outline-id],[data-subpage-id]')!
    const box = row.getBoundingClientRect()
    const left = box.left - tip.offsetWidth - 8
    // Beside the list on desktop. In a drawer use whichever side of the
    // row has more space, leaving the tap target itself unobstructed.
    if (left >= 8) {
      tip.style.left = left + 'px'
      tip.style.top = Math.max(8, Math.min(innerHeight - tip.offsetHeight - 8, box.top + (box.height - tip.offsetHeight) / 2)) + 'px'
    } else {
      const below = innerHeight - box.bottom
      tip.style.left = Math.max(8, Math.min(box.left, innerWidth - tip.offsetWidth - 8)) + 'px'
      tip.style.maxHeight = Math.max(below, box.top) - 16 + 'px'
      tip.style.top = (below >= box.top ? box.bottom + 6 : box.top - tip.offsetHeight - 6) + 'px'
    }
    const outside = (e: PointerEvent) => {
      if (!row.contains(e.target as Node) && !tip.contains(e.target as Node)) close()
    }
    // A pointer hover does not move keyboard focus out of the editor.
    const escape = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing) { e.preventDefault(); close() }
    }
    // An arrow key can scroll the list and focus the next row in one turn.
    // Ignore its queued scroll event if we already measured the new position.
    const onScroll = () => { if (row.getBoundingClientRect().top !== box.top) close() }
    window.addEventListener('resize', close)
    document.addEventListener('scroll', onScroll, true)
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', escape)
    return () => {
      window.removeEventListener('resize', close)
      document.removeEventListener('scroll', onScroll, true)
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('keydown', escape)
    }
  }, [anchor, close])
  return createPortal(<div ref={ref} role="tooltip" className="editor-outline-tooltip">{anchor.textContent}</div>, document.body)
}

type RowProps = Pick<OutlineProps, 'readOnly' | 'onJump' | 'onMove' | 'onFold' | 'setMoving'> & {
  chapter: Chapter, depth: number, active: boolean, folded: boolean,
  previous?: string, next?: string, number?: string,
  hasChildren: boolean, collapsed: boolean, info: boolean, toggleGroup: (id: string) => void,
}

// A scroll changes the active flag on only two rows.
const OutlineRow = memo(function OutlineRow({chapter: {id, title}, depth, active, folded, previous, next, number,
  hasChildren, collapsed, info, toggleGroup, readOnly, onJump, onMove, onFold, setMoving}: RowProps) {
  const group = collapsed ? '展开目录组' : '折叠目录组'
  const toggle = folded ? '展开章节' : '折叠章节'
  return <div className={'editor-outline-row' + (active ? ' active' : '')} data-outline-id={id} style={{paddingLeft: Math.min(4,depth)*9}}>
    {hasChildren && <button type="button" className="editor-outline-branch" aria-expanded={!collapsed}
      title={group} aria-label={group + '「' + title + '」'} onMouseDown={e => e.preventDefault()} onClick={() => toggleGroup(id)}>
      <Icon name="right"/>
    </button>}
    <button type="button" className="editor-outline-link" data-chapter-number={number}
      aria-current={active ? 'location' : undefined} onClick={() => onJump(id)}>{title}</button>
    {info && <TitleInfo title={title}/>}
    <span className="editor-outline-actions">
      <button type="button" aria-label={toggle} title={toggle + '正文'} aria-expanded={!folded} onClick={() => onFold(id)}><Icon size={16} name={folded ? 'right' : 'fold'}/></button>
      {!readOnly && <>
        <button className="editor-outline-step" type="button" aria-label="上移章节" title="上移章节" disabled={!previous} onClick={() => previous && onMove(id, previous, false)}><Icon size={13} name="up"/></button>
        <button className="editor-outline-step" type="button" aria-label="下移章节" title="下移章节" disabled={!next} onClick={() => next && onMove(id, next, true)}><Icon size={13} name="down"/></button>
        <button type="button" aria-label="移动整章" title="移动整章…" disabled={!previous && !next} onClick={() => setMoving(id)}><Icon size={14} name="move"/></button>
      </>}
    </span>
  </div>
})

function usePreference(key: string, fallback: boolean) {
  const [value, setValue] = useState(() => {
    try { return (localStorage.getItem(key) ?? String(fallback)) === 'true' }
    catch { return fallback }
  })
  const toggle = useCallback(() => {
    setValue(!value)
    try { localStorage.setItem(key, String(!value)) } catch { /* Use the session value. */ }
  }, [key, value])
  return [value, toggle] as const
}

export function useHeadingNumbers(editor: Editor | null, items: Chapter[]) {
  const [enabled, toggleNumbering] = usePreference('thinkflow-outline-numbering', false)
  const numbers = useMemo(() => enabled ? chapterNumbers(items) : null, [enabled, items])
  useLayoutEffect(() => {
    if (editor && !editor.isDestroyed) applyNumbers(editor.view, numbers)
  }, [editor, numbers])
  return { numbers, toggleNumbering }
}

function Outline(p: OutlineProps) {
  useReadingDrawer(p.open ? '.editor-outline' : null)
  const [settings, setSettings] = useState(false)
  const [wrap, toggleWrap] = usePreference('thinkflow-outline-wrap', false)
  const [includePages, togglePages] = usePreference('thinkflow-outline-subpages', true)
  const withPages = includePages && !!p.subpages.length
  const nav = useRef<HTMLElement>(null)
  const [collapsed, setCollapsed] = useState(new Set<string>())
  const { chapters, branches, hiddenBy, visible } = useMemo(
    () => outlineTree(p.items, p.folded, collapsed), [p.items, p.folded, collapsed])
  const active = hiddenBy.get(p.active) ?? p.active
  const source = p.moving && chapters.find(row => row.chapter.id === p.moving)
  const clipped = useTouchTitles(nav, visible, withPages ? p.subpages : null, p.numbers, wrap)
  const [tip, setTip] = useState<HTMLElement | null>(null)
  const hideTip = useCallback(() => setTip(null), [])
  useLayoutEffect(hideTip, [p.open, visible, p.subpages, p.numbers, wrap, withPages, settings])
  const toggleGroup = useCallback((id: string) => {
    setCollapsed(old => {
      const next = new Set(old)
      if (!next.delete(id)) next.add(id)
      return next
    })
  }, [])
  function showTip(target: EventTarget) {
    const label = (target as HTMLElement).closest('button')?.querySelector<HTMLElement>('.editor-outline-link')
      ?? (target as HTMLElement).closest<HTMLElement>('.editor-outline-link')
    setTip(label && label.scrollWidth > label.clientWidth ? label : null)
  }
  function navigate(e: KeyboardEvent<HTMLElement>) {
    if (e.nativeEvent.isComposing || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return
    const row = (e.target as HTMLElement).closest<HTMLElement>('[data-outline-id],[data-subpage-id]')
    if (!row || !['ArrowUp','ArrowDown','Home','End','ArrowLeft','ArrowRight'].includes(e.key)) return
    const list = e.currentTarget
    const rows = [...list.querySelectorAll<HTMLElement>('[data-outline-id],[data-subpage-id]')]
    const index = rows.indexOf(row)
    let to = index
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      const chapter = visible[index]?.chapter
      if (!chapter) return
      e.preventDefault()
      const right = e.key === 'ArrowRight'
      if (branches.has(chapter.id) && collapsed.has(chapter.id) === right) {
        toggleGroup(chapter.id)
        return
      }
      if (right && branches.has(chapter.id)) to++
      else if (!right && chapter.parent) to = visible.findIndex(r => r.chapter.id === chapter.parent)
      else return
    } else {
      e.preventDefault()
      to = e.key === 'Home' ? 0 : e.key === 'End' ? rows.length - 1 : index + (e.key === 'ArrowUp' ? -1 : 1)
    }
    const dest = rows[to]
    if (!dest) return
    const button = dest.querySelector<HTMLButtonElement>('button.editor-outline-link,button.editor-subpage-link')!
    if (dest.offsetTop < list.scrollTop) list.scrollTop = dest.offsetTop
    if (dest.offsetTop + dest.offsetHeight > list.scrollTop + list.clientHeight)
      list.scrollTop = dest.offsetTop + dest.offsetHeight - list.clientHeight
    button.focus({preventScroll:true})
  }
  useLayoutEffect(() => {
    if (nav.current) revealChapter(nav.current)
  }, [active, p.open, visible, p.numbers, wrap])
  useLayoutEffect(() => {
    const list = nav.current!
    // The desktop panel can also be hidden by focus mode or a breakpoint.
    const observer = new ResizeObserver(() => revealChapter(list))
    observer.observe(list)
    return () => observer.disconnect()
  }, [])
  return <>
    {p.open && <button className="editor-outline-backdrop" tabIndex={-1} aria-label="收起目录" onClick={p.onClose}/>}
    <aside className={'editor-outline' + (p.open ? ' is-open' : '')} aria-label="页内大纲"
      onKeyDown={e => {
        if (e.key === 'Escape' && tip && !e.nativeEvent.isComposing) {
          e.preventDefault()
          e.stopPropagation()
          hideTip()
        }
      }}>
      <div className="editor-outline-title">
        <span><Icon name="outline"/>文档大纲</span>
        <button type="button" title="大纲设置" aria-label="大纲设置" aria-expanded={settings} onMouseDown={e=>e.preventDefault()} onClick={() => setSettings(!settings)}><Icon name="dots"/></button>
        <button type="button" title="收起大纲" aria-label="收起大纲" onMouseDown={e => e.preventDefault()} onClick={p.onClose}><Icon name="panel"/></button>
      </div>
      {settings && <div className="editor-outline-settings">
        {!!branches.size && <div className="editor-outline-bulk" role="group" aria-label="只折叠大纲">
          <button type="button" onMouseDown={e=>e.preventDefault()} onClick={() => setCollapsed(branches)}>全部折叠</button>
          <button type="button" onMouseDown={e=>e.preventDefault()} onClick={() => setCollapsed(new Set())}>全部展开</button>
        </div>}
        <label><input type="checkbox" checked={!!p.numbers} onChange={p.toggleNumbering}/>标题自动编号</label>
        <label><input type="checkbox" checked={wrap} onChange={toggleWrap}/>显示完整标题</label>
        <label><input type="checkbox" checked={includePages} onChange={togglePages}/>包含子页面</label>
      </div>}
      {!p.items.length && !withPages && <p className="editor-outline-empty">添加标题后将在这里显示。</p>}
      <nav ref={nav} className={wrap ? 'show-full-titles' : ''} onKeyDown={navigate}
        onPointerOver={e => { if (e.pointerType !== 'touch') showTip(e.target) }}
        onPointerLeave={e => { if (e.pointerType !== 'touch') hideTip() }}
        onFocus={e => { if (e.target.matches(':focus-visible')) showTip(e.target) }}
        onBlur={hideTip}
        onClick={e => {
          const info = (e.target as HTMLElement).closest('.editor-outline-info')
          if (!info) return hideTip()
          const label = info.parentElement!.querySelector<HTMLElement>('.editor-outline-link')!
          setTip(tip === label ? null : label)
        }}>
        {visible.map(({chapter, depth, siblings, index}) =>
        <OutlineRow key={chapter.id} chapter={chapter} number={p.numbers?.get(chapter.id)} depth={depth} active={chapter.id === active}
          hasChildren={branches.has(chapter.id)} collapsed={collapsed.has(chapter.id)} toggleGroup={toggleGroup} info={clipped.has(chapter.id)}
          previous={siblings[index-1]?.id} next={siblings[index+1]?.id} folded={p.folded.has(chapter.id)}
          readOnly={p.readOnly} onJump={p.onJump} onMove={p.onMove} onFold={p.onFold} setMoving={p.setMoving}/>
      )}
        {withPages && <div className="editor-outline-children">
          <span>子页面</span>
          {p.subpages.map(page => <div className="editor-outline-subpage" data-subpage-id={page.id} key={page.id}>
            <button type="button" className="editor-subpage-link" onClick={() => p.onOpenPage(page.id)}>
              <WorkspaceIcon name="file" size={15}/><span className="editor-outline-link">{page.title}</span>
            </button>
            {clipped.has(page.id) && <TitleInfo title={page.title}/>}
          </div>)}
        </div>}
      </nav>
      {tip && <TitleTip anchor={tip} close={hideTip}/>}
    </aside>
    {source && <MoveDialog key={source.chapter.id} source={source.chapter} siblings={source.siblings}
      close={() => p.setMoving(null)} move={(target, after) => { p.onMove(source.chapter.id, target, after); p.setMoving(null) }}/>}
  </>
}

export default memo(Outline)
