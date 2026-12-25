import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
} from 'react'
import BackupNotice from './BackupNotice'
import { Tool } from './Controls'
import Dialog, { type Modal } from './Dialog'
import { feature } from './feature'
import Sidebar from './Sidebar'
import {
  api,
  copyDoc,
  list,
  read,
  store,
  Writer,
  type Doc,
  type Draft,
  type Page,
  type Snapshot,
  type User,
} from './data'
import { Icon, PageIcon } from './icons'
import writing from './writing.svg?inline'

const Editor = feature(
  '编辑器',
  () => import('./Editor'),
  <p className="ws-loading" role="status">正在加载编辑器…</p>,
)
const Exchange = feature('导入与导出', () => import('./Exchange'))
const VersionHistory = feature('版本历史', () => import('./VersionHistory'))
const VersionPreview = feature('版本预览', () => import('./VersionPreview'))
const Retention = feature('历史版本保留', () => import('./Retention'))
const Backups = feature('备份与恢复', () => import('./Backups'))

type Hit = { pageId: string; title: string; blockId: string | null; text: string }
type OpenOptions = {
  selectedDraft?: string
  afterRestore?: boolean
  canSwitch?: () => boolean
}
function highlight(text: string, search: string) {
  const query = search.trim()
  const start = text.toLowerCase().indexOf(query.toLowerCase())
  if (start < 0 || !query) return text
  const end = start + query.length
  return <>{text.slice(0, start)}<mark>{text.slice(start, end)}</mark>{text.slice(end)}</>
}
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
async function upload(file: File) {
  const data = new FormData()
  data.append('file', file)
  return api('assets', 'POST', data)
}

const noWriter = () => () => {}

function SaveStatus({ writer, hasDrafts }: { writer: Writer; hasDrafts: boolean }) {
  useSyncExternalStore(writer.subscribe, writer.getRevision)
  const status = !writer.dirty && hasDrafts ? '有待找回的本机草稿' : writer.status
  const warning = writer.error || writer.conflict || writer.storageError || hasDrafts
  return (
    <span
      className={'ws-status' + (warning ? ' warn' : writer.saving ? ' saving' : '')}
      role="status"
      title={writer.storageError || writer.error || status}
    >
      <Icon name={warning ? 'warning' : writer.saving ? 'circle' : writer.dirty ? 'file' : 'saved'} size={17} />
      <span>{status}</span>
    </span>
  )
}

function SaveAlerts({ writer, busy, downloadDraft, compare, saveCopy }: {
  writer: Writer; busy: boolean; downloadDraft: () => void; compare: () => void; saveCopy: () => void
}) {
  useSyncExternalStore(writer.subscribe, writer.getRevision)
  return <>
    {writer.storageError && (
      <div className="ws-notice" role="alert">
        {writer.storageError}
        <button onClick={downloadDraft}>下载草稿</button>
      </div>
    )}
    {writer.error && (
      <div className="ws-notice">
        {writer.error}
        <button onClick={() => writer.flush()}>重试保存</button>
      </div>
    )}
    {writer.conflict && (
      <div className="ws-notice">
        {writer.instanceConflict
          ? '站点已恢复或无法确认草稿来源。已保留本机草稿，请核对两个版本后再保存。'
          : '另一个标签页已保存新版本，本机草稿已保留。'}
        <button onClick={compare}>查看两个版本</button>
        <button disabled={busy} onClick={saveCopy}>将草稿另存为新页</button>
      </div>
    )}
  </>
}

export default function Workspace({ user, signout }: { user: User; signout: () => void }) {
  const [pages, setPages] = useState<Page[]>([]),
    [active, setActive] = useState<Writer>(),
    [restoring, setRestoring] = useState<Writer>(),
    [reloadId, setReloadId] = useState<string>()
  const [loading, setLoading] = useState(true),
    [error, setError] = useState(''),
    [modal, setModal] = useState<Modal>(),
    [menu, setMenu] = useState('')
  const [search, setSearch] = useState(''),
    [hits, setHits] = useState<Hit[]>([]),
    [queryBusy, setQueryBusy] = useState(false)
  const [drafts, setDrafts] = useState<Draft[]>([]),
    [busy, setBusy] = useState(false),
    [online, setOnline] = useState(navigator.onLine)
  const [mobile, setMobileNav] = useState(false),
    [mobileOutline, setMobileOutline] = useState(false),
    [leftClosed, setLeftClosed] = useState(false),
    [desktopOutline, setDesktopOutline] = useState(true),
    [focus, setFocus] = useState(false),
    [pinned, setPinned] = useState(localStorage.getItem('thinkflow-toolbar') === 'true'),
    [wide, setWide] = useState(localStorage.getItem('thinkflow-wide') === 'true')
  const [recent, setRecent] = useState<string[]>(() => readIds('thinkflow/' + user.id + '/recent'))
  const [jump, setJump] = useState<{ id: string; seq: number }>()
  const [mobileRead, setMobileRead] = useState(() => matchMedia('(max-width: 760px)').matches)
  const writers = useRef(new Map<string, Writer>()),
    activeRef = useRef<Writer | undefined>(undefined),
    request = useRef(0)
  const searchRef = useRef<HTMLInputElement>(null)
  const scrollAnchor = useRef<{ element: Element; top: number } | null>(null)
  const rememberReadingPosition = useCallback(() => {
    const frame = document.querySelector('.ws-document')
    const article = frame?.querySelector('.tiptap')
    if (!frame || !article || frame.scrollTop < 32) return
    const paper = article.getBoundingClientRect(),
      viewport = frame.getBoundingClientRect()
    const point = document.elementFromPoint(paper.left + paper.width / 2, viewport.top + viewport.height / 3)
    const block = point?.closest('.tiptap [data-id]')
    if (block) scrollAnchor.current = { element: block, top: block.getBoundingClientRect().top }
  }, [])
  const closeOutline = useCallback(() => {
    if (mobileRead) setMobileOutline(false)
    else {
      rememberReadingPosition()
      setDesktopOutline(false)
    }
  }, [mobileRead, rememberReadingPosition])

  // Ordinary edits update only the status and alerts. Dialogs read the live
  // document, while a baseline swap must remount the editor immediately.
  useSyncExternalStore(active?.subscribe ?? noWriter, () => modal ? active?.getRevision() : active?.initialKey)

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
  async function open(
    id: string, block?: string, mode: 'push' | 'replace' | 'pop' = 'push',
    { selectedDraft, afterRestore, canSwitch }: OpenOptions = {},
  ) {
    void Editor.preload()
    const counter = ++request.current
    setLoading(true)
    setMenu('')
    setMobileNav(false)
    setMobileOutline(false)
    setError('')
    let fromCache = false
    try {
      let w = writers.current.get(id)
      // Clean documents are reloaded when revisited so another tab's saves are visible.
      if (!w || selectedDraft || (!w.dirty && activeRef.current !== w)) {
        const key = user.id + '/page/' + id
        let page: Snapshot | undefined
        // After a committed restore the cached snapshot is known to be stale.
        if (afterRestore) await store([[key, undefined]]).catch(() => {})
        try {
          page = await api<Snapshot>('pages/' + id)
          await store([[key, page]]).catch(() => {})
        } catch (e) {
          if (afterRestore || !(e instanceof TypeError)) throw e
          page = await read<Snapshot>(key)
          fromCache = true
        }
        if (!page) throw new Error('本机还没有这个页面的离线副本')
        if (counter !== request.current) return
        const next = await Writer.open(user, page, selectedDraft)
        if (!fromCache) next.checkBaseline()
        if (counter !== request.current || (canSwitch && !canSwitch())) {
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
      activeRef.current = w
      setActive(w)
      setReloadId(undefined)
      if (mode !== 'pop') {
        const url = pageUrl(id, block)
        if (location.pathname + location.hash !== url)
          history[mode === 'push' ? 'pushState' : 'replaceState']({}, '', url)
      }
      setJump(block ? { id: block, seq: performance.now() } : undefined)
      setRecent((prev) => {
        const next = [id, ...prev.filter((x) => x !== id)].slice(0, 6)
        localStorage.setItem('thinkflow/' + user.id + '/recent', JSON.stringify(next))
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
      return counter === request.current && activeRef.current === w
    } catch (e) {
      if (counter === request.current && !afterRestore) setError(e instanceof Error ? e.message : String(e))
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
        setMobileOutline(false)
        setMobileNav(false)
        setFocus((v) => !v)
      }
      if (e.key === 'Escape') {
        setMenu('')
        setMobileNav(false)
        setMobileOutline(false)
      }
    }
    const media = matchMedia('(max-width: 760px)'),
      resize = () => {
        setMobileRead(media.matches)
        setMobileNav(false)
        setMobileOutline(false)
      }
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
  async function createPage(title: string, doc?: Doc, parentId?: string) {
    const page = await api<{ id: string }>('pages', 'POST', { title, parentId: parentId || null, ...(doc ? { doc } : {}) })
    await pagesList()
    return page.id
  }
  async function create(title: string, doc?: Doc, parentId?: string) {
    const id = await createPage(title, doc, parentId)
    close()
    await open(id)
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
        }
      }
    })
  }
  const livePages = useMemo(() => pages.filter((p) => !p.deletedAt), [pages])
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
  async function saveConflictCopy(w: Writer) {
    const seq = w.seq, navigation = request.current
    const copyId = await createPage(w.page.title + '（草稿副本）', copyDoc(w.doc, w.page.id), w.page.parentId || undefined)
    if (navigation !== request.current || activeRef.current !== w) return
    close()
    // The source stays editable during both the POST and the subsequent read.
    const canSwitch = () => {
      if (activeRef.current === w && w.seq === seq) return true
      setError('已创建草稿副本。另存期间的修改仍在原页草稿中，请继续处理。')
      return false
    }
    if (!canSwitch()) return
    const switched = await open(copyId, undefined, 'push', { canSwitch })
    if (!switched) return
    if (writers.current.get(w.page.id) !== w || w.seq !== seq) return
    writers.current.delete(w.page.id)
    await w.discard()
  }
  async function restoreVersion(w: Writer, version: number, key: string) {
    if (w.dirty || w.saving) throw new Error('请先处理未同步草稿。')
    const id = w.page.id
    setRestoring(w)
    try {
      await api('pages/' + id + '/history/' + version + '/restore', 'POST', {
        baseVersion: w.version, baseInstanceId: w.baseInstanceId, key,
      })
      if (activeRef.current !== w) return
      close()
      // A pending upload may have finished while the server was restoring.
      // Let that writer resolve the version conflict instead of discarding it.
      if (w.dirty || w.saving) return
      activeRef.current = undefined
      setActive(undefined)
      writers.current.delete(id)
      w.stop()
      setReloadId(id)
      await open(id, undefined, 'replace', { afterRestore: true })
    } finally {
      setRestoring(undefined)
    }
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
    retention: '历史版本保留',
    backups: '备份与恢复',
    compare: '对照版本',
    recover: '找回其他草稿',
    settings: '工作区设置',
    logout: '退出登录',
    exchange: '导入与导出',
  }
  const parents = current ? ancestors(current) : []
  const parent = parents.at(-1)
  return (
    <div
      className={
        'ws-app ' +
        (focus ? 'focus-mode ' : '') +
        (pinned ? 'toolbar-pinned ' : '') +
        (wide ? 'wide-mode ' : '') +
        (leftClosed ? 'left-closed ' : '') +
        (mobile ? 'nav-open' : '')
      }
    >
      {mobile && <button className="ws-scrim" aria-label="关闭页面树" onClick={() => setMobileNav(false)} />}
      <Sidebar
        user={user} livePages={livePages} current={current} recent={recent}
        mobile={mobile} hidden={focus || leftClosed} menu={menu} busy={busy}
        setMenu={setMenu} closeMobile={() => setMobileNav(false)}
        open={open} manage={manage} ancestors={ancestors} actionable={actionable} pagesList={pagesList}
      />
      <BackupNotice />
      <div className="ws-main">
        <header className="ws-topbar">
          <Tool
            name="tree"
            label="切换页面树"
            click={() => {
              if (mobileRead) setMobileNav((v) => !v)
              else {
                rememberReadingPosition()
                setLeftClosed(!focus && !leftClosed)
                setFocus(false)
              }
            }}
          />
          <nav className="ws-crumb" aria-label="页面路径">
            {!current && <span>工作区</span>}
            {current && (
              <>
                {parents.length > 1 && (
                  <div data-ws-menu className="ws-more">
                    <Tool name="more" label="查看所有上级页面" click={() => setMenu(menu === 'path' ? '' : 'path')} />
                    {menu === 'path' && (
                      <div className="ws-menu">
                        {parents.map((p) => (
                          <button key={p.id} title={p.title} onClick={() => void open(p.id)}>
                            <PageIcon id={p.id} title={p.title} parent />
                            <span>{p.title}</span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
                {parent && (
                  <>
                    <button className="ws-parent" title={parent.title} onClick={() => void open(parent.id)}>
                      <PageIcon id={parent.id} title={parent.title} parent />
                      <span>{parent.title}</span>
                    </button>
                    <Icon name="chev" size={16} />
                  </>
                )}
                {!parent && <PageIcon id={current.id} title={current.title} parent={livePages.some(p => p.parentId === current.id)} />}
                <strong title={[...parents, current].map((p) => p.title).join(' / ')} aria-current="page">
                  {current.title}
                </strong>
              </>
            )}
          </nav>
          {active && <SaveStatus writer={active} hasDrafts={drafts.length > 0} />}
          <div className="ws-top-tools">
            <Tool name="search" label="搜索" click={() => manage('search')} />
            {active && !mobileRead && (
              <>
                <Tool name="pin" label={pinned ? '取消固定编辑工具栏' : '固定编辑工具栏'} pressed={pinned}
                  click={() => {
                    setPinned(!pinned)
                    localStorage.setItem('thinkflow-toolbar', String(!pinned))
                  }} />
                <Tool name="history" label="版本历史" click={() => manage('history')} />
              </>
            )}
            {active && !focus && (mobileRead || !desktopOutline) && (
              <Tool name="outline" label="显示大纲" click={() => {
                if (mobileRead) setMobileOutline(true)
                else {
                  rememberReadingPosition()
                  setDesktopOutline(true)
                }
              }} />
            )}
            <Tool
              name="focus"
              pressed={focus}
              label={focus ? '退出专注模式' : '进入专注模式'}
              click={() => {
                rememberReadingPosition()
                setFocus((v) => !v)
              }}
            />
            <div data-ws-menu className="ws-more">
              <Tool name="more" label="更多操作" expanded={menu === 'top'} click={() => setMenu(menu === 'top' ? '' : 'top')} />
              {menu === 'top' && (
                <div className="ws-menu">
                  <button onClick={() => manage('new')}><Icon name="plus" />新建页面</button>
                  {current && (
                    <>
                      <button onClick={() => manage('rename', current)}><Icon name="newPage" />重命名</button>
                      {mobileRead && <button onClick={() => manage('history')}><Icon name="history" />版本历史</button>}
                      <button onClick={() => manage('exchange')}><Icon name="exchange" />导入与导出</button>
                    </>
                  )}
                  <button
                    onClick={() => {
                      rememberReadingPosition()
                      setWide(!wide)
                      localStorage.setItem('thinkflow-wide', String(!wide))
                      setMenu('')
                    }}
                  >
                    <Icon name="width" />{wide ? '标准宽度' : '宽版正文'}
                  </button>
                  <button onClick={() => manage('settings')}><Icon name="settings" />工作区设置</button>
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
        {active && <SaveAlerts writer={active} busy={busy} downloadDraft={downloadDraft}
          compare={() => manage('compare')} saveCopy={() => actionable(() => saveConflictCopy(active))} />}
        {active && drafts.length > 0 && (
          <div className="ws-notice">
            此页还有其他编辑会话的草稿。<button onClick={() => manage('recover')}>找回其他草稿</button>
          </div>
        )}
        {active && current ? (
          <main className="ws-document" aria-busy={loading}>
            <Editor
              key={active.page.id + '-' + active.initialKey}
              title={current.title}
              content={active.initial}
              desktopOutline={desktopOutline}
              mobileOutline={mobileOutline}
              onCloseOutline={closeOutline}
              initialOutline={active.initialOutline}
              onChange={active.editBlocks}
              onUpload={upload}
              readOnly={mobileRead || restoring === active}
              jump={jump}
            />
          </main>
        ) : reloadId && !loading ? (
          <div className="ws-loading" role="alert">
            <p>历史版本已恢复，暂时无法读取最新正文。</p>
            <button className="ws-primary" onClick={() => void open(reloadId, undefined, 'replace', { afterRestore: true })}>
              重新加载页面
            </button>
          </div>
        ) : !loading ? (
          <main className="ws-empty">
            <img className="ws-writing" src={writing} alt="" />
            <h1>我的文档</h1>
            <p>新建一个页面，开始写第一章。</p>
            <button className="ws-primary" onClick={() => manage('new')}>
              <Icon name="plus" />新建页面
            </button>
            <button className="ws-import" onClick={() => manage('exchange')}>
              <Icon name="import" size={16} />导入 Markdown 或图文包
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
                <button className={modal.type === 'delete' ? 'ws-primary ws-destructive' : 'ws-primary'} disabled={busy}>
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
                      title={h.title}
                      onClick={() => {
                        close()
                        void open(h.pageId, h.blockId || undefined)
                      }}
                    >
                      <Icon name="file" />
                      <strong>{highlight(h.title, search)}</strong>
                      {h.text !== h.title && <span>{highlight(h.text, search)}</span>}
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
            <VersionHistory key={active.page.id + '/' + active.version} pageId={active.page.id} version={active.version}
              unsaved={active.dirty || active.saving} busy={busy} onSettings={() => manage('retention')}
              onRestore={(version, key) => actionable(() => restoreVersion(active, version, key))}
            />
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
                    onClick={() => actionable(async () => {
                      await open(active.page.id, undefined, 'replace', { selectedDraft: d.session })
                    })}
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
          {modal.type === 'retention' && <Retention />}
          {modal.type === 'backups' && <Backups />}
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
                    localStorage.setItem('thinkflow-wide', String(e.target.checked))
                  }}
                />
              </div>
              <div>
                <span>专注模式快捷键</span>
                <kbd>F8</kbd>
              </div>
              <button className="ws-retention-link" onClick={() => manage('retention')}>
                <Icon name="history" />历史版本保留<Icon name="chev" size={15} />
              </button>
              <button className="ws-retention-link" onClick={() => manage('backups')}>
                <Icon name="saved" />备份与恢复<Icon name="chev" size={15} />
              </button>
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
