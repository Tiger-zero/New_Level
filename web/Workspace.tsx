import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
} from 'react'
import { ThemePicker } from './Theme'
import {CommentBubbles} from './CommentBubbles'
import Trash from './Trash'
import {usePageLayout} from './usePageLayout'
import QuickNote from './QuickNote'
import BackupNotice from './BackupNotice'
import { Tool } from './Controls'
import CommandHelp from './CommandHelp'
import { commentSelection } from './commentAnchor'
import { dailyDoc, DailySettings, TemplatePicker, templateDoc } from './Templates'
import Dialog, { type Modal } from './Dialog'
import { feature } from './feature'
import { useQuietTools, useReadingDrawer } from './reading'
import Sidebar, { type SidebarHandle } from './Sidebar'
import Search, { plain, selectedText } from './Search'
import ReferencePane, { type Reference } from './ReferencePane'
import './knowledge.css'
import {
  api,
  copyDoc,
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
const Tasks = feature('我的待办', () => import('./Tasks'))
const MindMap = feature('大纲思维导图', () => import('./MindMap'))
const OfflineLibrary = feature('离线阅读', () => import('./OfflineLibrary'))
const Presentation = feature('演示模式', () => import('./Presentation'))
const Exchange = feature('导入与导出', () => import('./Exchange'))
const VersionHistory = feature('版本历史', () => import('./VersionHistory'))
const VersionPreview = feature('版本预览', () => import('./VersionPreview'))
const Retention = feature('历史版本保留', () => import('./Retention'))
const Backups = feature('备份与恢复', () => import('./Backups'))
const PageGraph = feature('页面关系图', () => import('./PageGraph'))
const SharePanel = feature('分享与协作', () => import('./SharePanel'))

type OpenOptions = {
  refresh?: boolean
  selectedDraft?: string
  directory?: Promise<Page[]>
  afterRestore?: boolean
  canSwitch?: () => boolean
}
const pageUrl = (id: string, block?: string) => '/p/' + id + (block ? '#b-' + block : '')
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
  // React preserves a contenteditable selection by traversing the DOM on
  // commit. Avoid two traversals through a long document for every IndexedDB
  // write. Only the text and tooltip change during a burst of local edits.
  const label = useRef<HTMLSpanElement>(null)
  const warning = !!(writer.error || writer.conflict || writer.storageError || hasDrafts)
  useSyncExternalStore(writer.subscribe, () =>
    writer.error || writer.conflict || writer.storageError || writer.paused
      ? writer.getRevision() : writer.saving ? 'saving' : writer.dirty ? 'dirty' : 'saved')
  useLayoutEffect(() => {
    const refresh = () => {
      const span = label.current
      if (!span || !span.parentElement) return
      const text = writer.paused ? '已暂停整页保存' : !writer.dirty && hasDrafts ? '有待找回的本机草稿' : writer.status
      const title = writer.storageError || writer.error || text
      if (span.textContent !== text) span.textContent = text
      if (span.parentElement.title !== title) span.parentElement.title = title
    }
    refresh()
    return writer.subscribe(refresh)
  }, [writer, hasDrafts])
  return (
    <span
      className={'ws-status' + (warning ? ' warn' : writer.saving ? ' saving' : '')}
      role="status"
    >
      <Icon name={warning ? 'warning' : writer.saving ? 'circle' : writer.dirty ? 'file' : 'saved'} size={17} />
      <span ref={label} />
    </span>
  )
}

function SaveAlerts({ writer, busy, downloadDraft, compare, saveCopy }: {
  writer: Writer; busy: boolean; downloadDraft: () => void; compare: () => void; saveCopy: () => void
}) {
  useSyncExternalStore(writer.subscribe, () =>
    writer.storageError || writer.error || writer.conflict || writer.paused ? writer.getRevision() : null)
  return <>
    {writer.storageError && (
      <div className="ws-notice" role="alert">
        {writer.storageError}
        <button onClick={downloadDraft}>下载草稿</button>
      </div>
    )}
    {writer.paused && writer.dirty && <div className="ws-notice" role="alert">
      其他窗口已开启实时协作。为避免覆盖共享正文，请将本机草稿另存为新页。
      <button onClick={downloadDraft}>下载草稿</button>
      <button disabled={busy} onClick={saveCopy}>将草稿另存为新页</button>
    </div>}
    {!writer.paused && writer.error && (
      <div className="ws-notice">
        {writer.error}
        <button onClick={() => writer.flush()}>重试保存</button>
      </div>
    )}
    {!writer.paused && writer.conflict && (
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
  const [mindMap, setMindMap] = useState<{doc:Doc,title:string}>()
  const [library, setLibrary] = useState(false)
  const [presentation, setPresentation] = useState<{doc:Doc,title:string}>()
  const [pages, setPages] = useState<Page[]>([]),
    [active, setActive] = useState<Writer>(),
    [restoring, setRestoring] = useState<Writer>(),
    [reloadId, setReloadId] = useState<string>()
  const [loading, setLoading] = useState(true),
    [error, setError] = useState(''),
    [modal, setModal] = useState<Modal>(),
    [menu, setMenu] = useState('')
  const [drafts, setDrafts] = useState<Draft[]>([]),
    [busy, setBusy] = useState(false),
    [online, setOnline] = useState(navigator.onLine)
  const [mobile, setMobileNav] = useState(false),
    [outlineDrawerOpen, setOutlineDrawerOpen] = useState(false),
    [leftClosed, setLeftClosed] = useState(false),
    [desktopOutline, setDesktopOutline] = useState(true),
    [focus, setFocus] = useState(false),
    [pinned, setPinned] = useState(localStorage.getItem('thinkflow-toolbar') === 'true'),
    [showBlocks, setShowBlocks] = useState(false)
  const {font,wide,setFont,setWide,independent,toggle:toggleLayout}=usePageLayout(user.id,active?.page.id)
  const [recent, setRecent] = useState<string[]>(() => readIds('thinkflow/' + user.id + '/recent'))
  const [reference, setReference] = useState<Reference>()
  const [jump, setJump] = useState<{ id: string; seq: number }>()
  const [mobileRead, setMobileRead] = useState(() => matchMedia('(max-width: 760px)').matches)
  const writers = useRef(new Map<string, Writer>()),
    activeRef = useRef<Writer | undefined>(undefined),
    request = useRef(0)
  const activeEditor = useRef<import('@tiptap/core').Editor | null>(null)
  const sidebarRef = useRef<SidebarHandle>(null)
  const workspaceRef = useRef<HTMLDivElement>(null)
  useReadingDrawer(mobile ? '.ws-sidebar' : null)
  useQuietTools(workspaceRef, focus && !outlineDrawerOpen && !mobile && !menu && !modal)
  const scrollAnchor = useRef<{ element: Element; top: number } | null>(null)
  const rememberReadingPosition = useCallback(() => {
    const frame = document.querySelector('.ws-document')
    const article = frame?.querySelector('.tiptap')
    if (!frame || !article || frame.scrollTop < 32) return
    const paper = article.getBoundingClientRect(),
      viewport = frame.getBoundingClientRect()
    const point = document.elementFromPoint(paper.left + paper.width / 2, viewport.top + viewport.height / 3)
    let block = point?.closest('.tiptap [data-id]')
    // A search dialog hides the document from elementFromPoint. Prefer the
    // active writing position in that case, even after focus moved to search.
    const editor = activeEditor.current
    if (!block && editor && !editor.isDestroyed) {
      const pos = editor.state.selection.$from
      const caret = pos.depth && editor.view.nodeDOM(pos.before(1))
      if (caret instanceof Element) block = caret
    }
    if (block) scrollAnchor.current = { element: block, top: block.getBoundingClientRect().top }
  }, [])
  const closeOutline = useCallback(() => {
    if (mobileRead || focus) setOutlineDrawerOpen(false)
    else {
      rememberReadingPosition()
      setDesktopOutline(false)
    }
  }, [mobileRead, focus, rememberReadingPosition])

  // Only dialogs and recovery UI read each writer revision. During live
  // typing the workspace needs connection transitions, not every save ACK.
  useSyncExternalStore(active?.subscribe ?? noWriter, () => {
    if (modal || active?.paused || active?.room?.lost) return active?.getRevision()
    return active?.page.live ? active.room?.ready : active?.initialKey
  })

  useLayoutEffect(() => {
    const anchor = scrollAnchor.current
    scrollAnchor.current = null
    const frame = anchor?.element.closest('.ws-document')
    if (anchor && frame) frame.scrollTop += anchor.element.getBoundingClientRect().top - anchor.top
  }, [leftClosed, desktopOutline, focus, wide, font, reference])

  const actionable = useCallback(async (fn: () => Promise<void>) => {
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
  }, [busy])
  const close = () => {
    setMenu('')
    setModal(undefined)
  }
  const manage = useCallback((type: Modal['type'], page?: Page, parentId?: string) => {
    setMenu('')
    setModal({ type, page, parentId, query: type === 'search' ? selectedText() : undefined,
      ...(type === 'share' ? commentSelection('.ws-document') : {}) })
    setError('')
  }, [])
  const showGraph = useCallback(() => manage('graph'), [manage])
  const stack=useRef<Reference[]>([])
  const lastRef=useRef<Reference|undefined>(undefined)
  const sideRef=useRef<Reference|undefined>(undefined)
  sideRef.current=reference
  const sidePosition=()=>document.querySelector('.ws-reference-body')?.scrollTop
  const showReference = useCallback((id:string, block?:string, file?:Reference['file']) => {
    const previous=sideRef.current
    if(previous){
      stack.current=[...stack.current.slice(-19),{...previous,local:undefined,scroll:sidePosition()}]
    }
    setMenu('')
    setMobileNav(false)
    const writer = activeRef.current
    const local = writer?.page.id === id ? {...writer.page, doc:writer.room?.currentDoc() ?? writer.doc} : undefined
    rememberReadingPosition()
    setOutlineDrawerOpen(false)
    setReference({id,block,file,local:file?undefined:local,seq:performance.now()})
  }, [rememberReadingPosition])
  useEffect(() => {
    const editor = activeEditor.current
    // Search and link previews may temporarily take DOM focus. Hand it back
    // to the existing ProseMirror selection, never to the read-only snapshot.
    if (reference && editor?.isEditable && !editor.isDestroyed && !document.querySelector('dialog[open]')) {
      editor.view.focus()
    }
  }, [reference])
  const closeReference = useCallback(() => {
    rememberReadingPosition()
    if(sideRef.current)lastRef.current={...sideRef.current,local:undefined,scroll:sidePosition()}
    setReference(undefined)
  }, [rememberReadingPosition])
  function reopen(target?:Reference){
    if(!target)return
    rememberReadingPosition()
    setMenu('')
    setReference({...target,seq:performance.now()})
  }
  async function swap(){
    if(!active||!reference||active.page.id===reference.id)return
    if(active.room?.dirty || active.dirty || active.saving){
      setError('请等待当前页同步完成后再互换。')
      return
    }
    const scroll=document.querySelector('.ws-document')?.scrollTop
    const previous=active.page.id
    if(await open(reference.id,reference.block)){
      reopen({id:previous,scroll,seq:performance.now()})
    }
  }
  function fileClick(e:React.MouseEvent){
    const el=e.target instanceof Element && e.target.closest<HTMLAnchorElement>('a[data-attachment][download]')
    if(!el||e.ctrlKey||e.metaKey||e.shiftKey||e.altKey||!/^\/api\/assets\/[a-f0-9-]{36}$/i.test(el.pathname))return
    e.preventDefault()
    const id=el.pathname.split('/').pop()!
    showReference(id,undefined,{id,name:el.download})
  }
  const showHelp = useCallback(() => manage('help'), [manage])
  function toggleTree() {
    if (mobileRead) setMobileNav(v => !v)
    else if (reference && matchMedia('(max-width:1050px)').matches) {
      closeReference()
      setLeftClosed(false)
      setFocus(false)
    } else {
      rememberReadingPosition()
      setLeftClosed(!focus && !leftClosed)
      setFocus(false)
    }
  }
  function toggleOutline() {
    if (reference) {
      closeReference()
      if (!mobileRead && !focus) return setDesktopOutline(true)
    }
    if (mobileRead || focus) setOutlineDrawerOpen(v => !v)
    else {
      rememberReadingPosition()
      setDesktopOutline(v => !v)
    }
  }
  function showDocument(tool:'mindmap'|'present') {
    if (!active || !current) return
    setMenu('')
    const open = tool==='mindmap' ? setMindMap : setPresentation
    // The slash command may just have been consumed in this editor transaction.
    const editor = activeEditor.current
    const doc = editor && !editor.isDestroyed ? editor.getJSON() as Doc : active.room?.currentDoc() ?? active.doc
    open({doc, title:current.title})
  }
  const navigationKeys = useEffectEvent((e: KeyboardEvent) => {
    if (e.repeat || modal || e.getModifierState('AltGraph') ||
        document.querySelector('.editor-shade,dialog[open],.editor-palette') ||
        (e.target instanceof HTMLElement && e.target.closest('input,textarea,select'))) return
    const key = e.code
    if (e.altKey && !e.shiftKey && key === 'KeyN') manage('new')
    else if (e.altKey) return
    else if (!e.shiftKey && e.ctrlKey && (key === 'Backquote' || key === 'Comma')) openToday()
    else if (!e.shiftKey && key === 'Backslash' && !outlineDrawerOpen) toggleTree()
    else if (active && e.shiftKey && key === 'KeyL' && !mobile) toggleOutline()
    else if (active && e.shiftKey && key === 'KeyY') showDocument('present')
    else if (active && e.shiftKey && key === 'KeyU') setShowBlocks(v => !v)
    else return
    e.preventDefault()
    setMenu('')
  })
  const pagesList = useCallback(async () => {
    const key = user.id + '/pages'
    try {
      const all = await api<Page[]>('pages')
      setPages(all)
      void store([[key, all]]).catch(() => {})
      return all
    } catch (e) {
      if (!(e instanceof TypeError)) throw e
      const all = (await read<Page[]>(key)) || []
      setPages(all)
      return all
    }
  }, [user.id])
  // A save may finish after navigation. Only retire the same inactive writer,
  // after the receipt and its local checkpoint have both been confirmed.
  const releaseInactive = useCallback((writer: Writer) => {
    const page = writer.page
    if (writer === activeRef.current || writers.current.get(page.id) !== writer) return
    if (!page.live && (writer.dirty || writer.saving || writer.pending || writer.conflict ||
        writer.error || writer.storageError || writer.version !== page.version ||
        writer.baseInstanceId !== page.instanceId)) return
    writers.current.delete(page.id)
    writer.stop()
  }, [])
  const open = useCallback(async function open(
    id: string, block?: string, mode: 'push' | 'replace' | 'pop' = 'push',
    { selectedDraft, afterRestore, canSwitch, refresh, directory }: OpenOptions = {},
  ) {
    const canLeave = () => {
      const previous = activeRef.current
      if (!previous?.room?.dirty || (id === previous.page.id && !refresh && !selectedDraft)) return true
      if (previous.room.lost) {
        if (window.confirm('连接已失效，本窗口还有未同步的修改。确定放弃这些修改并离开？')) return true
      } else setError('当前页有未同步的修改，请等待同步完成后再切换。')
      if (mode === 'pop') history.replaceState({}, '', pageUrl(previous.page.id))
      return false
    }
    if (!canLeave()) return
    const confirmed = activeRef.current?.room?.lost && activeRef.current.room.dirty
    void Editor.preload()
    const counter = ++request.current
    setLoading(true)
    setMenu('')
    setMobileNav(false)
    setOutlineDrawerOpen(false)
    setError('')
    let fromCache = false
    try {
      let w = writers.current.get(id)
      // Inactive ordinary writers still in the map have a draft or an
      // unresolved save. Reuse them even during the final IndexedDB write.
      if (!w || selectedDraft || refresh) {
        const key = user.id + '/page/' + id
        // After a committed restore the cached snapshot is known to be stale.
        if (afterRestore) await store([[key, undefined]]).catch(() => {})
        const snapshot = api<Snapshot>('pages/' + id).catch(e => {
          if (afterRestore || refresh || !(e instanceof TypeError)) throw e
          fromCache = true
          return read<Snapshot>(key)
        })
        // A direct link starts both reads immediately. A rejected directory
        // must still prevent caching the response or opening a local draft.
        const [page] = await Promise.all([snapshot, directory])
        if (counter !== request.current) return
        if (!page) throw new Error('本机还没有这个页面的离线副本')
        if (!fromCache) await store([[key, page]]).catch(() => {})
        if (counter !== request.current) return
        const next = await Writer.open(user, page, selectedDraft)
        if (!fromCache) next.checkBaseline()
        if (counter !== request.current || (canSwitch && !canSwitch()) || (!confirmed && !canLeave())) {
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
        if (!w.page.live) {
          w.rememberSession()
          w.subscribe(releaseInactive.bind(null, w))
        }
        writers.current.set(id, w)
      }
      if (counter !== request.current) return
      if (activeRef.current !== w) {
        const previous = activeRef.current
        activeRef.current = w
        if (previous) releaseInactive(previous)
        w.initial = w.doc
        w.initialOutline = w.doc === w.page.doc ? w.page.outline : undefined
      }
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
  }, [user, manage, releaseInactive])
  useEffect(() => {
    const initial = request.current
    const deep = location.pathname.match(/^\/p\/([^/]+)\/?$/)?.[1]
    const block = location.hash.startsWith('#b-') ? location.hash.slice(3) : undefined
    const directory = pagesList()
    if (deep) void open(deep, block, 'replace', { directory })
    else void directory.then(all => {
      if (request.current !== initial) return
      const id = recent.find(id => all.some(p => p.id === id && !p.deletedAt)) ||
        all.find(p => !p.deletedAt)?.id
      if (id) void open(id, block, 'replace')
      else setLoading(false)
    }).catch(e => {
      if (request.current !== initial) return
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
    const warn = (e: BeforeUnloadEvent) => {
      if (!activeRef.current?.room?.dirty) return
      e.preventDefault()
      e.returnValue = true
    }
    const key = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return
      const shortcut = e.ctrlKey || e.metaKey ? e.key.toLowerCase() : ''
      if (shortcut === 'k' || shortcut === '/') {
        e.preventDefault()
        if (!document.querySelector('dialog[open], .editor-shade')) manage(shortcut === 'k' ? 'search' : 'help')
        return
      }
      if (shortcut) navigationKeys(e)
      if (e.key !== 'F8' && e.key !== 'Escape') return
      if (document.querySelector('dialog[open], .editor-shade')) return
      if (e.key === 'F8') {
        e.preventDefault()
        rememberReadingPosition()
        setOutlineDrawerOpen(false)
        setMobileNav(false)
        setFocus((v) => !v)
      }
      if (e.key === 'Escape') {
        setMenu('')
        setMobileNav(false)
        setOutlineDrawerOpen(false)
      }
    }
    const media = matchMedia('(max-width: 760px)'),
      resize = () => {
        setMobileRead(media.matches)
        setMobileNav(false)
        setOutlineDrawerOpen(false)
      }
    addEventListener('popstate', move)
    addEventListener('beforeunload', warn)
    addEventListener('online', connection)
    addEventListener('offline', connection)
    addEventListener('keydown', key)
    media.addEventListener('change', resize)
    return () => {
      request.current++
      writers.current.forEach((w) => w.stop())
      removeEventListener('popstate', move)
      removeEventListener('beforeunload', warn)
      removeEventListener('online', connection)
      removeEventListener('offline', connection)
      removeEventListener('keydown', key)
      media.removeEventListener('change', resize)
    }
  }, [])
  useEffect(() => {
    if (!menu) return
    const handler = (e: PointerEvent) => {
      if (!(e.target as Element).closest('[data-ws-menu]')) setMenu('')
    }
    addEventListener('pointerdown', handler)
    return () => removeEventListener('pointerdown', handler)
  }, [menu])
  async function createPage(title: string, doc?: Doc, parentId?: string, key?: string) {
    const page = await api<{ id: string }>('pages', 'POST', { title, key, parentId: parentId || null, ...(doc ? { doc } : {}) })
    await pagesList()
    return page.id
  }
  function openToday() {
    setMenu('')
    setMobileNav(false)
    void actionable(async () => {
      if (!navigator.onLine) throw new Error('今日速记需要联网确认日期页。离线时可从页面树打开已访问的笔记。')
      const now = new Date()
      const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(n => String(n).padStart(2, '0')).join('-')
      const before = request.current
      const page = await api<Page>('pages/today', 'POST', { date, doc: dailyDoc() })
      await pagesList()
      // Do not override a more recent navigation while the NAS was responding.
      if (before === request.current) await open(page.id)
    })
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
        await create(title, await templateDoc(form), modal.parentId)
        return
      }
      if (!p) return
      if (modal?.type === 'delete') {
        if (activeRef.current?.room?.dirty) throw new Error('请等待本页同步完成后再移入回收站。')
        await api('pages/' + p.id, 'DELETE')
      }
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
  const [unresolved, setUnresolved] = useState(0)
  const [remoteVersion, setRemoteVersion] = useState(0)
  const managingShare = modal?.type === 'share'
  const syncMode = useCallback((writer: Writer, enabled: boolean, reset = false) => {
    if (activeRef.current !== writer) return
    writer.setLiveShare(enabled)
    if (!reset && enabled === !!writer.page.live) return
    const canSwitch = () => activeRef.current === writer && !writer.dirty && !writer.saving && !writer.room?.dirty
    if (canSwitch()) void open(writer.page.id, undefined, 'replace', {refresh:true, canSwitch})
  },[open])
  const lastLoss = useRef('')
  useEffect(() => {
    if (active?.room?.ready && !active.room.lost) lastLoss.current = ''
    if (active?.room?.lost && restoring !== active && lastLoss.current !== active.page.id) {
      lastLoss.current = active.page.id
      syncMode(active, !!active.page.live, true)
    }
  },[active,active?.room?.lost,active?.room?.ready,restoring,syncMode])
  const observeSharing = useEffectEvent((writer: Writer, enabled: boolean) => {
    if (!loading) syncMode(writer,enabled)
  })
  useEffect(() => {
    setRemoteVersion(0)
    setUnresolved(0)
    if (!active || managingShare) return
    let live = true, checking = false, timer: number
    const check = async () => {
      if (checking || !live || document.hidden || !navigator.onLine) return
      checking = true
      clearTimeout(timer)
      try {
        const result = await api<{version:number; live?:boolean; unresolved?:number}>('pages/' + active.page.id + '/share')
        if (!live) return
        observeSharing(active, !!result.live)
        setRemoteVersion(result.version)
        setUnresolved(result.unresolved ?? 0)
      } catch { /* A failed check must never interrupt writing. */ }
      finally { checking = false }
      if (live) timer = window.setTimeout(check, 15000)
    }
    void check()
    window.addEventListener('focus',check)
    window.addEventListener('online',check)
    return () => {
      live = false
      clearTimeout(timer)
      window.removeEventListener('focus',check)
      window.removeEventListener('online',check)
    }
  },[active,managingShare])
  const subpages = useMemo(() => livePages
    .filter(p => p.parentId === current?.id)
    .map(({ id, title }) => ({ id, title })), [livePages, current?.id])
  const pagesById = useMemo(() => new Map(pages.map(p => [p.id, p])), [pages])
  const ancestors = useCallback((p: Page) => {
    const ids = new Set([p.id]),
      chain: Page[] = []
    let id = p.parentId
    while (id && !ids.has(id)) {
      const parent = pagesById.get(id)
      if (!parent) break
      ids.add(id)
      chain.unshift(parent)
      id = parent.parentId
    }
    return chain
  }, [pagesById])
  function locateCurrentPage() {
    setMenu('')
    if (mobileRead) setMobileNav(true)
    else if (focus || leftClosed) {
      rememberReadingPosition()
      setFocus(false)
      setLeftClosed(false)
    }
    sidebarRef.current?.revealCurrent()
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
    if (w.dirty || w.saving || w.room?.dirty || w.paused) throw new Error('请先处理未同步草稿。')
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
      if (w.dirty || w.saving || w.room?.dirty) return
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
      new Blob([JSON.stringify({ title: active.page.title, doc: active.room?.currentDoc() ?? active.doc })], { type: 'application/json' }),
    )
    const a = document.createElement('a')
    a.download = active.page.title + '.草稿.json'
    a.href = url
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 3000)
  }
  const titleOf: Record<Modal['type'], string> = {
    help: '快捷输入帮助',
    share: '分享与协作',
    new: '新建页面',
    rename: '重命名页面',
    move: '移动页面',
    delete: '移到回收站',
    trash: '回收站',
    search: '搜索工作区',
    graph: '页面关系图',
    history: '版本历史',
    retention: '历史版本保留',
    backups: '备份与恢复',
    daily: '今日速记设置',
    tasks: '我的待办',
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
      ref={workspaceRef}
      data-type-size={font}
      data-blocks={showBlocks || undefined}
      className={
        'ws-app ' +
        (focus ? 'focus-mode ' : '') +
        (focus || mobileRead ? 'outline-drawer ' : '') +
        (pinned ? 'toolbar-pinned ' : '') +
        (wide ? 'wide-mode ' : '') +
        (leftClosed ? 'left-closed ' : '') +
        (mobile ? 'nav-open' : '')
      }
    >
      {mobile && <button className="ws-scrim" tabIndex={-1} aria-label="关闭页面树" onClick={() => setMobileNav(false)} />}
      <Sidebar
        ref={sidebarRef}
        user={user} livePages={livePages} current={current} recent={recent}
        mobile={mobile} hidden={focus || leftClosed} menu={menu} busy={busy}
        setMenu={setMenu} closeMobile={() => setMobileNav(false)}
        open={open} side={showReference} today={openToday} manage={manage} ancestors={ancestors} actionable={actionable} pagesList={pagesList}
      />
      <BackupNotice />
      <div className="ws-main">
        <header className="ws-topbar">
          <Tool
            name="tree"
            label="切换页面树"
            click={toggleTree}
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
                <strong aria-current="page">
                  <button className="ws-locate" aria-label="在页面树中定位当前页"
                    title={[...parents, current].map((p) => p.title).join(' / ') + ' · 在页面树中定位'}
                    onClick={locateCurrentPage}>
                    {current.title}
                  </button>
                </strong>
              </>
            )}
          </nav>
          {active && !active.page.live && <SaveStatus writer={active} hasDrafts={drafts.length > 0} />}
          <div className="ws-top-tools">
            {current && unresolved > 0 && <button className="ws-icon" title={unresolved+' 条未解决评论'}
              aria-label={unresolved+' 条未解决评论'} onMouseDown={e => e.preventDefault()}
              onClick={() => setModal({type:'share', page:current, discussion:true, ...commentSelection('.ws-document')})}>
              <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
                <path d="M5 3h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-8l-5 4v-4H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z" stroke="currentColor" strokeWidth="1.5"/>
                <text x="12" y="13.4" textAnchor="middle" fontSize="10" fill="currentColor">{unresolved > 99 ? '…' : unresolved}</text>
              </svg>
            </button>}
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
            {active && (focus || mobileRead || !desktopOutline || reference) && (
              <Tool name="outline" label="显示大纲" expanded={outlineDrawerOpen} click={toggleOutline} />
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
                  <button disabled={busy} onClick={openToday}><Icon name="today" />今日速记</button>
                  {current && (
                    <>
                      <button onMouseDown={e => e.preventDefault()} onClick={() => manage('share', current)}><Icon name="share" />分享与协作</button>
                      {active && <button onClick={()=>showDocument('mindmap')}><Icon name="branches" />大纲思维导图</button>}
                      <button onClick={showGraph}><Icon name="branches" />页面关系图</button>
                      <button onClick={() => manage('rename', current)}><Icon name="newPage" />重命名</button>
                      {mobileRead && <button onClick={() => manage('history')}><Icon name="history" />版本历史</button>}
                      {active && <button onClick={()=>showDocument('present')} title="演示模式 · Ctrl / ⌘ + Shift + Y"><Icon name="present" />演示模式</button>}
                      <button onClick={() => manage('exchange')}><Icon name="exchange" />导入与导出</button>
                    </>
                  )}
                  <button
                    onClick={() => {
                      rememberReadingPosition()
                      setWide(!wide)
                      setMenu('')
                    }}
                  >
                    <Icon name="width" />{wide ? '标准宽度' : '宽版正文'}
                  </button>
                  <button onClick={()=>{setMenu('');setLibrary(true)}}><Icon name="file" />离线阅读</button>
                  {!reference&&lastRef.current&&<button onClick={()=>reopen(lastRef.current)}>重开参考页</button>}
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
        {!online && !active?.page.live && <div className="ws-notice">离线模式 · 可继续编辑已访问的页面</div>}
        {active?.room?.lost && <div className="ws-notice" role="alert">
          实时协作已变更。{active.room.dirty && <>本窗口有未同步的修改。<button onClick={downloadDraft}>下载草稿</button></>}
          <button disabled={loading} onClick={() => void open(active.page.id, undefined, 'replace', {refresh:true})}>重新载入</button>
        </div>}
        {active && !active.page.live && !active.paused && remoteVersion > active.version && <div className="ws-notice" role="status">
          本页有新版本 v{remoteVersion}
          <button onClick={() => {
            if (active.dirty || active.saving) return manage('history')
            const revision = active.version
            void open(active.page.id, undefined, 'replace', {refresh:true,
              canSwitch: () => !active.dirty && !active.saving && active.version === revision})
          }}>查看更新</button>
        </div>}
        {active && !active.page.live && <SaveAlerts writer={active} busy={busy} downloadDraft={downloadDraft}
          compare={() => manage('compare')} saveCopy={() => actionable(() => saveConflictCopy(active))} />}
        {active && drafts.length > 0 && (
          <div className="ws-notice">
            此页还有其他编辑会话的草稿。<button onClick={() => manage('recover')}>找回其他草稿</button>
          </div>
        )}
        {active && current ? (
          <main className="ws-document" onClickCapture={fileClick} aria-busy={loading}>
            <Editor
              key={active.page.id + '-' + active.initialKey}
              activeEditor={activeEditor}
              userId={user.id} pageId={active.page.id}
              title={current.title}
              pages={livePages}
              onHelp={showHelp}
              createChild={(name,doc,key)=>createPage(name,doc,active.page.id,key)}
              openTool={tool=>tool==='mindmap' || tool==='present' ? showDocument(tool) : manage(tool)}
              subpages={subpages}
              onOpenPage={open}
              content={active.initial}
              onReference={showReference}
              onGraph={showGraph}
              desktopOutline={desktopOutline && !reference}
              outlineDrawerOpen={outlineDrawerOpen}
              onCloseOutline={closeOutline}
              initialOutline={active.initialOutline}
              onRoom={active.page.live ? active.observeRoom : undefined}
              onChange={active.editBlocks}
              onUpload={upload}
              readOnly={mobileRead || restoring === active || active.paused}
              jump={jump}
            />
            {unresolved>0 && <CommentBubbles key={active.page.id} role={{pageId:active.page.id}} total={unresolved}
              open={blockId=>setModal({type:'share',page:active.page,discussion:true,blockId})}/>}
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
      {mobileRead && <QuickNote user={user.id} blocked={id=>{
        const w=writers.current.get(id)
        return !!(w?.dirty || w?.saving || w?.room?.dirty)
      }} refresh={async id=>{
        await pagesList()
        if(activeRef.current?.page.id===id && !activeRef.current.dirty && !activeRef.current.saving)
          await open(id,undefined,'replace',{refresh:true,canSwitch:()=>!activeRef.current?.dirty})
      }}/>}
      {mindMap && <MindMap {...mindMap} close={()=>setMindMap(undefined)} onJump={id=>setJump({id,seq:performance.now()})}/>}
      {library && <OfflineLibrary user={user.id} pages={livePages} current={current?.id} close={()=>setLibrary(false)}/>}
      {presentation && <Presentation {...presentation} close={()=>setPresentation(undefined)} />}
      {reference && <ReferencePane key={reference.seq} target={reference} userId={user.id}
        back={stack.current.length?()=>reopen(stack.current.pop()):undefined}
        swap={active&&reference.id!==active.page.id&&!reference.file&&!mobileRead?swap:undefined}
        mobile={mobileRead} close={closeReference} onOpen={open} onReference={showReference}/>}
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
              {modal.type === 'new' && <TemplatePicker pages={livePages} ancestors={ancestors} />}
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
          {modal.type === 'help' && <CommandHelp />}
          {modal.type === 'share' && modal.page && active && <SharePanel key={modal.page.id}
            pageId={modal.page.id} title={modal.page.title} quote={modal.query} blockId={modal.blockId}
            discussion={modal.discussion} onLocate={id => { close(); setJump({id, seq:performance.now()}) }}
            onModeChange={enabled => syncMode(active, enabled)} liveDirty={!!active.room?.dirty}
            unsaved={active.dirty || active.saving || !!active.room?.dirty}/>}
          {modal.type==='trash'&&<Trash pages={pages} refresh={pagesList}/>}
          {modal.type === 'graph' && current && <PageGraph id={current.id} onOpen={id => {close(); void open(id)}}/>}
          {modal.type === 'search' && (
            <Search currentId={current?.id} initialQuery={modal.query || ''} userId={user.id} pages={livePages} recent={recent} ancestors={ancestors}
              onReference={(id,block) => {close(); showReference(id,block)}}
              onOpen={(id, block) => {
                close()
                void open(id, block)
              }} />
          )}
          {modal.type === 'history' && active && (
            <VersionHistory key={active.page.id + '/' + active.version} pageId={active.page.id} version={active.version}
              live={active.page.live} unsaved={active.dirty || active.saving || active.paused || !!active.room?.dirty}
              busy={busy} editor={activeEditor.current} close={close} onSettings={() => manage('retention')}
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
                    disabled={busy || active.dirty || active.saving || active.page.live || active.paused}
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
          {modal.type === 'daily' && <DailySettings pages={livePages} ancestors={ancestors} close={close} />}
          {modal.type === 'tasks' && <Tasks userId={user.id} active={active} editor={activeEditor}
            writer={id => writers.current.get(id)} onOpen={(id,block) => { close(); void open(id,block) }} />}
          {modal.type === 'settings' && (
            <div className="ws-list">
              <div>
                <span>当前账号</span>
                <strong>{user.username}</strong>
              </div>
              {current&&<div>
                <span>仅本页设置宽度和字号</span>
                <input aria-label="仅本页设置宽度和字号" type="checkbox" checked={independent} onChange={()=>{rememberReadingPosition();toggleLayout()}}/>
              </div>}
              {independent&&<small className="tf-muted">关闭「仅本页」即可恢复默认布局。仅保存在本机。</small>}
              <div>
                <span>宽版正文</span>
                <input
                  type="checkbox"
                  aria-label="宽版正文"
                  checked={wide}
                  onChange={(e) => {
                    setWide(e.target.checked)
                  }}
                />
              </div>
              <div><span>外观主题</span><ThemePicker /></div>
              <div>
                <span>正文字号</span>
                <select aria-label="正文字号" value={font} onChange={e => {
                  setFont(e.target.value)
                }}>
                  <option value="small">小</option>
                  <option value="normal">标准</option>
                  <option value="large">大</option>
                  <option value="xl">特大</option>
                </select>
              </div>
              <div>
                <span>显示内容块边界</span>
                <input type="checkbox" aria-label="显示内容块边界" checked={showBlocks} onChange={e => setShowBlocks(e.target.checked)}/>
              </div>
              <div>
                <span>专注模式快捷键</span>
                <kbd>F8</kbd>
              </div>
              <button className="ws-retention-link" onClick={() => manage('daily')}>
                <Icon name="today" />今日速记设置<Icon name="chev" size={15} />
              </button>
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
              <p>{active?.room?.dirty ? '本页有未同步的实时修改，请等待同步完成后再退出。' : '尚未同步的本机草稿会保留在此浏览器，再次登录同一账号后可以找回。'}</p>
              <footer>
                <button onClick={close}>取消</button>
                <button
                  className="ws-primary"
                  disabled={busy || !!active?.room?.dirty}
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
              saved={!!active && !active.dirty && !active.saving && !active.paused &&
                (!active.page.live || !!(active.room?.ready && !active.room.dirty && !active.room.lost))}
              pages={livePages}
              pageId={active?.page.id}
              doc={active?.room?.currentDoc() ?? active?.doc}
              title={active?.page.title || '我的文档'}
              onImport={(doc, title) => create(title, doc)}
            />
          )}
        </Dialog>
      )}
    </div>
  )
}
