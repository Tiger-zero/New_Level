import { useEffect, useMemo, useState } from 'react'
import { Extension, type Editor, type Extensions } from '@tiptap/core'
import { Collaboration, isChangeOrigin } from '@tiptap/extension-collaboration'
import CollaborationCaret from '@tiptap/extension-collaboration-caret'
import { LiveProvider } from './liveProvider'
import { liveParagraphPlugin } from './editor/liveParagraph'
import { Doc } from 'yjs'
import { Awareness } from 'y-protocols/awareness'
import { ObservableV2 } from 'lib0/observable'
import { api, HttpError, uuid } from './data'
import { visitor } from './Participation'
import { caretAwareness, firstFlushDelay, hasPeers, liveFlushDelay, watchPresence, type Participant } from './liveBatch'
import './live.css'

type Ticket = { room: string; ticket: string }
type State = {
  ready: boolean; lost: boolean; dirty: boolean; version: number; status: string
  participants: (Participant & { id: number })[]; me?: string; online: boolean
}
export type LiveSession = State & { extensions: Extensions }
const initial: State = {
  ready: false, lost: false, dirty: false, version: 0, status: '正在连接协作服务', participants: [], online: false,
}

function createBinding() {
  const doc = new Doc()
  // The editor and its selection binding must survive ticket renewal. Delay
  // both document seeding and UniqueID's initialization until the first sync.
  const provider = Object.assign(new ObservableV2<{ synced: () => void }>(), { awareness: new Awareness(doc) })
  const extensions = [
    Collaboration.configure({ document: doc, field: 'default', provider }),
    Extension.create({ name: 'liveParagraph', addProseMirrorPlugins: () => [liveParagraphPlugin()] }),
    CollaborationCaret.configure({
      provider: { awareness: caretAwareness(provider.awareness) },
      render(user) {
        const cursor = document.createElement('span')
        cursor.className = 'live-caret'
        cursor.dataset.name = user.name
        cursor.style.setProperty('--cursor', user.color)
        cursor.setAttribute('aria-hidden', 'true')
        return cursor
      },
      selectionRender: user => ({ class: 'live-selection', style: 'background-color:' + user.color + '36' }),
    }),
  ]
  return { doc, provider, extensions }
}

export function liveExtensions(base: Extensions, live: LiveSession | null): Extensions {
  if (!live) return base
  return base.map(extension => {
    if (extension.name === 'starterKit') return extension.configure({ undoRedo: false })
    if (extension.name === 'uniqueID') return extension.configure({ generateID: uuid, filterTransaction: (tr: Parameters<typeof isChangeOrigin>[0]) => !isChangeOrigin(tr) })
    return extension
  }).concat(live.extensions)
}

export function useLive(pageId: string, enabled: boolean, token?: string): LiveSession | null {
  const binding = useMemo(() => enabled ? createBinding() : null, [pageId, enabled, token])
  const [state, setState] = useState<State>(initial)
  useEffect(() => {
    if (!binding) return
    const { doc, provider } = binding
    const { awareness } = provider
    let socket: LiveProvider | undefined
    let disposed = false, stopped = false, connected = false, pending = false
    let lastEdit = -Infinity
    let solo = true
    let retry: number | undefined
    let previous = ''
    let identity: Participant | undefined
    const presence = watchPresence(window, awareness, () =>
      !disposed && !stopped && connected && socket?.isAuthenticated ? identity : undefined)
    setState(initial)
    const update = (change: Partial<State>) => {
      if (!disposed && !stopped) setState(old => ({ ...old, ...change }))
    }
    function stop(invalid = false) {
      update({ ready: false, online: false, lost: true, dirty: pending,
        status: invalid ? '修改未被接受，请先下载草稿再重新载入' : '协作权限已变更' })
      stopped = true
      socket?.disconnect()
    }
    function offline() {
      connected = false
      identity = undefined
      lastEdit = -Infinity
      socket?.resetPeerPace()
      update({ online: false, status: pending ? '连接中断，修改尚未同步' : '正在重新连接' })
    }
    function participants() {
      const wasSolo = solo
      solo = !hasPeers(awareness)
      if (wasSolo !== solo) {
        lastEdit = -Infinity
        socket?.resetPeerPace()
      }
      if (wasSolo && !solo && socket) {
        socket.configuration.flushDelay = firstFlushDelay
        if (connected) socket.flushPendingUpdates()
      }
      const all = Array.from(awareness.getStates(), ([id, entry]) => {
        const user = id === doc.clientID && identity ? identity : entry.user as Participant
        return { ...user, id }
      }).filter(user => user.name && user.color)
      const key = JSON.stringify(all)
      if (previous === key) return
      previous = key
      update({ participants: all })
    }
    awareness.on('change', participants)
    doc.on('update', (_bytes, _origin, _doc, transaction) => {
      if (!transaction.local) return
      // Registered before Hocuspocus so its next fixed window sees this edit.
      const now = performance.now()
      if (socket) {
        const elapsed = now - lastEdit
        socket.configuration.flushDelay = liveFlushDelay(elapsed, pending || !connected, connected && solo)
        if (connected && !solo) socket.preparePeerEdit(elapsed, pending)
      }
      lastEdit = now
      if (pending) return
      pending = true
      update({ dirty: true, status: connected ? '同步中' : '连接中断，修改尚未同步' })
    })

    async function authorize() {
      try {
        return await (token ? visitor<Ticket>(token, '/live', 'POST') : api<Ticket>('pages/' + pageId + '/live', 'POST'))
      } catch (e) {
        if (e instanceof HttpError && [401, 403, 404, 409, 410].includes(e.status)) stop()
        throw e
      }
    }
    function reconnect() {
      if (disposed || stopped) return
      offline()
      clearTimeout(retry)
      socket?.disconnect()
      retry = window.setTimeout(() => {
        if (!stopped && !disposed) void (socket ? socket.connect() : start())
      }, 2000)
    }
    async function start() {
      let first: Ticket | undefined
      try { first = await authorize() } catch { reconnect(); return }
      if (disposed || stopped) return
      const room = first.room
      socket = new LiveProvider({
        url: (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/api/live/socket',
        name: room, document: doc, awareness, flushDelay: firstFlushDelay, maxDelay: 5000,
        token: async () => {
          const grant = first ?? await authorize()
          first = undefined
          // Never submit an old tab's offline changes to a restored page or
          // to a new share, even if it has the same page ID.
          if (grant.room !== room) stop()
          return stopped || disposed ? '' : grant.ticket
        },
        onAuthenticated: presence.authenticated,
        onAuthenticationFailed: reconnect,
        onDisconnect: offline,
        onSynced() {
          if (!connected) lastEdit = -Infinity
          connected = true
          presence.refresh()
          provider.emit('synced', [])
          update({ ready: true, online: true, status: pending ? '同步中' : '已同步' })
        },
        onUnsyncedChanges({ number }) {
          if (number !== 0 || !pending || !connected) return
          pending = false
          update({ dirty: false, status: '已同步' })
        },
        onStateless({ payload }) {
          const { user, version, reason } = JSON.parse(payload)
          if (reason) return stop(reason === 'invalid')
          if (user) {
            identity = user
            presence.refresh()
            participants()
            update({ me: user.name })
          }
          if (Number.isSafeInteger(version)) update({ version })
        },
      })
    }
    void start()
    return () => {
      disposed = true
      clearTimeout(retry)
      presence.destroy()
      awareness.off('change', participants)
      socket?.destroy()
      provider.destroy()
      doc.destroy()
    }
  }, [binding, pageId, token])
  return binding ? { ...state, extensions: binding.extensions } : null
}

function visibleCaret(editor: Editor | null, name: string) {
  if (!editor || editor.isDestroyed) return
  const caret = editor.view.dom.querySelector<HTMLElement>('.live-caret[data-name="' + CSS.escape(name) + '"]')
  return caret?.getClientRects().length ? caret : undefined
}

export function LiveBar({ live, editor }: { live: LiveSession; editor: Editor | null }) {
  const [hint, setHint] = useState('')
  const [target, setTarget] = useState<{id:number; following:boolean}>()
  // Names can be recycled when a visitor leaves. Never transfer a follow
  // session to another client with the same display name.
  const peer = live.online && !live.lost ? live.participants.find(user => user.id === target?.id) : undefined
  useEffect(() => {
    if (!hint) return
    const id = window.setTimeout(() => setHint(''), 2400)
    return () => clearTimeout(id)
  }, [hint])
  function locate(id: number, name: string) {
    const caret = visibleCaret(editor, name)
    if (caret) caret.scrollIntoView({block:'center', inline:'nearest', behavior:'instant'})
    setHint(caret ? '' : name + ' 暂无可见光标')
    setTarget({id, following:false})
  }
  useEffect(() => {
    if (!target) return
    if (!editor || editor.isDestroyed || !peer) { setTarget(undefined); return }
    const frame = editor.view.dom.closest('.ws-document')
    const scroller = frame ?? document
    const position = () => frame ? frame.scrollTop : window.scrollY
    let expected = position()
    let raf = 0
    const stop = () => {
      cancelAnimationFrame(raf)
      setTarget(undefined)
      setHint('')
    }
    const interrupt = (e:Event) => {
      if (e instanceof KeyboardEvent && e.key === 'Tab') return
      if (e.target instanceof Element && e.target.closest('.live-follow') &&
          (e.type === 'pointerdown' || (e instanceof KeyboardEvent && e.key !== 'Escape'))) return
      if (e.type === 'scroll' && expected === position()) return
      stop()
    }
    // The caret plugin dispatches a transaction when awareness changes.
    // Only observe its rendered position. Never change selection or focus.
    function schedule() {
      if (raf || !target?.following) return
      raf = requestAnimationFrame(() => {
        raf = 0
        const caret = visibleCaret(editor, peer!.name)
        if (!caret) return
        const bounds = caret.getBoundingClientRect()
        const viewport = frame?.getBoundingClientRect()
        if (bounds.top < (viewport?.top ?? 0) + 110 ||
            bounds.bottom > (viewport?.bottom ?? innerHeight) - 85 ||
            bounds.left < 0 || bounds.right > innerWidth) {
          caret.scrollIntoView({ block:'center', inline:'nearest', behavior:'instant' })
          expected = position()
        }
      })
    }
    const events = ['keydown', 'pointerdown', 'wheel', 'touchmove', 'beforeinput', 'compositionstart']
    for (const event of events) window.addEventListener(event, interrupt, true)
    scroller.addEventListener('scroll', interrupt)
    editor.on('transaction', schedule)
    schedule()
    return () => {
      cancelAnimationFrame(raf)
      editor.off('transaction', schedule)
      scroller.removeEventListener('scroll', interrupt)
      for (const event of events) window.removeEventListener(event, interrupt, true)
    }
  }, [editor, target, peer])

  return <div className="live-bar" data-saved={live.status === '已同步'}>
    <span role="status">{hint || live.status}</span>
    {live.ready && live.online && live.participants.length > 0 && <>
      <span>{live.participants.length} 人在线</span>
      <div className="live-people" aria-label="正在协作">
        {live.participants.map(({ id, name, color }) => name === live.me
          ? <span key={id} title={name + '（我）'} style={{ background: color }}>我</span>
          : <button key={id} type="button" style={{ background: color }} aria-label={'定位' + name + '的光标'}
              title={'定位或跟随' + name + '的光标'} onMouseDown={e => e.preventDefault()} onClick={() => locate(id,name)}>
              {name.startsWith('作者') ? '作' : name.slice(3)}
            </button>)}
      </div>
      {peer && target && <div className="live-follow" onMouseDown={e => e.preventDefault()}>
        <span>{target.following ? '正在跟随 ' : ''}{peer.name}</span>
        {target.following
          ? <button type="button" onClick={() => setTarget(undefined)}>停止跟随</button>
          : <button type="button" onClick={() => setTarget({...target, following:true})}>跟随光标</button>}
        <button type="button" aria-label="关闭跟随提示" title="退出（Esc）" onClick={() => setTarget(undefined)}>×</button>
      </div>}
    </>}
  </div>
}
