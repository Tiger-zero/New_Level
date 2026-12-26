import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { api, cachedPages, type Page } from './data'
import { offlineHits, searchDelay, titleHit, type Hit } from './searchResults'
export { plain } from './searchResults'
import { Icon } from './icons'
import { highlight } from './Sidebar'
import { reviewPool, searchRange, subtree } from './knowledge'

type Response = { query: string; filter: string; root?: string; hits: Hit[]; offline?: boolean; partial?: boolean; error?: string }
type Props = {
  initialQuery: string
  currentId?: string
  userId: string
  pages: Page[]
  ancestors: (page: Page) => Page[]
  recent: string[]
  onOpen: (id: string, block?: string) => void
  onReference: (id: string, block?: string) => void
}

export function selectedText() {
  const selection = document.getSelection()
  const editor = document.querySelector('.ws-document .tiptap')
  if (!selection || selection.isCollapsed || !editor?.contains(selection.anchorNode) ||
      !editor.contains(selection.focusNode)) return ''
  // The server accepts at most 500 Unicode code points.
  return Array.from(selection.toString().trim().replace(/[\r\n]+/g, ' ')).slice(0, 500).join('')
}

async function searchWorkspace(
  userId: string, pages: Page[], query: string, filter: string, root: string | undefined,
  signal: AbortSignal, progress: (result: Response) => void,
): Promise<Response> {
  try {
    const scope = root ? '&root=' + encodeURIComponent(root) : ''
    const hits = await api<Hit[]>('search?q=' + encodeURIComponent(query) + scope + filter, 'GET', undefined, signal)
    return { query, filter, root, hits }
  } catch (e) {
    if (signal.aborted || !(e instanceof TypeError)) throw e
    if (filter) throw new Error('离线副本缺少完整时间记录，联网后可按日期筛选。')
  }
  const byId = new Map(pages.map(page => [page.id, page]))
  const hits = await offlineHits(cachedPages(userId, byId, signal), byId, query, signal,
    hits => progress({ query, filter, root, hits, offline: true, partial: true }))
  return { query, filter, root, hits, offline: true }
}

function Review({pages,currentId,ancestors,recent,onOpen}:Pick<Props,'pages'|'currentId'|'ancestors'|'recent'|'onOpen'>) {
  const [topic, setTopic] = useState('')
  const folders = useMemo(() => {
    const parents = new Set(pages.map(p => p.parentId))
    return pages.filter(p => parents.has(p.id))
  }, [pages])
  const pool = useMemo(() => reviewPool(pages,topic,currentId,recent), [pages,topic,currentId,recent])
  return <div className="ws-review">
    <label>回顾主题
      <select aria-label="回顾主题" value={topic} onChange={e => setTopic(e.target.value)}>
        <option value="">整个工作区</option>
        {folders.map(page => <option key={page.id} value={page.id}>{[...ancestors(page),page].map(p=>p.title).join(' / ')} 下的笔记</option>)}
      </select>
    </label>
    <button type="button" disabled={!pool.length} onClick={() => onOpen(pool[Math.floor(Math.random()*pool.length)].id)}>随机回顾</button>
    <small>{!pool.length ? '排除当前页和最近访问后，暂无可回顾的笔记。' :
      pool.length===1 ? '只有 1 篇可回顾的笔记。' : `从 ${pool.length} 篇笔记中抽取，跳过最近访问。`}</small>
  </div>
}

export default function Search({ initialQuery, currentId, userId, pages: allPages, recent, onOpen, onReference, ancestors }: Props) {
  const [text, setText] = useState(initialQuery)
  const [titlesOnly, setTitlesOnly] = useState(false)
  const [scoped, setScoped] = useState(false)
  const [created, setCreated] = useState(false)
  const [period, setPeriod] = useState('')
  const [start, setStart] = useState('')
  const [end, setEnd] = useState('')
  const range = searchRange(period, start, end)
  const filter = range ? range + (created ? '&dateField=created' : '') + (titlesOnly ? '&kind=titles' : '') : ''
  const root = scoped ? currentId : undefined
  const pages = useMemo(() => root ? subtree(allPages, root) : allPages, [root, allPages])
  const [response, setResponse] = useState<Response>()
  const [active, setActive] = useState(0)
  const [waiting, setWaiting] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const selected = useRef<HTMLButtonElement>(null)
  const query = text.trim()
  const searching = !!query || !!period
  const fetchHits = range !== undefined && (!!range || !titlesOnly && !!query)
  const result = fetchHits && response?.query === query && response.root === root && response.filter === filter ? response : undefined
  const hits = useMemo(() => {
    if (!searching) return recent.flatMap(id => {
      const page = pages.find(p => p.id === id)
      return page ? [titleHit(page)] : []
    })
    if (period || !titlesOnly) return result?.hits || []
    // Use all live pages, independent of the server's 100-hit full text limit.
    const term = query.toLowerCase()
    return pages.filter(p => p.title.toLowerCase().includes(term)).map(titleHit)
  }, [query, searching, period, titlesOnly, result, pages, recent])
  // Limit DOM work on broad offline queries without truncating the results.
  // Arrow keys still move across the entire ordered list.
  const first = result?.offline ? Math.floor(active / 100) * 100 : 0
  const visible = useMemo(() => result?.offline ? hits.slice(first, first + 100) : hits, [hits, first, result?.offline])
  const byId = useMemo(() => new Map(pages.map(p => [p.id, p])), [pages])
  const paths = useMemo(() => {
    const paths = new Map<string, string>()
    for (const {pageId} of visible) {
      const page = byId.get(pageId)
      if (page && !paths.has(pageId)) paths.set(pageId, ancestors(page).map(p => p.title).join(' / '))
    }
    return paths
  }, [visible, byId, ancestors])

  useEffect(() => {
    // The parent opens the native dialog after this component mounts.
    queueMicrotask(() => {
      input.current?.focus()
      input.current?.select()
    })
  }, [])
  useEffect(() => {
    setWaiting(false)
    if (!fetchHits || result) return
    const timer = setTimeout(() => setWaiting(true), 340)
    return () => clearTimeout(timer)
  }, [fetchHits, query, root, result])
  useEffect(() => {
    if (!fetchHits) return
    const controller = new AbortController()
    const { signal } = controller
    const publish = (next: Response) => { if (!signal.aborted) setResponse(next) }
    const timer = setTimeout(async () => {
      try {
        publish(await searchWorkspace(userId, pages, query, filter, root, signal, publish))
      } catch (e) {
        publish({ query, root, filter, hits: [], error: e instanceof Error ? e.message : String(e) })
      }
    }, searchDelay(query))
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [fetchHits, query, root, filter, userId, pages])
  useLayoutEffect(() => {
    selected.current?.scrollIntoView({ block: 'nearest' })
  }, [active, hits[active]])
  function choose(hit: Hit, newTab = false) {
    if (!newTab) return onOpen(hit.pageId, hit.blockId || undefined)
    const anchor = hit.blockId ? '#b-' + encodeURIComponent(hit.blockId) : ''
    window.open('/p/' + encodeURIComponent(hit.pageId) + anchor, '_blank', 'noopener,noreferrer')
  }
  return <>
    <input
      ref={input}
      aria-label="搜索页名或正文"
      aria-controls="ws-search-results"
      aria-activedescendant={hits[active] && 'ws-hit-' + active}
      type="search"
      placeholder={titlesOnly ? '输入页面标题…' : '输入页名或正文片段…'}
      value={text}
      onChange={e => {
        if (e.target.value.trim() !== query) setResponse(undefined)
        setText(e.target.value)
        setActive(0)
      }}
      onKeyDown={e => {
        if (!hits.length || e.nativeEvent.isComposing || e.keyCode === 229) return
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault()
          const step = e.key === 'ArrowDown' ? 1 : -1
          setActive(i => (i + step + hits.length) % hits.length)
        } else if (e.key === 'Enter' && hits[active]) {
          e.preventDefault()
          if (e.altKey) onReference(hits[active].pageId,hits[active].blockId || undefined)
          else choose(hits[active], e.ctrlKey || e.metaKey)
        }
      }}
    />
    <div className="ws-search-options">
      <label>
        <input type="checkbox" checked={titlesOnly} onChange={e => {
          setTitlesOnly(e.target.checked)
          setActive(0)
          setResponse(undefined)
          input.current?.focus()
        }} />
        仅搜索标题
      </label>
      {currentId && <label>
        <input type="checkbox" checked={scoped} onChange={e => {
          setScoped(e.target.checked)
          setActive(0)
          setResponse(undefined)
          input.current?.focus()
        }} />
        本页及子页
      </label>}
      <span><kbd>↑</kbd> <kbd>↓</kbd> 选择　<kbd>Enter</kbd> 打开　<kbd>Alt + Enter</kbd> 右侧打开　<kbd>{/Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl'} + 点击</kbd> 新标签页</span>
    </div>
    <div className="ws-search-dates">
      <select aria-label="筛选日期类型" value={created?'created':'updated'} onChange={e=>{setCreated(e.target.value==='created');setActive(0);setResponse(undefined)}}>
        <option value="updated">更新时间</option>
        <option value="created">创建时间</option>
      </select>
      <label>范围
        <select aria-label="最近更新" value={period} onChange={e => {setPeriod(e.target.value); setActive(0); setResponse(undefined)}}>
          <option value="">不限时间</option>
          <option value="1">今天</option>
          <option value="7">最近 7 天</option>
          <option value="30">最近 30 天</option>
          <option value="custom">自选日期</option>
        </select>
      </label>
      {period === 'custom' && <>
        <input type="date" aria-label="开始日期" value={start} onChange={e => {setStart(e.target.value); setActive(0); setResponse(undefined)}}/>
        至
        <input type="date" aria-label="结束日期" value={end} onChange={e => {setEnd(e.target.value); setActive(0); setResponse(undefined)}}/>
      </>}
    </div>
    {created && pages.some(p=>p.createdAt===null) && <p className="ws-search-caption">部分旧页创建时间未知，指定创建日期后将略过这些页面。</p>}
    {!searching && <>
      <Review pages={pages} currentId={currentId} recent={recent} ancestors={ancestors} onOpen={onOpen}/>
      <h3 className="ws-search-caption">最近访问</h3>
    </>}
    {searching && hits.length > 0 && <p role="status" className="ws-search-caption">{result?.offline && hits.length > 100 ? `第 ${first + 1}–${first + visible.length} 条，共` : '已显示'} {hits.length} 条结果</p>}
    {result?.offline && <p className="ws-search-caption">离线搜索仅包含本机已访问的页面</p>}
    {range === undefined ? <p role="status" className="ws-search-caption">请选择完整日期，结束日不能早于开始日。</p> :
      result?.error ? <p role="alert" className="ws-notice">{result.error}</p> :
      result?.partial ? <p role="status" className="ws-search-caption">正在搜索…</p> :
      fetchHits && !result ? waiting && <p role="status" className="ws-search-empty">正在搜索…</p> :
      !hits.length && <p role="status" className="ws-search-empty">{searching ? '未找到相关页面' : '暂无最近访问的页面'}</p>}
    <div id="ws-search-results" className="ws-results" role="listbox" aria-busy={fetchHits && (!result || !!result.partial)} aria-label={searching ? '搜索结果' : '最近访问'}>
      {visible.map((hit, offset) => {
        const index = first + offset
        return <Fragment key={index}>
          <button type="button" title={paths.get(hit.pageId) ? paths.get(hit.pageId) + ' / ' + hit.title : hit.title}
            ref={active === index ? selected : undefined}
            id={'ws-hit-' + index} role="option" aria-selected={index === active} tabIndex={-1}
            onClick={e => choose(hit, e.ctrlKey || e.metaKey)}
            onAuxClick={e => {
              if (e.button !== 1) return
              e.preventDefault()
              choose(hit, true)
            }}>
            <Icon name={query ? 'file' : 'clock'} />
            <strong>{highlight(hit.title, query)}</strong>
            {paths.get(hit.pageId) && <span className="ws-hit-path" title={paths.get(hit.pageId)}><bdi>{paths.get(hit.pageId)}</bdi></span>}
            {hit.text !== hit.title && <span>{highlight(hit.text, query)}</span>}
          </button>
          <button type="button" className="ws-hit-side" title="在右侧打开 · Alt + Enter" tabIndex={index===active ? 0 : -1}
            onClick={() => onReference(hit.pageId,hit.blockId || undefined)}>在右侧打开</button>
        </Fragment>
      })}
    </div>
    {result?.offline && hits.length > 100 && <div className="ws-search-options">
      <button disabled={!first} onClick={() => { setActive(first - 100); input.current?.focus() }}>上一页</button>
      <button disabled={first + 100 >= hits.length} onClick={() => { setActive(first + 100); input.current?.focus() }}>下一页</button>
    </div>}
  </>
}
