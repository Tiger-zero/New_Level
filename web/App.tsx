import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react'
import Editor from './Editor'
import Exchange from './Exchange'
import VersionPreview from './VersionPreview'
import {
  api,
  copyDoc,
  HttpError,
  list,
  read,
  store,
  uuid,
  Writer,
  type Doc,
  type Draft,
  type Page,
  type Snapshot,
  type User,
} from './data'
import { Icon } from './icons'

function Tool({ name, label, click }: { name: string; label: string; click: () => void }) {
  return (
    <button
      type="button"
      className="ws-icon"
      aria-label={label}
      title={label}
      onMouseDown={(e) => {
        if ((name === 'tree' || name === 'focus') && document.activeElement?.closest('.tiptap'))
          e.preventDefault()
      }}
      onClick={click}
    >
      <Icon name={name} />
    </button>
  )
}
function Brand() {
  return (
    <span className="ws-brand">
      <span className="ws-mark">
        <Icon name="book" size={19} />
      </span>
      简册
    </span>
  )
}
function Dialog({ title, close, children }: { title: string; close: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const node = ref.current!
    node.showModal()
    return () => node.close()
  }, [])
  return (
    <dialog
      ref={ref}
      className="ws-dialog"
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault()
        close()
      }}
      onClick={(e) => {
        if (e.target === ref.current) close()
      }}
    >
      <section>
        <header>
          <h2>{title}</h2>
          <Tool name="close" label="关闭" click={close} />
        </header>
        {children}
      </section>
    </dialog>
  )
}
function Login({ connected }: { connected: () => Promise<void> }) {
  const [error, setError] = useState(''),
    [busy, setBusy] = useState(false)
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const data = new FormData(e.currentTarget)
    setBusy(true)
    setError('')
    try {
      await api('login', 'POST', { username: data.get('username'), password: data.get('password') })
      await connected()
    } catch (e) {
      setError(e instanceof HttpError && e.status === 401 ? '账号或密码有误，请重新输入' : String(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <main className="ws-login">
      <div className="ws-login-card">
        <Brand />
        <h1>登录文档工作区</h1>
        <form onSubmit={submit}>
          <label>
            账号
            <input name="username" autoComplete="username" required autoFocus />
          </label>
          <label>
            密码
            <input name="password" autoComplete="current-password" type="password" required />
          </label>
          {error && <p role="alert">{error}</p>}
          <button className="ws-primary" disabled={busy}>
            {busy ? '正在登录…' : '登录'}
          </button>
        </form>
      </div>
    </main>
  )
}
export default function App() {
  const [user, setUser] = useState<User | null | undefined>(),
    [failure, setFailure] = useState('')
  const bootstrap = useCallback(async () => {
    setFailure('')
    try {
      const u = await api<User>('me')
      setUser(u)
      await store([['identity', u]]).catch(() => {})
    } catch (e) {
      if (e instanceof HttpError && e.status === 401) {
        setUser(null)
        await store([['identity', undefined]]).catch(() => {})
        return
      }
      const cached = e instanceof TypeError && (await read<User>('identity').catch(() => undefined))
      if (cached) setUser(cached)
      else setFailure('无法连接工作区，请检查网络后重试。')
    }
  }, [])
  useEffect(() => {
    void bootstrap()
  }, [bootstrap])
  if (failure)
    return (
      <main className="ws-login">
        <p role="alert">{failure}</p>
        <button onClick={bootstrap}>重试</button>
      </main>
    )
  if (user === undefined)
    return (
      <main className="ws-login">
        <Brand />
        <p>正在打开工作区…</p>
      </main>
    )
  if (!user) return <Login connected={bootstrap} />
  return <Workspace key={user.id} user={user} signout={() => setUser(null)} />
}
type Modal = {
  type:
    | 'new'
    | 'rename'
    | 'move'
    | 'delete'
    | 'trash'
    | 'search'
    | 'history'
    | 'compare'
    | 'recover'
    | 'settings'
    | 'logout'
    | 'exchange'
  page?: Page
  parentId?: string
}
type Hit = { pageId: string; title: string; blockId: string | null; text: string }
const pageUrl = (id: string, block?: string) => '/p/' + id + (block ? '#b-' + block : '')
function plain(doc: any): string {
  return [doc?.text || '', ...(doc?.content || []).map(plain)]
    .filter(Boolean)
    .join(doc?.type === 'paragraph' || doc?.type === 'heading' ? '' : '\n')
}
function readIds(key: string) {
  try {
    return JSON.parse(localStorage.getItem(key) || '[]') as string[]
  } catch {
    return []
  }
}
function Workspace({ user, signout }: { user: User; signout: () => void }) {
  const [pages, setPages] = useState<Page[]>([]),
    [active, setActive] = useState<Writer>(),
    [, setRevision] = useState(0)
  const [loading, setLoading] = useState(true),
    [error, setError] = useState(''),
    [modal, setModal] = useState<Modal>(),
    [menu, setMenu] = useState('')
  const [search, setSearch] = useState(''),
    [hits, setHits] = useState<Hit[]>([]),
    [queryBusy, setQueryBusy] = useState(false)
  const [versions, setVersions] = useState<{ version: number; createdAt: string }[]>([]),
    [preview, setPreview] = useState<{ version: number; doc: Doc }>()
  const [drafts, setDrafts] = useState<Draft[]>([]),
    [busy, setBusy] = useState(false),
    [online, setOnline] = useState(navigator.onLine)
  const [mobile, setMobileNav] = useState(false),
    [leftClosed, setLeftClosed] = useState(false),
    [desktopOutline, setDesktopOutline] = useState(true),
    [focus, setFocus] = useState(false),
    [wide, setWide] = useState(localStorage.getItem('manual-wide') === 'true')
  const [collapsed, setCollapsed] = useState<string[]>(() => readIds(user.id + '/collapsed')),
    [recent, setRecent] = useState<string[]>(() => readIds(user.id + '/recent'))
  const [jump, setJump] = useState<{ id: string; seq: number }>()
  const [mobileRead, setMobileRead] = useState(() => matchMedia('(max-width: 760px)').matches)
  const writers = useRef(new Map<string, Writer>()),
    activeRef = useRef<Writer | undefined>(undefined),
    request = useRef(0),
    historyKey = useRef('')
  const dragged = useRef<string | undefined>(undefined)
  const [drop, setDrop] = useState<{ id: string; zone: 'before' | 'inside' | 'after' }>()
  const searchRef = useRef<HTMLInputElement>(null)
  const scrollAnchor = useRef<{ element: Element; top: number } | null>(null)
  function rememberReadingPosition() {
    const frame = document.querySelector('.ws-document')
    const article = frame?.querySelector('.tiptap')
    if (!frame || !article || frame.scrollTop < 32) return
    const paper = article.getBoundingClientRect(),
      viewport = frame.getBoundingClientRect()
    const point = document.elementFromPoint(paper.left + paper.width / 2, viewport.top + viewport.height / 3)
    const block = point?.closest('.tiptap [data-id]')
    if (block) scrollAnchor.current = { element: block, top: block.getBoundingClientRect().top }
  }
  useLayoutEffect(() => {
    const anchor = scrollAnchor.current
    scrollAnchor.current = null
    const frame = anchor?.element.closest('.ws-document')
    if (anchor && frame) frame.scrollTop += anchor.element.getBoundingClientRect().top - anchor.top
  }, [leftClosed, desktopOutline, focus, wide])

  const actionable = async (fn: () => Promise<void>) => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await fn()
    } catch (e) {
      setError(e instanceof TypeError ? '无法连接服务器，请检查网络后重试。' : e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }
  const close = () => {
    setMenu('')
    setModal(undefined)
    setPreview(undefined)
  }
  async function pagesList() {
    const key = user.id + '/pages'
    try {
      const all = await api<Page[]>('pages')
      setPages(all)
      await store([[key, all]]).catch(() => {})
      return all
    } catch (e) {
      if (!(e instanceof TypeError)) throw e
      const all = (await read<Page[]>(key)) || []
      setPages(all)
      return all
    }
  }
  function repaint() {
    setRevision((v) => v + 1)
  }
  async function open(id: string, block?: string, mode: 'push' | 'replace' | 'pop' = 'push', selectedDraft?: string) {
    const counter = ++request.current
    setLoading(true)
    setMenu('')
    setMobileNav(false)
    setError('')
    let fromCache = false
    try {
      let w = writers.current.get(id)
      // Clean documents are reloaded when revisited so another tab's saves are visible.
      if (!w || selectedDraft || (!w.dirty && activeRef.current !== w)) {
        const key = user.id + '/page/' + id
        let page: Snapshot | undefined
        try {
          page = await api<Snapshot>('pages/' + id)
          await store([[key, page]]).catch(() => {})
        } catch (e) {
          if (!(e instanceof TypeError)) throw e
          page = await read<Snapshot>(key)
          fromCache = true
        }
        if (!page) throw new Error('本机还没有这个页面的离线副本')
        if (counter !== request.current) return
        const next = await Writer.open(user, page, selectedDraft)
        if (counter !== request.current) {
          next.stop()
          return
        }
        if (selectedDraft) {
          if (w?.dirty || w?.saving) {
            next.stop()
            throw new Error('请先处理当前页的草稿，再选择要接续的版本。')
          }
          close()
        }
        w?.stop()
        w = next
        w.rememberSession()
        writers.current.set(id, w)
      }
      if (counter !== request.current) return
      if (activeRef.current !== w) {
        w.initial = w.doc
        w.initialOutline = w.doc === w.page.doc ? w.page.outline : undefined
      }
      if (activeRef.current) activeRef.current.onUpdate = () => {}
      w.onUpdate = repaint
      activeRef.current = w
      setActive(w)
      if (mode !== 'pop') {
        const url = pageUrl(id, block)
        if (location.pathname + location.hash !== url)
          history[mode === 'push' ? 'pushState' : 'replaceState']({}, '', url)
      }
      setJump(block ? { id: block, seq: performance.now() } : undefined)
      setRecent((prev) => {
        const next = [id, ...prev.filter((x) => x !== id)].slice(0, 6)
        localStorage.setItem(user.id + '/recent', JSON.stringify(next))
        return next
      })
      const others = await w.others()
      if (counter === request.current) {
        setDrafts(others)
        if (fromCache && !w.dirty && (others.length > 1 || others.some(d => !d.lockProtected))) {
          manage('recover')
        }
      }
      w.schedule()
    } catch (e) {
      if (counter === request.current) setError(e instanceof Error ? e.message : String(e))
    } finally {
      if (counter === request.current) setLoading(false)
    }
  }
  useEffect(() => {
    let live = true
    void pagesList()
      .then(async (all) => {
        if (!live) return
        const deep = location.pathname.match(/^\/p\/([^/]+)\/?$/)?.[1]
        const id =
          deep ||
          recent.find((id) => all.some((p) => p.id === id && !p.deletedAt)) ||
          all.find((p) => !p.deletedAt)?.id
        if (id)
          await open(id, location.hash.startsWith('#b-') ? location.hash.slice(3) : undefined, 'replace')
        else setLoading(false)
      })
      .catch((e) => {
        setError(String(e))
        setLoading(false)
      })
    const move = () => {
      const id = location.pathname.split('/')[2]
      if (id) void open(id, location.hash.slice(3) || undefined, 'pop')
    }
    const connection = () => {
      setOnline(navigator.onLine)
      if (navigator.onLine) writers.current.forEach((w) => w.schedule(0))
    }
    const key = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setModal({ type: 'search' })
      }
      if (e.key === 'F8') {
        e.preventDefault()
        rememberReadingPosition()
        setFocus((v) => !v)
      }
      if (e.key === 'Escape') {
        setMenu('')
        setMobileNav(false)
      }
    }
    const media = matchMedia('(max-width: 760px)'),
      resize = () => setMobileRead(media.matches)
    addEventListener('popstate', move)
    addEventListener('online', connection)
    addEventListener('offline', connection)
    addEventListener('keydown', key)
    media.addEventListener('change', resize)
    return () => {
      live = false
      request.current++
      writers.current.forEach((w) => w.stop())
      removeEventListener('popstate', move)
      removeEventListener('online', connection)
      removeEventListener('offline', connection)
      removeEventListener('keydown', key)
      media.removeEventListener('change', resize)
    }
  }, [])
  useEffect(() => {
    if (modal?.type !== 'search') return
    searchRef.current?.focus()
    const q = search.trim()
    if (!q) {
      setHits([])
      setQueryBusy(false)
      return
    }
    let valid = true
    setQueryBusy(true)
    const timer = setTimeout(async () => {
      try {
        let results: Hit[]
        try {
          results = await api<Hit[]>('search?q=' + encodeURIComponent(q))
        } catch (e) {
          if (!(e instanceof TypeError)) throw e
          const cached = await list<Snapshot>(user.id + '/page/')
          results = []
          for (const page of cached.filter((p) =>
            pages.some((item) => item.id === p.id && !item.deletedAt),
          )) {
            if (page.title.includes(q))
              results.push({ pageId: page.id, title: page.title, blockId: null, text: page.title })
            for (const node of page.doc.content || [])
              if (plain(node).includes(q))
                results.push({
                  pageId: page.id,
                  title: page.title,
                  blockId: node.attrs?.id,
                  text: plain(node).slice(0, 160),
                })
          }
        }
        if (valid) setHits(results)
      } catch (e) {
        if (valid) setError(String(e))
      } finally {
        if (valid) setQueryBusy(false)
      }
    }, 160)
    return () => {
      valid = false
      clearTimeout(timer)
    }
  }, [search, modal?.type])
  useEffect(() => {
    if (modal?.type !== 'history' || !active) return
    let live = true
    setVersions([])
    setPreview(undefined)
    void api('pages/' + active.page.id + '/history')
      .then((rows) => {
        if (live) setVersions(rows)
      })
      .catch((e) => setError(String(e)))
    return () => {
      live = false
    }
  }, [modal?.type, active])
  useEffect(() => {
    if (!menu) return
    const handler = (e: PointerEvent) => {
      if (!(e.target as Element).closest('[data-ws-menu]')) setMenu('')
    }
    addEventListener('pointerdown', handler)
    return () => removeEventListener('pointerdown', handler)
  }, [menu])
  const manage = (type: Modal['type'], page?: Page, parentId?: string) => {
    setMenu('')
    setModal({ type, page, parentId })
    setError('')
  }
  async function create(title: string, doc?: Doc, parentId?: string) {
    const page = await api('pages', 'POST', { title, parentId: parentId || null, ...(doc ? { doc } : {}) })
    await pagesList()
    close()
    await open(page.id)
  }
  async function formSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const form = new FormData(e.currentTarget)
    const title = String(form.get('title') || '').trim(),
      p = modal?.page
    await actionable(async () => {
      if (modal?.type === 'new') {
        if (!title) throw new Error('请输入页面名称')
        await create(title, undefined, modal.parentId)
        return
      }
      if (!p) return
      if (modal?.type === 'delete') await api('pages/' + p.id, 'DELETE')
      if (modal?.type === 'rename' || modal?.type === 'move') {
        if (modal.type === 'rename' && !title) throw new Error('请输入页面名称')
        await api(
          'pages/' + p.id,
          'PATCH',
          modal.type === 'rename' ? { title } : { parentId: form.get('parentId') || null },
        )
      }
      const all = await pagesList()
      close()
      const a = activeRef.current
      if (a) {
        const latest = all.find((p) => p.id === a.page.id)
        if (!latest || latest.deletedAt) {
          a.stop()
          writers.current.delete(a.page.id)
          activeRef.current = undefined
          setActive(undefined)
          const next = all.find((p) => !p.deletedAt)
          if (next) await open(next.id)
          else history.replaceState({}, '', '/')
        } else {
          a.page = { ...a.page, ...latest, version: a.version }
          repaint()
        }
      }
    })
  }
  async function upload(file: File) {
    const data = new FormData()
    data.append('file', file)
    return api('assets', 'POST', data)
  }
  const livePages = pages.filter((p) => !p.deletedAt)
  const current = livePages.find((p) => p.id === active?.page.id) || active?.page
  const ancestors = (p: Page) => {
    const ids = new Set([p.id]),
      chain: Page[] = []
    let id = p.parentId
    while (id && !ids.has(id)) {
      const parent = pages.find((x) => x.id === id)
      if (!parent) break
      ids.add(id)
      chain.unshift(parent)
      id = parent.parentId
    }
    return chain
  }
  async function moveTree(source: Page, target: Page, zone: 'before' | 'after' | 'inside') {
    if (source.id === target.id || ancestors(target).some((p) => p.id === source.id)) return
    const parentId = zone === 'inside' ? target.id : target.parentId
    const siblings = livePages
      .filter((p) => p.parentId === parentId && p.id !== source.id)
      .sort((a, b) => a.position - b.position)
    const position =
      zone === 'inside'
        ? siblings.length
        : siblings.findIndex((p) => p.id === target.id) + Number(zone === 'after')
    await api('pages/' + source.id, 'PATCH', { parentId, position })
    if (zone === 'inside') setCollapsed((prev) => prev.filter((id) => id !== target.id))
    await pagesList()
  }
  function tree(parent: string | null, depth = 0): ReactNode {
    return livePages
      .filter((p) => p.parentId === parent)
      .sort((a, b) => a.position - b.position || a.title.localeCompare(b.title))
      .map((p) => {
        const children = livePages.some((c) => c.parentId === p.id)
        const siblings = livePages
          .filter((c) => c.parentId === parent)
          .sort((a, b) => a.position - b.position)
        const order = siblings.findIndex((c) => c.id === p.id)
        return (
          <div key={p.id} role="none">
            <div
              data-ws-menu
              draggable
              onDragStart={(e) => {
                dragged.current = p.id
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
                  dragged.current === p.id ||
                  ancestors(p).some((a) => a.id === dragged.current)
                )
                  return
                e.preventDefault()
                const rect = e.currentTarget.getBoundingClientRect(),
                  ratio = (e.clientY - rect.top) / rect.height
                setDrop({ id: p.id, zone: ratio < 0.3 ? 'before' : ratio > 0.7 ? 'after' : 'inside' })
              }}
              onDrop={(e) => {
                e.preventDefault()
                const source = livePages.find((item) => item.id === dragged.current)
                if (source && drop?.id === p.id) void actionable(() => moveTree(source, p, drop.zone))
                dragged.current = undefined
                setDrop(undefined)
              }}
              className={
                'ws-row ' +
                (active?.page.id === p.id ? 'chosen ' : '') +
                (drop?.id === p.id ? 'drop-' + drop.zone : '')
              }
              style={{ paddingLeft: Math.min(depth, 10) * 12 + 4 }}
            >
              <button
                className="ws-expander"
                aria-label={(collapsed.includes(p.id) ? '展开 ' : '折叠 ') + p.title}
                disabled={!children}
                onClick={() =>
                  setCollapsed((prev) => {
                    const next = prev.includes(p.id) ? prev.filter((x) => x !== p.id) : [...prev, p.id]
                    localStorage.setItem(user.id + '/collapsed', JSON.stringify(next))
                    return next
                  })
                }
              >
                {children && <Icon name={collapsed.includes(p.id) ? 'chev' : 'down'} size={13} />}
              </button>
              <button className="ws-page-link" title={p.title} onClick={() => void open(p.id)}>
                <Icon name="file" size={16} />
                <span>{p.title}</span>
              </button>
              <span className={'ws-actions ' + (menu === p.id ? 'shown' : '')}>
                <Tool
                  name="plus"
                  label={'在「' + p.title + '」下新建子页'}
                  click={() => manage('new', undefined, p.id)}
                />
                <Tool
                  name="more"
                  label={'管理「' + p.title + '」'}
                  click={() => setMenu(menu === p.id ? '' : p.id)}
                />
              </span>
              {menu === p.id && (
                <div className="ws-menu">
                  <button onClick={() => manage('rename', p)}>重命名</button>
                  <button onClick={() => manage('move', p)}>移动到…</button>
                  <button
                    disabled={busy || order === 0}
                    onClick={() => {
                      setMenu('')
                      void actionable(() => moveTree(p, siblings[order - 1], 'before'))
                    }}
                  >
                    上移
                  </button>
                  <button
                    disabled={busy || order === siblings.length - 1}
                    onClick={() => {
                      setMenu('')
                      void actionable(() => moveTree(p, siblings[order + 1], 'after'))
                    }}
                  >
                    下移
                  </button>
                  <button onClick={() => manage('delete', p)}>移到回收站</button>
                </div>
              )}
            </div>
            {children && !collapsed.includes(p.id) && tree(p.id, depth + 1)}
          </div>
        )
      })
  }
  async function saveConflictCopy(w: Writer) {
    await create(w.page.title + '（草稿副本）', copyDoc(w.doc, w.page.id), w.page.parentId || undefined)
    await w.discard()
    writers.current.delete(w.page.id)
  }
  function downloadDraft() {
    if (!active) return
    const url = URL.createObjectURL(
      new Blob([JSON.stringify({ title: active.page.title, doc: active.doc })], { type: 'application/json' }),
    )
    const a = document.createElement('a')
    a.download = active.page.title + '.草稿.json'
    a.href = url
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 3000)
  }
  const titleOf: Record<Modal['type'], string> = {
    new: '新建页面',
    rename: '重命名页面',
    move: '移动页面',
    delete: '移到回收站',
    trash: '回收站',
    search: '搜索工作区',
    history: '版本历史',
    compare: '对照版本',
    recover: '找回其他草稿',
    settings: '工作区设置',
    logout: '退出登录',
    exchange: '导入与导出',
  }
  const status = active && !active.dirty && drafts.length ? '有待找回的本机草稿' : active?.status || ''
  return (
    <div
      className={
        'ws-app ' +
        (focus ? 'focus-mode ' : '') +
        (wide ? 'wide-mode ' : '') +
        (leftClosed ? 'left-closed ' : '') +
        (mobile ? 'nav-open' : '')
      }
    >
      {mobile && <button className="ws-scrim" aria-label="关闭页面树" onClick={() => setMobileNav(false)} />}
      <aside className="ws-sidebar" aria-label="页面树">
        <div className="ws-brandbar">
          <Brand />
          <Tool
            name="tree"
            label="收起页面树"
            click={() => {
              rememberReadingPosition()
              setLeftClosed(true)
              setMobileNav(false)
            }}
          />
        </div>
        <div className="ws-sidebar-top">
          <button className="ws-search" onClick={() => manage('search')}>
            <Icon name="search" size={16} />
            <span>搜索工作区</span>
            <kbd>⌘ K</kbd>
          </button>
          <button className="ws-new" onClick={() => manage('new')}>
            <Icon name="plus" size={16} />
            新建页面
          </button>
        </div>
        <div className="ws-sidebar-scroll">
          {recent.some((id) => livePages.find((p) => p.id === id)) && (
            <div className="ws-recents">
              <h2>最近文档</h2>
              {recent
                .map((id) => livePages.find((p) => p.id === id))
                .filter((x): x is Page => !!x)
                .slice(0, 3)
                .map((p) => (
                  <button key={p.id} title={p.title} onClick={() => void open(p.id)}>
                    <Icon name="history" size={14} />
                    <span>{p.title}</span>
                  </button>
                ))}
            </div>
          )}
          <div className="ws-tree-title">
            <h2>页面</h2>
            <Tool name="plus" label="新建根页面" click={() => manage('new')} />
          </div>
          <nav aria-label="工作区页面">{tree(null)}</nav>
        </div>
        <div className="ws-sidebar-foot">
          <button onClick={() => manage('trash')}>
            <Icon name="trash" size={16} />
            回收站
          </button>
          <button onClick={() => manage('settings')}>
            <Icon name="settings" size={16} />
            设置
          </button>
        </div>
      </aside>
      <div className="ws-main">
        <header className="ws-topbar">
          <Tool
            name="tree"
            label="切换页面树"
            click={() => {
              if (matchMedia('(max-width: 760px)').matches) setMobileNav((v) => !v)
              else {
                rememberReadingPosition()
                setLeftClosed((v) => !v)
              }
            }}
          />
          <div className="ws-crumb">
            <span>工作区</span>
            {current && (
              <>
                <i>/</i>
                {ancestors(current)
                  .slice(-1)
                  .map((p) => (
                    <span key={p.id} title={p.title} className="ws-parent">
                      {p.title} /{' '}
                    </span>
                  ))}
                <strong title={current.title}>{current.title}</strong>
              </>
            )}
          </div>
          {active && (
            <span
              className={
                'ws-status ' + (active.error || active.conflict || active.storageError ? 'warn' : '')
              }
              role="status"
              title={active.storageError || active.error || status}
            >
              <Icon name={active.saving ? 'circle' : active.dirty ? 'file' : 'check'} size={13} />
              {status}
            </span>
          )}
          <div className="ws-top-tools">
            <Tool name="search" label="搜索" click={() => manage('search')} />
            {active && <Tool name="history" label="版本历史" click={() => manage('history')} />}
            <Tool
              name="focus"
              label={focus ? '退出专注模式' : '进入专注模式'}
              click={() => {
                rememberReadingPosition()
                setFocus((v) => !v)
              }}
            />
            <div data-ws-menu className="ws-more">
              <Tool name="more" label="更多操作" click={() => setMenu(menu === 'top' ? '' : 'top')} />
              {menu === 'top' && (
                <div className="ws-menu">
                  <button onClick={() => manage('new')}>新建页面</button>
                  {current && (
                    <>
                      <button onClick={() => manage('rename', current)}>重命名</button>
                      <button onClick={() => manage('exchange')}>导入与导出</button>
                    </>
                  )}
                  <button
                    onClick={() => {
                      rememberReadingPosition()
                      setWide(!wide)
                      localStorage.setItem('manual-wide', String(!wide))
                      setMenu('')
                    }}
                  >
                    {wide ? '标准宽度' : '宽版正文'}
                  </button>
                  <button onClick={() => manage('settings')}>工作区设置</button>
                </div>
              )}
            </div>
          </div>
        </header>
        {error && !modal && (
          <div role="alert" className="ws-notice">
            {error}
            <Tool name="close" label="关闭提示" click={() => setError('')} />
          </div>
        )}
        {!online && <div className="ws-notice">离线模式 · 可继续编辑已访问的页面</div>}
        {active?.storageError && (
          <div className="ws-notice" role="alert">
            {active.storageError}
            <button onClick={downloadDraft}>下载草稿</button>
          </div>
        )}
        {active?.error && (
          <div className="ws-notice">
            {active.error}
            <button onClick={() => active.flush()}>重试保存</button>
          </div>
        )}
        {active?.conflict && (
          <div className="ws-notice">
            另一个标签页已保存新版本，本机草稿已保留。
            <button onClick={() => manage('compare')}>查看两个版本</button>
            <button disabled={busy} onClick={() => actionable(() => saveConflictCopy(active))}>
              将草稿另存为新页
            </button>
          </div>
        )}
        {active && drafts.length > 0 && (
          <div className="ws-notice">
            此页还有其他编辑会话的草稿。<button onClick={() => manage('recover')}>找回其他草稿</button>
          </div>
        )}
        {active && current ? (
          <main className="ws-document" aria-busy={loading}>
            <div className="ws-doc-heading">
              <h1 title={current.title}>{current.title}</h1>
            </div>
            <Editor
              key={active.page.id + '-' + active.initialKey}
              content={active.initial}
              desktopOutline={desktopOutline}
              onDesktopOutlineChange={open => {
                rememberReadingPosition()
                setDesktopOutline(open)
              }}
              initialOutline={active.initialOutline}
              onChange={(patch) => active.editBlocks(patch)}
              onUpload={upload}
              readOnly={mobileRead}
              jump={jump}
            />
          </main>
        ) : !loading ? (
          <main className="ws-empty">
            <span className="ws-empty-mark">
              <Icon name="book" size={35} />
            </span>
            <h1>我的文档</h1>
            <p>新建一个页面，开始写第一章。</p>
            <button className="ws-primary" onClick={() => manage('new')}>
              新建页面
            </button>
            <button className="ws-import" onClick={() => manage('exchange')}>
              导入 Markdown 或图文包
            </button>
          </main>
        ) : (
          <p className="ws-loading">正在读取页面…</p>
        )}
      </div>
      {modal && (
        <Dialog key={modal.type} title={titleOf[modal.type]} close={close}>
          {error && (
            <p role="alert" className="ws-notice">
              {error}
            </p>
          )}
          {['new', 'rename', 'move', 'delete'].includes(modal.type) && (
            <form onSubmit={formSubmit}>
              {(modal.type === 'new' || modal.type === 'rename') && (
                <label>
                  页面名称
                  <input
                    required
                    maxLength={300}
                    name="title"
                    defaultValue={modal.page?.title}
                    autoFocus
                    placeholder="输入页面名称"
                  />
                </label>
              )}
              {modal.type === 'move' && (
                <label>
                  上级页面
                  <select name="parentId" defaultValue={modal.page?.parentId || ''}>
                    <option value="">工作区根目录</option>
                    {livePages
                      .filter(
                        (p) => p.id !== modal.page!.id && !ancestors(p).some((a) => a.id === modal.page!.id),
                      )
                      .map((p) => (
                        <option key={p.id} value={p.id}>
                          {[...ancestors(p), p].map((p) => p.title).join(' / ')}
                        </option>
                      ))}
                  </select>
                </label>
              )}
              {modal.type === 'delete' && (
                <p>
                  将「{modal.page!.title}」及{' '}
                  {livePages.filter((p) => ancestors(p).some((a) => a.id === modal.page!.id)).length}{' '}
                  个子页面移到回收站？
                </p>
              )}
              <footer>
                <button type="button" onClick={close}>
                  取消
                </button>
                <button className="ws-primary" disabled={busy}>
                  {modal.type === 'delete' ? '移到回收站' : modal.type === 'new' ? '创建' : '确定'}
                </button>
              </footer>
            </form>
          )}
          {modal.type === 'trash' && (
            <div className="ws-list">
              {pages.some((p) => p.deletedAt) ? (
                pages
                  .filter((p) => p.deletedAt)
                  .map((p) => (
                    <div key={p.id}>
                      <span>{p.title}</span>
                      <button
                        disabled={busy}
                        onClick={() =>
                          actionable(async () => {
                            await api('pages/' + p.id + '/restore', 'POST')
                            await pagesList()
                          })
                        }
                      >
                        恢复页面
                      </button>
                    </div>
                  ))
              ) : (
                <p>回收站为空</p>
              )}
            </div>
          )}
          {modal.type === 'search' && (
            <>
              <input
                ref={searchRef}
                aria-label="搜索页名或正文"
                type="search"
                placeholder="输入页名或正文片段…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
              <div className="ws-results">
                {queryBusy ? (
                  <p>正在搜索…</p>
                ) : hits.length ? (
                  hits.map((h, i) => (
                    <button
                      key={i}
                      onClick={() => {
                        close()
                        void open(h.pageId, h.blockId || undefined)
                      }}
                    >
                      <strong>{h.title}</strong>
                      <span>{h.text}</span>
                    </button>
                  ))
                ) : search.trim() ? (
                  <p>未找到相关页面</p>
                ) : (
                  <p>可搜索单个汉字、词语或短句。</p>
                )}
              </div>
            </>
          )}
          {modal.type === 'history' && active && (
            <>
              <div className="ws-list">
                {versions.map((v) => (
                  <button
                    key={v.version}
                    onClick={() =>
                      actionable(async () => {
                        const result = await api('pages/' + active.page.id + '/history/' + v.version)
                        historyKey.current = uuid()
                        setPreview(result)
                      })
                    }
                  >
                    v{v.version} · {new Date(v.createdAt).toLocaleString('zh-CN')}
                  </button>
                ))}
              </div>
              {preview && (
                <>
                  <VersionPreview key={preview.version} doc={preview.doc} />
                  <button
                    disabled={busy || active.dirty || active.saving}
                    onClick={() =>
                      actionable(async () => {
                        const id = active.page.id
                        await api('pages/' + id + '/history/' + preview.version + '/restore', 'POST', {
                          baseVersion: active.version,
                          key: historyKey.current,
                        })
                        writers.current.delete(id)
                        active.stop()
                        close()
                        await open(id)
                      })
                    }
                  >
                    将 v{preview.version} 恢复为新版
                  </button>
                  {active.dirty && <small>请先处理未同步草稿。</small>}
                </>
              )}
            </>
          )}
          {modal.type === 'compare' && active?.conflict && (
            <>
              <div className="ws-compare">
                <div>
                  <h3>本机草稿</h3>
                  <VersionPreview doc={active.doc} />
                </div>
                <div>
                  <h3>服务器 v{active.conflict.version}</h3>
                  <p>在下方编辑服务器正文，可从本机草稿复制需要保留的内容。</p>
                  <VersionPreview
                    key={active.conflict.version}
                    doc={active.conflict.doc}
                    onMerge={doc => { active.applyMerge(doc); close() }}
                  />
                </div>
              </div>
              <footer>
                <button onClick={downloadDraft}>下载本机草稿</button>
                <button
                  className="ws-primary"
                  disabled={busy}
                  onClick={() => actionable(() => saveConflictCopy(active))}
                >
                  将草稿另存为新页
                </button>
              </footer>
            </>
          )}
          {modal.type === 'recover' && active && (
            <div className="ws-list">
              {drafts.map((d) => (
                <div className="ws-draft" key={d.session}>
                  <span>
                    {new Date(d.at).toLocaleString('zh-CN')} · v{d.version}
                    <small>{plain(d.doc).slice(-160)}</small>
                  </span>
                  <button
                    disabled={busy || active.dirty || active.saving}
                    onClick={() => actionable(() => open(active.page.id, undefined, 'replace', d.session))}
                  >
                    在原页继续编辑
                  </button>
                  <button
                    disabled={busy}
                    onClick={() =>
                      actionable(() => create(d.title + '（找回的草稿）', copyDoc(d.doc, active.page.id)))
                    }
                  >
                    另存为新页
                  </button>
                </div>
              ))}
            </div>
          )}
          {modal.type === 'settings' && (
            <div className="ws-list">
              <div>
                <span>当前账号</span>
                <strong>{user.username}</strong>
              </div>
              <div>
                <span>宽版正文</span>
                <input
                  type="checkbox"
                  aria-label="宽版正文"
                  checked={wide}
                  onChange={(e) => {
                    setWide(e.target.checked)
                    localStorage.setItem('manual-wide', String(e.target.checked))
                  }}
                />
              </div>
              <div>
                <span>专注模式快捷键</span>
                <kbd>F8</kbd>
              </div>
              <button onClick={() => manage('logout')}>退出登录</button>
            </div>
          )}
          {modal.type === 'logout' && (
            <>
              <p>尚未同步的草稿会保留在此浏览器，再次登录同一账号后可以找回。</p>
              <footer>
                <button onClick={close}>取消</button>
                <button
                  className="ws-primary"
                  disabled={busy}
                  onClick={() =>
                    actionable(async () => {
                      await api('logout', 'POST')
                      await store([['identity', undefined]])
                      signout()
                    })
                  }
                >
                  退出登录
                </button>
              </footer>
            </>
          )}
          {modal.type === 'exchange' && (
            <Exchange
              pageId={active?.page.id}
              doc={active?.doc}
              title={active?.page.title || '我的文档'}
              onImport={(doc, title) => create(title, doc)}
            />
          )}
        </Dialog>
      )}
    </div>
  )
}
