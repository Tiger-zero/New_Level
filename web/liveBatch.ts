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
