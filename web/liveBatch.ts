import type { Awareness } from 'y-protocols/awareness'

export const firstFlushDelay = 16
const batchWindow = 35

// Hocuspocus measures a fixed window from the first buffered update. Only
// extend it during a typing burst in a solo room. A new peer flushes it early.
export function liveFlushDelay(elapsedMs: number, pending: boolean, solo = false) {
  if (solo && elapsedMs <= 150) return 100
  return pending || elapsedMs <= batchWindow ? batchWindow : firstFlushDelay
}

export function hasPeers(awareness: Awareness) {
  const states = awareness.getStates()
  return states.size > (states.has(awareness.clientID) ? 1 : 0)
}

export type Participant = { name: string; color: string }

// Hocuspocus removes local awareness on pagehide. A cached page can resume
// with the same editor and socket, but setLocalStateField ignores null.
// Rejoin with only the assigned identity. The cursor plugin publishes its
// current selection when the editor has focus, never the pre-hide selection.
export function watchPresence(scope: Window, awareness: Awareness, currentUser: () => Participant | undefined) {
  const refresh = () => {
    const user = currentUser()
    if (!user) return
    const local = awareness.getLocalState()
    if (local?.user !== user) awareness.setLocalState({ ...local, user })
  }
  const show = (event: PageTransitionEvent) => { if (event.persisted) refresh() }
  scope.addEventListener('pageshow', show)
  scope.addEventListener('focus', refresh)
  return {
    refresh,
    // Disconnect removed remote states but left their clocks. The server
    // sends a fresh roster immediately after authentication. An idle peer
    // still has the same clock and Yjs would ignore it until its heartbeat.
    // Keep our own clock (even after pagehide) and all active peers.
    authenticated() {
      const states = awareness.getStates()
      for (const id of awareness.meta.keys()) {
        if (id !== awareness.clientID && !states.has(id)) awareness.meta.delete(id)
      }
    },
    destroy() {
      scope.removeEventListener('pageshow', show)
      scope.removeEventListener('focus', refresh)
    },
  }
}

// A local edit can move or clear remote decorations. Keep y-tiptap's refresh
// whenever it has a peer cursor to resolve, even if that peer hasn't moved.
// Only filter the view's change listener, never outbound updates or heartbeats.
export function caretAwareness(source: Awareness) {
  type Listener = (changes: {added: number[]; updated: number[]; removed: number[]}, origin: unknown) => void
  const listeners = new Map<Listener, Listener>()
  function hasRemoteCursor() {
    if (!hasPeers(source)) return false
    for (const [id, state] of source.getStates())
      if (id !== source.clientID && state.cursor != null) return true
    return false
  }
  return {
    states: source.states,
    getStates: source.getStates.bind(source),
    getLocalState: source.getLocalState.bind(source),
    setLocalState: source.setLocalState.bind(source),
    setLocalStateField: source.setLocalStateField.bind(source),
    on(event: string, listener: Listener) {
      if (event !== 'change') return source.on(event, listener)
      if (listeners.has(listener)) return
      const filtered: Listener = (changes, origin) => {
        const {added, updated, removed} = changes
        if (origin === 'local' && !added.length && !removed.length &&
            updated.length === 1 && updated[0] === source.clientID && !hasRemoteCursor()) return
        listener(changes, origin)
      }
      listeners.set(listener, filtered)
      source.on(event, filtered)
    },
    off(event: string, listener: Listener) {
      if (event !== 'change') return source.off(event, listener)
      const filtered = listeners.get(listener)
      if (filtered) source.off(event, filtered)
      listeners.delete(listener)
    },
  }
}
