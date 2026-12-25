import { useEffect, useMemo, useState } from 'react'
import type { Editor, Extensions } from '@tiptap/core'
import { Collaboration, isChangeOrigin } from '@tiptap/extension-collaboration'
import CollaborationCaret from '@tiptap/extension-collaboration-caret'
import { HocuspocusProvider } from '@hocuspocus/provider'
import { Doc } from 'yjs'
import { Awareness } from 'y-protocols/awareness'
import { ObservableV2 } from 'lib0/observable'
import { api, HttpError, uuid } from './data'
import { visitor } from './Participation'
import './live.css'

type Participant = { name: string; color: string }
type Ticket = { room: string; ticket: string }
type State = {
  ready: boolean; lost: boolean; dirty: boolean; version: number; status: string
  participants: Participant[]; me?: string
}
export type LiveSession = State & { extensions: Extensions }
const initial: State = {
  ready: false, lost: false, dirty: false, version: 0, status: '正在连接协作服务', participants: [],
}

function createBinding() {
  const doc = new Doc()
  // The editor and its selection binding must survive ticket renewal. Delay
  // both document seeding and UniqueID's initialization until the first sync.
  const provider = Object.assign(new ObservableV2<{ synced: () => void }>(), { awareness: new Awareness(doc) })
  const extensions = [
    Collaboration.configure({ document: doc, field: 'default', provider }),
    CollaborationCaret.configure({
      provider,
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
    let socket: HocuspocusProvider | undefined
    let disposed = false, stopped = false, connected = false, pending = false
    let retry: number | undefined
    let previous = ''
    let identity: Participant | undefined
    setState(initial)
    const update = (change: Partial<State>) => {
      if (!disposed && !stopped) setState(old => ({ ...old, ...change }))
    }
    function stop(invalid = false) {
      update({ ready: false, lost: true, dirty: pending,
        status: invalid ? '修改未被接受，请先下载草稿再重新载入' : '协作权限已变更' })
      stopped = true
      socket?.disconnect()
    }
    function offline() {
      connected = false
      update({ status: pending ? '连接中断，修改尚未同步' : '正在重新连接' })
    }
    function participants() {
      const all = Array.from(awareness.getStates(), ([id, entry]) =>
        id === doc.clientID && identity ? identity : entry.user as Participant)
        .filter(user => user?.name && user.color)
      const key = JSON.stringify(all)
      if (previous === key) return
      previous = key
      update({ participants: all })
    }
    awareness.on('change', participants)
    doc.on('update', (_bytes, _origin, _doc, transaction) => {
      if (!transaction.local || pending) return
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
      socket = new HocuspocusProvider({
        url: (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/api/live/socket',
        name: room, document: doc, awareness, flushDelay: 35, maxDelay: 5000,
        token: async () => {
          const grant = first ?? await authorize()
          first = undefined
          // Never submit an old tab's offline changes to a restored page or
          // to a new share, even if it has the same page ID.
          if (grant.room !== room) stop()
          return stopped || disposed ? '' : grant.ticket
        },
        onAuthenticationFailed: reconnect,
        onDisconnect: offline,
        onSynced() {
          connected = true
          provider.emit('synced', [])
          update({ ready: true, status: pending ? '同步中' : '已同步' })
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
            awareness.setLocalStateField('user', user)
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
      awareness.off('change', participants)
      socket?.destroy()
      provider.destroy()
      doc.destroy()
    }
  }, [binding, pageId, token])
  return binding ? { ...state, extensions: binding.extensions } : null
}

export function LiveBar({ live, editor }: { live: LiveSession; editor: Editor | null }) {
  const [hint, setHint] = useState('')
  useEffect(() => {
    if (!hint) return
    const id = window.setTimeout(() => setHint(''), 2400)
    return () => clearTimeout(id)
  }, [hint])
  function locate(name: string) {
    const caret = editor?.view.dom.querySelector<HTMLElement>('.live-caret[data-name="' + CSS.escape(name) + '"]')
    if (!caret?.getClientRects().length) return setHint(name + ' 暂无可见光标')
    caret.scrollIntoView({ block: 'center', inline: 'nearest' })
    setHint('')
  }
  return <div className="live-bar" data-saved={live.status === '已同步'}>
    <span role="status">{hint || live.status}</span>
    {live.ready && live.participants.length > 0 && <>
      <span>{live.participants.length} 人在线</span>
      <div className="live-people" aria-label="正在协作">
        {live.participants.map(({ name, color }) => name === live.me
          ? <span key={name} title={name + '（我）'} style={{ background: color }}>我</span>
          : <button key={name} type="button" style={{ background: color }} aria-label={'定位' + name + '的光标'}
              title={'定位' + name + '的光标'} onMouseDown={e => e.preventDefault()} onClick={() => locate(name)}>
              {name.startsWith('作者') ? '作' : name.slice(3)}
            </button>)}
      </div>
    </>}
  </div>
}
