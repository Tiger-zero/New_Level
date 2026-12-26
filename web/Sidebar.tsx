import { TaskEntry } from './TaskEntry'
import { memo, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type Ref, type RefObject } from 'react'
import { api, type Page, type User } from './data'
import { Brand, Tool } from './Controls'
import { Icon, PageIcon } from './icons'
import type { Modal } from './Dialog'
import './page-navigation.css'

export function highlight(text: string, search: string) {
  const query = search.trim()
  const start = text.toLowerCase().indexOf(query.toLowerCase())
  if (start < 0 || !query) return text
  const end = start + query.length
  return <>{text.slice(0, start)}<mark>{text.slice(start, end)}</mark>{text.slice(end)}</>
}

export type SidebarHandle = { revealCurrent: () => void }

function PageMenu({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const menu = ref.current!
    const row = menu.parentElement!
    const list = row.closest('.ws-sidebar-scroll')!
    const position = () => {
      const bounds = list.getBoundingClientRect()
      const anchor = row.getBoundingClientRect()
      const below = bounds.bottom - anchor.bottom - 8
      const above = anchor.top - bounds.top - 8
      const flip = below < menu.scrollHeight + 2 && above > below
      menu.classList.toggle('above', flip)
      menu.style.maxHeight = Math.max(40, flip ? above : below) + 'px'
    }
    position()
    const observer = new ResizeObserver(position)
    observer.observe(list)
    return () => observer.disconnect()
  }, [])
  return <div ref={ref} className="ws-menu">{children}</div>
}

type Props = {
  ref: Ref<SidebarHandle>
  user: User
  livePages: Page[]
  current?: Page
  recent: string[]
  mobile: boolean
  hidden: boolean
  menu: string
  busy: boolean
  setMenu: (menu: string) => void
  closeMobile: () => void
  today: () => void
  side:(id:string)=>void
  open: (id: string) => void
  manage: (type: Modal['type'], page?: Page, parentId?: string) => void
  ancestors: (page: Page) => Page[]
  actionable: (fn: () => Promise<void>) => Promise<void>
  pagesList: () => Promise<Page[]>
}

type Drop = { id: string; zone: 'before' | 'inside' | 'after' }
type RowProps = Pick<Props, 'open' | 'side' | 'manage' | 'setMenu' | 'ancestors' | 'actionable' | 'busy'> & {
  p: Page
  siblings: Page[]
  order: number
  depth: number
  query: string
  expandable: boolean
  parent: boolean
  isCollapsed: boolean
  selected: boolean
  selectedLink: Ref<HTMLButtonElement>
  active: boolean
  menuOpen: boolean
  dragged: RefObject<Page | undefined>
  drop?: Drop['zone']
  setDrop: (target?: Drop) => void
  fold: (id: string, collapsed: boolean) => void
  moveTree: (source: Page, target: Page, zone: Drop['zone']) => Promise<void>
}

const PageRow = memo(function PageRow({
  p, siblings, order, depth, query, expandable, parent, isCollapsed, selected, selectedLink, active, menuOpen,
  busy, setMenu, manage, dragged, drop, setDrop, open, side, fold, moveTree, actionable, ancestors,
}: RowProps) {
  return (
    <div
      data-ws-menu
      draggable
      onDragStart={(e) => {
        dragged.current = p
        e.dataTransfer.setData('application/x-page-id', p.id)
        e.dataTransfer.effectAllowed = 'move'
      }}
      onDragEnd={() => {
        dragged.current = undefined
        setDrop(undefined)
      }}
      onDragOver={(e) => {
        if (
          !dragged.current ||
          dragged.current.id === p.id ||
          ancestors(p).some((a) => a.id === dragged.current?.id)
        )
          return
        e.preventDefault()
        const rect = e.currentTarget.getBoundingClientRect(),
          ratio = (e.clientY - rect.top) / rect.height
        const zone = ratio < 0.3 ? 'before' : ratio > 0.7 ? 'after' : 'inside'
        if (drop !== zone) setDrop({ id: p.id, zone })
      }}
      onDrop={(e) => {
        e.preventDefault()
        const source = dragged.current
        if (source && drop) void actionable(() => moveTree(source, p, drop))
        dragged.current = undefined
        setDrop(undefined)
      }}
      className={
        'ws-row ' +
        (selected ? 'chosen ' : '') +
        (drop ? 'drop-' + drop : '')
      }
      style={{ paddingLeft: `calc(${Math.min(depth, 6)} * var(--ws-indent))` }}
    >
      <button
        className="ws-expander"
        aria-label={expandable ? (isCollapsed ? '展开 ' : '折叠 ') + p.title : undefined}
        aria-hidden={!expandable}
        aria-expanded={expandable ? !isCollapsed : undefined}
        disabled={!expandable}
        onClick={() => fold(p.id, !isCollapsed)}
      >
        {expandable && <Icon name={isCollapsed ? 'chev' : 'down'} size={16} />}
      </button>
      <button
        ref={selected ? selectedLink : undefined}
        className="ws-page-link"
        title={p.title}
        aria-label={p.title}
        aria-current={active ? 'page' : undefined}
        onClick={e=>{if(e.altKey)side(p.id);else if(e.metaKey||e.ctrlKey)window.open('/p/'+p.id,'_blank','noopener');else void open(p.id)}}
        onAuxClick={e=>{if(e.button===1){e.preventDefault();window.open('/p/'+p.id,'_blank','noopener')}}}
      >
        <PageIcon id={p.id} title={p.title} parent={parent} />
        <span>{query ? highlight(p.title, query) : p.title}</span>
      </button>
      <span className={'ws-actions ' + (menuOpen ? 'shown' : '')}>
        <Tool
          name="plus"
          label={'在「' + p.title + '」下新建子页'}
          click={() => manage('new', undefined, p.id)}
        />
        <Tool
          name="more"
          label={'管理「' + p.title + '」'}
          click={() => setMenu(menuOpen ? '' : p.id)}
        />
      </span>
      {menuOpen && (
        <PageMenu>
          <button onClick={()=>side(p.id)}><Icon name="file"/>在右侧打开</button>
          <button onClick={() => manage('rename', p)}><Icon name="newPage" />重命名</button>
          <button onClick={() => manage('move', p)}><Icon name="move" />移动到…</button>
          <button
            disabled={busy || order === 0}
            onClick={() => {
              setMenu('')
              void actionable(() => moveTree(p, siblings[order - 1], 'before'))
            }}
          >
            <Icon name="up" />上移
          </button>
          <button
            disabled={busy || order === siblings.length - 1}
            onClick={() => {
              setMenu('')
              void actionable(() => moveTree(p, siblings[order + 1], 'after'))
            }}
          >
            <Icon name="down" />下移
          </button>
          <button className="ws-danger" onClick={() => manage('delete', p)}><Icon name="trash" />移到回收站</button>
        </PageMenu>
      )}
    </div>
  )
})

export default function Sidebar({
  ref, user, livePages, current, recent, mobile, hidden, menu, busy, setMenu,
  closeMobile, today, side, open, manage, ancestors, actionable, pagesList,
}: Props) {
  const [treeOpen, setTreeOpen] = useState(true)
  const collapsedKey = 'thinkflow/' + user.id + '/collapsed'
  const [savedCollapsed, setSavedCollapsed] = useState(() => {
    try { return new Set<string>(JSON.parse(localStorage.getItem(collapsedKey) || '[]')) }
    catch { return new Set<string>() }
  })
  const lastSaved = useRef(savedCollapsed)
  useEffect(() => {
    if (savedCollapsed === lastSaved.current) return
    lastSaved.current = savedCollapsed
    try { localStorage.setItem(collapsedKey, JSON.stringify([...savedCollapsed])) }
    catch { /* Keep navigation usable if the browser's storage is full. */ }
  }, [savedCollapsed, collapsedKey])
  const [filter, setFilter] = useState({ text: '', open: true, collapsed: new Set<string>() })
  const query = filter.text.trim().toLowerCase()
  const showPages = query ? filter.open : treeOpen
  const collapsed = query ? filter.collapsed : savedCollapsed
  const filterInput = useRef<HTMLInputElement>(null)
  const selectedLink = useRef<HTMLButtonElement>(null)
  const dragged = useRef<Page | undefined>(undefined)
  const [drop, setDrop] = useState<Drop>()

  // Preserve the API's (position, id) order for both display and moves, even
  // if an older database has multiple pages in the same slot.
  const childrenByParent = useMemo(() => {
    const groups = new Map<string | null, Page[]>()
    for (const page of livePages) {
      const group = groups.get(page.parentId)
      if (group) group.push(page)
      else groups.set(page.parentId, [page])
    }
    return groups
  }, [livePages])
  // Keep the path to each match. Filtered branches have their own temporary
  // expansion state, so searching does not change the saved page tree.
  const { groups, matches } = useMemo(() => {
    if (!query) return { groups: childrenByParent, matches: [] }
    const matches = livePages.filter(p => p.title.toLowerCase().includes(query))
    const visible = new Set<string>()
    for (const page of matches) {
      visible.add(page.id)
      for (const parent of ancestors(page)) visible.add(parent.id)
    }
    const groups = new Map<string | null, Page[]>()
    for (const [id, siblings] of childrenByParent) {
      const items = siblings.filter(p => visible.has(p.id))
      if (items.length) groups.set(id, items)
    }
    return { groups, matches }
  }, [query, childrenByParent, livePages, ancestors])
  const branches = useMemo(() => [...groups.keys()].filter(id => id !== null), [groups])
  const selectedPage = current && (ancestors(current).find(p => collapsed.has(p.id)) ?? current)
  useLayoutEffect(() => {
    selectedLink.current?.scrollIntoView({ block: 'nearest' })
  }, [selectedPage?.id, mobile, hidden, showPages, !!query])
  const recentPages = useMemo(() => recent.map(id => livePages.find(p => p.id === id))
    .filter((p): p is Page => !!p), [recent, livePages])
  const allFolded = useMemo(() => branches.length > 0 && branches.every(id => collapsed.has(id)), [branches, collapsed])

  function updateFilter(text: string) {
    setFilter({ text, open: true, collapsed: new Set() })
    setMenu('')
  }
  function setShowPages(open: boolean) {
    if (query) setFilter(prev => ({ ...prev, open }))
    else setTreeOpen(open)
  }
  const saveCollapsed = useCallback((update: (ids: Set<string>) => Set<string>) => {
    if (query) setFilter(prev => ({ ...prev, collapsed: update(prev.collapsed) }))
    else setSavedCollapsed(update)
  }, [query])
  const fold = useCallback((id: string, closed: boolean) => {
    saveCollapsed(ids => {
      if (ids.has(id) === closed) return ids
      const next = new Set(ids)
      if (closed) next.add(id)
      else next.delete(id)
      return next
    })
  }, [saveCollapsed])
  useImperativeHandle(ref, () => ({
    revealCurrent() {
      if (!current) return
      updateFilter('')
      setTreeOpen(true)
      const path = new Set(ancestors(current).map(p => p.id))
      setSavedCollapsed(ids => new Set([...ids].filter(id => !path.has(id))))
      requestAnimationFrame(() => {
        selectedLink.current?.scrollIntoView({ block: 'nearest' })
        selectedLink.current?.focus({ preventScroll: true })
      })
    },
  }))
  const moveTree = useCallback(async (source: Page, target: Page, zone: Drop['zone']) => {
    if (source.id === target.id || ancestors(target).some((p) => p.id === source.id)) return
    const parentId = zone === 'inside' ? target.id : target.parentId
    const siblings = (childrenByParent.get(parentId) || []).filter(p => p.id !== source.id)
    const position =
      zone === 'inside'
        ? siblings.length
        : siblings.findIndex((p) => p.id === target.id) + Number(zone === 'after')
    await api('pages/' + source.id, 'PATCH', { parentId, position })
    if (zone === 'inside') fold(target.id, false)
    await pagesList()
  }, [ancestors, childrenByParent, fold, pagesList])
  function tree(parent: string | null, depth = 0): ReactNode {
    const siblings = groups.get(parent) || []
    return siblings.map((p, order) => {
      const children = groups.has(p.id)
      const isCollapsed = collapsed.has(p.id)
      return (
        <div key={p.id} role="none">
          <PageRow p={p} siblings={siblings} order={order} depth={depth} query={query}
            expandable={children} parent={childrenByParent.has(p.id)} isCollapsed={isCollapsed}
            selected={selectedPage?.id === p.id} selectedLink={selectedLink} active={current?.id === p.id}
            menuOpen={menu === p.id} busy={menu === p.id && busy} setMenu={setMenu} manage={manage}
            dragged={dragged} drop={drop?.id === p.id ? drop.zone : undefined} setDrop={setDrop}
            open={open} side={side} fold={fold} moveTree={moveTree} actionable={actionable} ancestors={ancestors}/>
          {children && !isCollapsed && tree(p.id, depth + 1)}
        </div>
      )
    })
  }

  return (
    <aside className="ws-sidebar" aria-label="页面树" onKeyDown={e => {
      if (e.key !== 'Escape' || menu) return
      if (e.nativeEvent.isComposing) {
        e.stopPropagation()
      } else if (filter.text) {
        e.preventDefault()
        e.stopPropagation()
        updateFilter('')
        filterInput.current?.focus()
      }
    }}>
      <div className="ws-brandbar" data-ws-menu>
        <button className="ws-account" aria-label="工作区菜单" aria-expanded={menu === 'workspace'}
          onClick={() => setMenu(menu === 'workspace' ? '' : 'workspace')}>
          <Brand />
          <Icon name="down" />
        </button>
        {mobile && <Tool name="close" label="收起页面树" click={() => {
          closeMobile()
          setMenu('')
        }} />}
        {menu === 'workspace' && (
          <div className="ws-menu">
            <strong title={user.username}>{user.username}</strong>
            <button onClick={() => manage('settings')}><Icon name="settings" />工作区设置</button>
            <button onClick={() => manage('exchange')}><Icon name="exchange" />导入与导出</button>
            <button onClick={() => manage('logout')}><Icon name="logout" />退出登录</button>
          </div>
        )}
      </div>
      <div className="ws-sidebar-top" role="group" aria-label="工作区快捷操作" data-ws-menu>
        <Tool name="search" label="搜索工作区" click={() => manage('search')}
          hint={/Mac|iPhone|iPad/.test(navigator.platform) ? '搜索工作区  ⌘ K' : '搜索工作区  Ctrl K'} />
        <Tool name="branches" label={showPages && !allFolded ? '折叠全部子页' : '展开全部子页'}
          disabled={!branches.length} click={() => {
            saveCollapsed(() => new Set(showPages && !allFolded ? branches : []))
            setShowPages(true)
            setMenu('')
          }} />
        <Tool name="clock" label="最近文档" expanded={menu === 'recent'} disabled={!recentPages.length}
          click={() => setMenu(menu === 'recent' ? '' : 'recent')} />
        <Tool name="today" label="今日速记" hint="今日速记 · 打开今天的每日计划" disabled={busy} click={today} />
        <TaskEntry open={() => manage('tasks')} />
        <Tool name="import" label="导入文件" click={() => manage('exchange')} />
        <Tool name="newPage" label="新建页面" click={() => manage('new')} />
        {menu === 'recent' && (
          <div className="ws-recents ws-menu">
            <h2>最近文档</h2>
            {recentPages.map((p) => (
              <button key={p.id} title={p.title} onClick={e=>{if(e.altKey)side(p.id);else if(e.metaKey||e.ctrlKey)window.open('/p/'+p.id,'_blank','noopener');else void open(p.id)}}
              onAuxClick={e=>{if(e.button===1){e.preventDefault();window.open('/p/'+p.id,'_blank','noopener')}}}>
                <PageIcon id={p.id} title={p.title} parent={childrenByParent.has(p.id)} />
                <span>{p.title}</span>
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="ws-page-filter">
        <Icon name="search" size={16} />
        <input ref={filterInput} type="search" aria-label="筛选页面标题" placeholder="快速筛选页面"
          autoComplete="off" value={filter.text} onChange={e => updateFilter(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing && matches.length === 1) {
              e.preventDefault()
              open(matches[0].id)
            }
          }} />
        {filter.text && <Tool name="close" label="清空筛选" click={() => {
          updateFilter('')
          filterInput.current?.focus()
        }} />}
      </div>
      <div className="ws-sidebar-scroll">
        <h2 className="ws-tree-title">
          <button aria-expanded={showPages} onClick={() => setShowPages(!showPages)}>
            我的页面<Icon name={showPages ? 'down' : 'chev'} size={15} />
          </button>
          {query && matches.length > 0 && <span role="status">{matches.length} 个匹配</span>}
        </h2>
        {query && matches.length === 0 && <p role="status" className="ws-filter-empty">没有匹配的页面</p>}
        {showPages && <nav aria-label="工作区页面">{tree(null)}</nav>}
      </div>
      <div className="ws-sidebar-foot">
        <button onClick={() => manage('help')} title="快捷输入帮助">
          <Icon name="help" size={19} />
          帮助
        </button>
        <button onClick={() => manage('trash')}>
          <Icon name="trash" size={20} />
          回收站
        </button>
        <button onClick={() => manage('settings')}>
          <Icon name="settings" size={20} />
          设置
        </button>
      </div>
    </aside>
  )
}
