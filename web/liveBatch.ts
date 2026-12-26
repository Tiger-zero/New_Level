export const firstFlushDelay = 16
const batchWindow = 35

// Avoid doubling the commit rate during rapid input, even on a connection
// fast enough to acknowledge the last batch between keystrokes.
export function liveFlushDelay(elapsedMs: number, pending: boolean) {
  return pending || elapsedMs <= batchWindow ? batchWindow : firstFlushDelay
}
