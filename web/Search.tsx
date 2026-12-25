import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { api, list, type Page, type Snapshot } from './data'
import { Icon } from './icons'
import { highlight } from './Sidebar'

type Hit = { pageId: string; title: string; blockId: string | null; text: string }
type Response = { query: string; root?: string; hits: Hit[]; offline?: boolean; error?: string }
type Props = {
  initialQuery: string
  currentId?: string
  userId: string
  pages: Page[]
  ancestors: (page: Page) => Page[]
  recent: string[]
  onOpen: (id: string, block?: string) => void
}

export function selectedText() {
  const selection = document.getSelection()
  const editor = document.querySelector('.ws-document .tiptap')
  if (!selection || selection.isCollapsed || !editor?.contains(selection.anchorNode) ||
      !editor.contains(selection.focusNode)) return ''
  // The server accepts at most 500 Unicode code points.
  return Array.from(selection.toString().trim().replace(/[\r\n]+/g, ' ')).slice(0, 500).join('')
}

export function plain(doc: any): string {
  return [doc?.text || '', ...(doc?.content || []).map(plain)]
    .filter(Boolean)
    .join(doc?.type === 'paragraph' || doc?.type === 'heading' ? '' : '\n')
}

function titleHit(page: Page): Hit {
  return { pageId: page.id, title: page.title, blockId: null, text: page.title }
}

// Use only live descendants for recent, title-only and offline results.
function subtree(pages: Page[], root: string) {
  const children = new Map<string, string[]>()
  for (const page of pages) {
    if (!page.parentId || page.deletedAt) continue
    const ids = children.get(page.parentId) ?? []
    ids.push(page.id)
    children.set(page.parentId, ids)
  }
  if (!pages.some(page => page.id === root && !page.deletedAt)) return []
  const included = new Set([root])
  for (const id of included) for (const child of children.get(id) ?? []) included.add(child)
  return pages.filter(page => included.has(page.id))
}

async function searchWorkspace(userId: string, pages: Page[], query: string, root?: string): Promise<Response> {
  try {
    const scope = root ? '&root=' + encodeURIComponent(root) : ''
    return { query, root, hits: await api<Hit[]>('search?q=' + encodeURIComponent(query) + scope) }
  } catch (e) {
    if (!(e instanceof TypeError)) throw e
  }
  const cached = await list<Snapshot>(userId + '/page/')
  const byId = new Map(pages.map(page => [page.id, page]))
  const term = query.toLowerCase()
  const hits: Hit[] = []
  for (const snapshot of cached) {
    const page = byId.get(snapshot.id)
    if (!page) continue
    if (page.title.toLowerCase().includes(term)) hits.push(titleHit(page))
    for (const node of snapshot.doc.content) {
      const text = plain(node)
      const index = text.toLowerCase().indexOf(term)
      if (index < 0) continue
      const start = Math.max(0, index - 24)
      hits.push({
        pageId: page.id, title: page.title, blockId: node.attrs?.id,
        text: (start ? '…' : '') + text.slice(start, Math.max(start + 160, index + term.length)),
      })
    }
  }
  return { query, root, hits, offline: true }
}

export default function Search({ initialQuery, currentId, userId, pages: allPages, recent, onOpen, ancestors }: Props) {
  const [text, setText] = useState(initialQuery)
  const [titlesOnly, setTitlesOnly] = useState(false)
  const [scoped, setScoped] = useState(false)
  const root = scoped ? currentId : undefined
  const pages = useMemo(() => root ? subtree(allPages, root) : allPages, [root, allPages])
  const [response, setResponse] = useState<Response>()
  const [active, setActive] = useState(0)
  const [waiting, setWaiting] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const selected = useRef<HTMLButtonElement>(null)
  const query = text.trim()
  const fullText = !titlesOnly && !!query
  const result = fullText && response?.query === query && response.root === root ? response : undefined
  const hits = useMemo(() => {
    if (!query) return recent.flatMap(id => {
      const page = pages.find(p => p.id === id)
      return page ? [titleHit(page)] : []
    })
    if (!titlesOnly) return result?.hits || []
    // Use all live pages, independent of the server's 100-hit full text limit.
    const term = query.toLowerCase()
    return pages.filter(p => p.title.toLowerCase().includes(term)).map(titleHit)
  }, [query, titlesOnly, result, pages, recent])
  const paths = useMemo(() => {
    const byId = new Map(pages.map(p => [p.id, p]))
    const paths = new Map<string, string>()
    for (const {pageId} of hits) {
      const page = byId.get(pageId)
      if (page && !paths.has(pageId)) paths.set(pageId, ancestors(page).map(p => p.title).join(' / '))
    }
    return paths
  }, [hits, pages, ancestors])

  useEffect(() => {
    // The parent opens the native dialog after this component mounts.
    queueMicrotask(() => {
      input.current?.focus()
      input.current?.select()
    })
  }, [])
  useEffect(() => {
    setWaiting(false)
    if (!fullText || result) return
    const timer = setTimeout(() => setWaiting(true), 340)
    return () => clearTimeout(timer)
  }, [fullText, query, root, result])
  useEffect(() => {
    if (!fullText) return
    let valid = true
    const timer = setTimeout(async () => {
      try {
        const next = await searchWorkspace(userId, pages, query, root)
        if (valid) setResponse(next)
      } catch (e) {
        if (valid) setResponse({ query, root, hits: [], error: e instanceof Error ? e.message : String(e) })
      }
    }, 160)
    return () => {
      valid = false
      clearTimeout(timer)
    }
  }, [fullText, query, root, userId, pages])
  useLayoutEffect(() => {
    selected.current?.scrollIntoView({ block: 'nearest' })
  }, [active, hits])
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
          choose(hits[active], e.ctrlKey || e.metaKey)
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
      <span><kbd>↑</kbd> <kbd>↓</kbd> 选择　<kbd>Enter</kbd> 打开　<kbd>{/Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl'} + 点击</kbd> 新标签页</span>
    </div>
    {!query && <h3 className="ws-search-caption">最近访问</h3>}
    {query && hits.length > 0 && <p role="status" className="ws-search-caption">已显示 {hits.length} 条结果</p>}
    {result?.offline && <p className="ws-search-caption">离线搜索仅包含本机已访问的页面</p>}
    {result?.error ? <p role="alert" className="ws-notice">{result.error}</p> :
      fullText && !result ? waiting && <p role="status" className="ws-search-empty">正在搜索…</p> :
      !hits.length && <p role="status" className="ws-search-empty">{query ? '未找到相关页面' : '暂无最近访问的页面'}</p>}
    <div id="ws-search-results" className="ws-results" role="listbox" aria-busy={fullText && !result} aria-label={query ? '搜索结果' : '最近访问'}>
      {hits.map((hit, index) => (
        <button key={index} type="button" title={paths.get(hit.pageId) ? paths.get(hit.pageId) + ' / ' + hit.title : hit.title}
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
      ))}
    </div>
  </>
}
