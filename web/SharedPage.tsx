import type { EditorProps } from '@tiptap/pm/view'
import { ThemePicker } from './Theme'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { EditorContent, useEditor } from '@tiptap/react'
import { HttpError, uuid, type Doc } from './data'
import { Brand } from './Controls'
import { CommentBubbles } from './CommentBubbles'
import { commentSelection } from './commentAnchor'
import Dialog from './Dialog'
import { blockOffset } from './editor/sections'
import { mergeGuest } from './editor/mergeGuest'
import type { Node as ProseNode } from '@tiptap/pm/model'
import { manuscriptCore, manuscriptExtensions, ManuscriptImage, Attachment, hostedImage } from './editor/schema'
import { Discussion, GuestForm, message, visitor, visitorFetch } from './Participation'
import { liveExtensions, LiveBar, useLive } from './live'
import './editor/editor.css'

type Shared = { id: string; title: string; doc?: Doc; version: number; instanceId: string; mode: 'read' | 'write' | 'form'; live?: boolean; unresolved?: number }
type Props = { token: string; unsavedRef: { current: boolean } }
type Session = { page: Shared; draft?: Doc; generation?: number }
const expired = '分享链接无效或已关闭，请向分享者索取新链接。'
const isExpired = (e: unknown) => e instanceof HttpError && [403,404].includes(e.status)

// Never point an image or attachment at the authenticated asset endpoint, even
// momentarily. Blob URLs belong to the view, not to the stored ProseMirror doc.
function sharedExtensions(token: string, notice: (text: string) => void, revoked: AbortSignal) {
  const pending = new WeakMap<Element, () => void>()
  const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(entries => {
    for (const {target, isIntersecting} of entries) {
      if (isIntersecting) pending.get(target)?.()
    }
  }, {rootMargin:'400px 0px'})
  const picture = ManuscriptImage.extend({
    addNodeView() {
      return ({node}) => {
        const dom = document.createElement('img')
        dom.alt = node.attrs.alt || '分享图片'
        const id = node.attrs.assetId || hostedImage(node.attrs.src)
        dom.decoding = 'async'
        const request = new AbortController()
        let url = ''
        function unobserve() {
          observer?.unobserve(dom)
          pending.delete(dom)
        }
        function load() {
          unobserve()
          void visitorFetch(token,'/assets/' + encodeURIComponent(id),'GET',undefined,request.signal).then(async response => {
            const blob = await response.blob()
            if (request.signal.aborted) return
            if (!blob.type.startsWith('image/')) throw new Error()
            dom.src = url = URL.createObjectURL(blob)
          }).catch(() => { if (!request.signal.aborted) dom.alt = '图片暂时无法读取' })
        }
        function destroy() {
          unobserve()
          revoked.removeEventListener('abort', destroy)
          request.abort()
          if (url) URL.revokeObjectURL(url)
          url = ''
        }
        if (!revoked.aborted && id) {
          revoked.addEventListener('abort', destroy, {once:true})
          if (observer) {
            pending.set(dom, load)
            observer.observe(dom)
          } else load()
        }
        return {dom, destroy}
      }
    },
  })
  const file = Attachment.extend({
    addNodeView() {
      return ({node}) => {
        const dom = document.createElement('button')
        dom.type = 'button'
        dom.className = 'editor-file'
        dom.textContent = node.attrs.name || '下载附件'
        dom.onclick = () => { void download(token, node.attrs.assetId, dom.textContent!, notice) }
        return {dom, stopEvent: () => true}
      }
    },
  })
  return manuscriptExtensions.map(extension =>
    extension === ManuscriptImage ? picture : extension === Attachment ? file : extension)
}

async function download(token: string, id: string, name: string, notice: (text: string) => void) {
  try {
    const response = await visitorFetch(token,'/assets/' + encodeURIComponent(id))
    const link = document.createElement('a')
    link.href = URL.createObjectURL(await response.blob())
    link.download = name || '附件'
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href),30000)
  } catch (e) { notice(message(e)) }
}

function Manuscript({page, draft, generation = 0, token, unsavedRef, revoke, replace}: Props & Session & {
  revoke: () => void; replace: (p: Session) => void
}) {
  const editable = page.mode === 'write'
  const [modal,setModal] = useState<'讨论'|'填写表单'|'查看新版本'>()
  const [quote,setQuote] = useState<ReturnType<typeof commentSelection>>({})
  const [unresolved,setUnresolved] = useState(page.unresolved ?? 0)
  const [dirty,setDirty] = useState(!!draft)
  const [proposed,setProposed] = useState<{local:ProseNode; result:Session}>()
  const baseline = useRef<ProseNode | null>(null)
  const [busy,setBusy] = useState(false)
  const [version,setVersion] = useState(page.version)
  const [remote,setRemote] = useState(page.version)
  const [conflict,setConflict] = useState(false)
  const [error,setError] = useState('')
  const requestKey = useRef('')
  const live = useLive(page.id, editable && !!page.live, token)
  const joined = useRef(false)
  const [restored,setRestored] = useState<Session>()
  const [attempt,retry] = useState(0)
  const canEdit = editable && (!live || (live.ready && !live.lost))
  // During recovery the editor can outlive its view for unsynced text export.
  const images = useMemo(() => new AbortController(), [token])
  useLayoutEffect(() => {
    if (live?.lost) images.abort()
    return () => images.abort()
  }, [images, live?.lost])
  const extensions = useMemo(() => liveExtensions(sharedExtensions(token,setError,images.signal), live), [token,images,live?.extensions])
  // Keep these callbacks stable across toolbar and presence updates. A new
  // props object makes Tiptap refresh the entire view, including Yjs.
  const editorProps = useMemo<EditorProps>(() => ({
    attributes: {'aria-label': '分享正文', class: 'editor-prose', lang: 'zh-CN'},
    handlePaste(_view,e) {
      if (!e.clipboardData?.files.length) return false
      setError('访客无法上传文件。')
      return true
    },
    handleDrop(_view,e) {
      if (!e.dataTransfer?.files.length) return false
      setError('访客无法上传文件。')
      return true
    },
  }), [])
  const editor = useEditor({
    immediatelyRender: false,
    content: live ? undefined : draft ?? page.doc,
    editable: canEdit,
    extensions,
    shouldRerenderOnTransaction: false,
    enableCoreExtensions: manuscriptCore,
    editorProps,
    onUpdate({transaction}) {
      if (live || !editable || !transaction.docChanged) return
      requestKey.current = ''
      setProposed(undefined)
      setConflict(false)
      setDirty(true)
    },
  })
  useLayoutEffect(() => { editor?.setEditable(canEdit, false) },[editor,canEdit])
  useEffect(() => {
    if (live?.ready) joined.current = true
    if (!live?.lost) return
    if (!joined.current) return revoke()
    // Restoring history also invalidates the room. Check the bearer grant
    // again before showing any content or letting a guest keep a local copy.
    let active = true
    setError('')
    visitor<Shared>(token).then(fresh => {
      if (!active) return
      if (fresh.id !== page.id || fresh.mode !== 'write') return revoke()
      const next = {page:fresh, generation:generation + 1}
      if (live.dirty) setRestored(next)
      else replace(next)
    },e => {
      if (!active) return
      if (isExpired(e)) revoke()
      else setError(message(e))
    })
    return () => { active = false }
  },[live?.ready,live?.lost,live?.dirty,token,page.id,generation,attempt,revoke,replace])
  useEffect(() => {
    let active = true, checking = false
    async function check() {
      if (checking || document.hidden) return
      checking = true
      const before = editor?.state.doc
      try {
        const current = await visitor<{version:number; live?:boolean; unresolved?:number}>(token,'/status')
        if (!active) return
        setUnresolved(current.unresolved ?? 0)
        if (modal === '填写表单') return
        // Readers do not join the room or send presence. Replace their clean
        // snapshot on change, never a guest's in-progress manual edits.
        if ((!editable && current.version > version) ||
            (editable && !live && current.live && !dirty && !busy)) {
          const refreshed = await visitor<Shared>(token)
          if (active && (!editable || (editor?.state.doc === before && !requestKey.current))) replace({page:refreshed})
        } else if (!live) setRemote(current.version)
      } catch (e) {
        if (active && isExpired(e)) revoke()
      } finally { checking = false }
    }
    const timer = window.setInterval(check,15000)
    window.addEventListener('focus',check)
    window.addEventListener('online',check)
    window.addEventListener('pageshow',check)
    return () => {
      active = false
      clearInterval(timer)
      window.removeEventListener('focus',check)
      window.removeEventListener('online',check)
      window.removeEventListener('pageshow',check)
    }
  }, [token,revoke,replace,editable,version,!!live,dirty,busy,editor,modal])
  const unsaved = dirty || live?.dirty
  useLayoutEffect(() => {
    if (!unsaved) return
    unsavedRef.current = true
    function warn(e: BeforeUnloadEvent) { e.preventDefault(); e.returnValue = true }
    window.addEventListener('beforeunload',warn)
    return () => {
      unsavedRef.current = false
      window.removeEventListener('beforeunload',warn)
    }
  },[unsaved, unsavedRef])

  async function save() {
    if (live || !page.doc || !editor || !editable || !dirty || busy || conflict) return
    setBusy(true)
    setError('')
    const key = requestKey.current ||= uuid()
    const sent = editor.state.doc
    try {
      const result = await visitor<{version:number; headVersion?:number}>(token,'/content','PUT',{
        baseVersion:version, baseInstanceId:page.instanceId, key, doc:sent.toJSON(),
      })
      if (result.version !== version+1) throw new Error()
      baseline.current = sent
      setVersion(result.version)
      if (result.headVersion) setRemote(result.headVersion)
      if (key === requestKey.current) {
        requestKey.current = ''
        setDirty(false)
      }
    } catch (e) {
      if (e instanceof HttpError && e.status === 409) {
        setConflict(true)
        setRemote(e.data.version)
        if (!e.data.live && e.data.version > version && e.data.instanceId === page.instanceId && e.data.doc) {
          const local = editor.state.doc
          const base = baseline.current ?? editor.schema.nodeFromJSON(page.doc)
          const other = editor.schema.nodeFromJSON(e.data.doc)
          const combined = mergeGuest(base, local, other)
          if (combined) setProposed({local,result:{
            page: {...page, version:e.data.version, doc:e.data.doc},
            draft:combined.toJSON() as Doc,
          }})
        }
      } else if (isExpired(e) && e instanceof HttpError && e.status === 404) revoke()
      else setError(message(e))
    } finally { setBusy(false) }
  }
  async function latest() {
    setBusy(true)
    const before = editor?.state.doc
    try {
      const refreshed = await visitor<Shared>(token)
      if (editor?.state.doc !== before) setError('载入时检测到新的输入，已保留当前内容。')
      else if (refreshed.version > version || refreshed.live) replace({page:refreshed})
    }
    catch (e) { if (isExpired(e)) revoke(); else setError(message(e)) }
    finally { setBusy(false) }
  }
  function locateComment(id: string) {
    setModal(undefined)
    requestAnimationFrame(() => {
      if (!editor || editor.isDestroyed) return
      const pos = blockOffset(editor.state.doc, id)
      const target = pos === null ? null : editor.view.nodeDOM(pos)
      if (!(target instanceof Element)) return setError('此版本找不到原段，请刷新讨论或查看最新正文。')
      // The URL fragment carries the guest credential and must not change.
      target.scrollIntoView({block:'center'})
      const mark = {backgroundColor:'var(--ws-tint)', boxShadow:'-3px 0 var(--ws-strong)'}
      target.animate([mark, matchMedia('(prefers-reduced-motion: reduce)').matches ? mark : {}],
        {id:'thinkflow-locate', duration:1200, easing:'ease-out'})
    })
  }
  function follow(e: React.MouseEvent) {
    if (!(e.target instanceof Element)) return
    const link = e.target.closest<HTMLAnchorElement>('a[href]')
    if (!link) return
    const url = new URL(link.href,location.href)
    if (url.origin !== location.origin) {
      if (editable && !e.ctrlKey && !e.metaKey) e.preventDefault()
      return
    }
    e.preventDefault()
    const href = url.pathname === '/share' ? url.hash : url.pathname + url.hash
    if (/^\/api\/assets\/[\da-f-]{36}$/i.test(href)) {
      void download(token,href.slice(12),link.textContent || '附件',setError)
    } else if (editor && (href.startsWith('#b-') || href.startsWith('/p/' + page.id + '#b-'))) {
      const pos = blockOffset(editor.state.doc,href.split('#b-')[1])
      if (pos !== null) (editor.view.nodeDOM(pos) as HTMLElement | null)?.scrollIntoView({block:'center'})
    } else setError('此链接指向其他页面，需要单独的分享权限。')
  }
  function downloadText() {
    if (!editor) return
    const link = document.createElement('a')
    link.href = URL.createObjectURL(new Blob([editor.getText()],{type:'text/plain;charset=utf-8'}))
    link.download = page.title + '（未同步）.txt'
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href),30000)
  }
  const action = (label:string, invoke: () => void) =>
    <button type="button" onMouseDown={e => e.preventDefault()} key={label} onClick={invoke}>{label}</button>
  if (live?.lost) return <main className="ws-loading">
    <Brand/>
    {restored && editor ? <>
      <p role="alert">此窗口有未同步的修改，可先下载文本，再载入服务器上的最新正文。</p>
      <button className="ws-primary" onClick={() => {
        downloadText()
        replace(restored)
      }}>下载文本并重新加入</button>
    </> : error ? <p role="alert">{error}<button onClick={() => retry(i=>i+1)}>重试</button></p>
      : <p role="status">正在核对分享权限…</p>}
  </main>
  return <div className="guest-page" onKeyDown={e => {
    if (!modal && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {e.preventDefault(); void save()}
  }}>
    <header className="guest-bar">
      <Brand/>
      <ThemePicker/>
      <span className="guest-mode">{editable ? '允许读写' : page.mode === 'form' ? '仅允许填表' : '仅可阅读'}</span>
      {page.mode!=='read' && <div className="guest-actions">
        {editable && <button aria-label="讨论" onMouseDown={e => e.preventDefault()}
          onClick={() => {setQuote(commentSelection('.guest-sheet'));setModal('讨论')}}>
          讨论{unresolved > 0 && <sup title={unresolved+' 条未解决评论'}>{unresolved > 99 ? '…' : unresolved}</sup>}
        </button>}
        <button onClick={() => setModal('填写表单')}>填写表单</button>
        {unsaved && !live?.online && editor && <button onClick={downloadText}>下载未同步文本</button>}
        {editable && !live && <button className="ws-primary" disabled={!dirty || busy || conflict} onClick={save}>保存修改</button>}
      </div>}
    </header>
    <main className="guest-sheet">
      <h1>{page.title}</h1>
      {live ? <LiveBar live={live} editor={editor}/> : <div className="guest-meta" role="status">
        {editable ? '匿名协作' : '分享页面'} · v{version}
        {editable && (busy ? ' · 正在同步…' : dirty ? ' · 修改尚未保存' : ' · 已保存')}
      </div>}
      {!live && (remote > version || conflict) && <div className="guest-update" role="alert">
        <span>有新版本 v{remote}。{proposed ? '改动位于不同位置，可以先合并到此窗口再保存。'
          : dirty && '你的输入已保留在此窗口，请先复制要保留的修改。'}</span>
        {proposed ? <button disabled={busy} onClick={() => {
          // Remount on the new base. Undo must never restore an old version
          // from before another visitor's changes.
          if (editor?.state.doc === proposed.local) replace(proposed.result)
        }}>合并并核对</button> :
        <button disabled={busy} onClick={() => dirty ? setModal('查看新版本') : latest()}>查看新版本</button>}
      </div>}
      {draft && dirty && !conflict && version === page.version &&
        <p className="guest-update" role="status">已合并到本窗口。请核对内容后点击「保存修改」。</p>}
      {error && <div className="guest-update" role="alert">{error}<button onClick={() => setError('')}>知道了</button></div>}
      {canEdit && editor && <div className="guest-tools" role="group" aria-label="正文格式">
        {action('正文',() => editor.chain().focus().setParagraph().run())}
        {action('标题',() => editor.chain().focus().toggleHeading({level:2}).run())}
        {action('加粗',() => editor.chain().focus().toggleBold().run())}
        {action('列表',() => editor.chain().focus().toggleBulletList().run())}
        {action('待办',() => editor.chain().focus().toggleTaskList().run())}
        {action('撤销',() => editor.chain().focus().undo().run())}
        {action('重做',() => editor.chain().focus().redo().run())}
      </div>}
      {editable && unresolved>0 && <CommentBubbles role={{token}} total={unresolved}
        open={blockId => { setQuote({blockId,query:''});setModal('讨论') }}/>}
      <div onClickCapture={follow} onAuxClickCapture={follow}><EditorContent editor={editor}/></div>
    </main>
    {modal && <Dialog title={modal} close={() => setModal(undefined)}>
      {modal==='讨论' && <Discussion role={{token}} canPost quote={quote.query} blockId={quote.blockId} filterBlock={!quote.query ? quote.blockId : undefined}
        onLocate={locateComment} onPost={() => setUnresolved(n => n + 1)}/>}
      {modal==='填写表单' && <GuestForm token={token}/>}
      {modal==='查看新版本' && <>
        <p>载入新版本会替换当前输入。请先复制需要保留的内容，载入后再补充。</p>
        <footer><button onClick={() => setModal(undefined)}>返回编辑</button>
          <button className="ws-primary" disabled={busy} onClick={() => {setModal(undefined);void latest()}}>放弃本次修改并载入</button></footer>
      </>}
    </Dialog>}
  </div>
}

function ShareSession({token, unsavedRef}: Props) {
  const [session,setSession] = useState<Session>()
  const [error,setError] = useState('')
  useEffect(() => {
    if (!/^[\w-]{43}$/.test(token)) { setError(expired); return }
    let live = true
    visitor<Shared>(token,'?live=1').then(data => { if (live) setSession({page:data}) },
      e => { if (live) setError(isExpired(e) ? expired : message(e)) })
    return () => { live = false }
  },[token])
  if (error || !session) return <main className="ws-loading">
    <Brand/>{error ? <p role="alert">{error}</p> : <p role="status">正在读取分享页面…</p>}
  </main>
  return <Manuscript key={[session.page.version,session.page.live,session.generation].join('-')}
    {...session} token={token} unsavedRef={unsavedRef} replace={setSession} revoke={() => setError(expired)}/>
}

// Fragment navigation does not fire beforeunload. Keep the editor and its
// Y.Doc mounted until the user actually accepts the change of document.
export default function SharedPage() {
  const [token, setToken] = useState(() => location.hash.slice(1))
  const unsaved = useRef(false)
  useLayoutEffect(() => {
    // Return to the original history entry on cancel when supported. Never
    // put a bearer token into history.state or persistent draft storage.
    const navigation = (window as Window & {navigation?: {currentEntry?: {index: number}}}).navigation
    const position = navigation?.currentEntry?.index
    function visit() {
      const next = location.hash.slice(1)
      if (next === token) return
      if (unsaved.current && !window.confirm('此页有未同步的修改。确定要放弃这些修改并切换分享页面吗？选择取消可留在原页继续编辑。')) {
        const current = navigation?.currentEntry?.index
        if (position != null && current != null && position !== current) history.go(position - current)
        else history.replaceState(history.state, '', '#' + token)
        return
      }
      setToken(next)
    }
    window.addEventListener('hashchange', visit)
    return () => window.removeEventListener('hashchange', visit)
  }, [token])
  return <ShareSession key={token} token={token} unsavedRef={unsaved}/>
}
