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

// The caret plugin schedules an extra editor transaction for every awareness
// change, even when there are no remote decorations. Filter only its local
// change notifications. The provider still publishes selections and heartbeats.
export function caretAwareness(source: Awareness) {
  type Listener = (changes: {removed: number[]}, origin: unknown) => void
  const listeners = new Map<Listener, Listener>()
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
        if (origin !== 'local' || changes.removed.length || hasPeers(source)) listener(changes, origin)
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
