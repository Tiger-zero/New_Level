import { HocuspocusProvider, MessageType, type HocuspocusProviderConfiguration, type onMessageParameters } from '@hocuspocus/provider'
import { messageYjsSyncStep1 } from 'y-protocols/sync'

// Require evidence of continuous editing. A single short gap can also
// occur when the writer pauses for each save confirmation.
const quickGap = 90
const burstGap = 130
const minBatchSpan = 60
const burstWindow = 100

// Hocuspocus resets its outstanding count to one on reconnect. Replaying
// separately queued offline frames as well would let the first old receipt
// acknowledge all of them. Keep offline edits solely in the existing Y.Doc.
export class LiveProvider extends HocuspocusProvider {
  private receivedVector = false
  private awaitingReceipt = false
  private quickGaps = 0
  private peerBurst = false
  private batchSpan?: number

  constructor(options: HocuspocusProviderConfiguration) {
    super(options)
    // The provider emits a separate reader before applying this frame. Its
    // synchronous Step2 reply includes every edit made up to this Step1.
    this.on('message', ({message}: onMessageParameters) => {
      if (this.receivedVector || !this.isAuthenticated) return
      message.readVarString() // room
      if (message.readVarUint() === MessageType.Sync && message.readVarUint() === messageYjsSyncStep1)
        this.receivedVector = true
    })
  }

  resetPeerPace() {
    this.quickGaps = 0
    this.peerBurst = false
    this.batchSpan = undefined
  }

  // The application's Y.Doc listener runs before the provider accounts for
  // this edit. Pending here means an earlier local edit still needs a receipt.
  preparePeerEdit(elapsed: number, pending: boolean) {
    this.quickGaps = elapsed <= quickGap ? this.quickGaps + 1 : 0
    this.peerBurst = elapsed <= burstGap && (pending || this.peerBurst || this.quickGaps >= 3)
    if (!pending) {
      this.batchSpan = this.peerBurst ? 0 : undefined
      if (!this.peerBurst) this.flushPeerEdit()
    } else if (this.batchSpan !== undefined) {
      // This window started with no commit in flight. Release a merged
      // update early to leave time for its reply before the next key.
      // Very fast edits still share a batch, even across multiple events.
      this.batchSpan += elapsed
      if (this.batchSpan >= minBatchSpan) this.flushPeerEdit()
    }
  }

  // Called by the earlier Y.Doc listener for the first isolated edit with
  // another participant. Wait until Hocuspocus has counted and buffered it.
  // Never carry a scheduled flush across a lost connection or handshake.
  flushPeerEdit() {
    const connection = this.configuration.websocketProvider.webSocket
    if (!this.receivedVector || !this.isAuthenticated || connection?.readyState !== WebSocket.OPEN) return
    queueMicrotask(() => {
      if (this.receivedVector && this.isAuthenticated && connection.readyState === WebSocket.OPEN &&
          connection === this.configuration.websocketProvider.webSocket) this.flushPendingUpdates()
    })
  }

  override onClose() {
    this.receivedVector = false
    this.awaitingReceipt = false
    this.resetPeerPace()
    super.onClose()
  }

  override documentUpdateHandler(update: Uint8Array, origin: unknown) {
    if (!this.receivedVector || !this.isAuthenticated || origin === this) return
    const delay = this.configuration.flushDelay
    const pending = this.hasUnsyncedChanges
    if (!delay || (!pending && !this.peerBurst) || (this.awareness?.getStates().size ?? 0) < 2)
      return super.documentUpdateHandler(update, origin)

    // Even if a fast server already acknowledged the previous batch, keep
    // a short fixed window during a burst. With a commit still in flight
    // retain the existing receipt-or-deadline rule. Neither case restarts
    // an existing timer or changes the delay for standalone cursor updates.
    this.configuration.flushDelay = Math.max(delay, pending ? 250 : burstWindow)
    try {
      super.documentUpdateHandler(update, origin)
      this.awaitingReceipt = this.unsyncedChanges > 1
    } finally {
      this.configuration.flushDelay = delay
    }
  }

  override decrementUnsyncedChanges() {
    super.decrementUnsyncedChanges()
    // The buffered batch itself counts as one outstanding update. Flush as
    // soon as it is the only one left, without manufacturing a receipt.
    if (this.awaitingReceipt && this.unsyncedChanges === 1) this.flushPendingUpdates()
  }

  override flushPendingUpdates() {
    this.awaitingReceipt = false
    this.batchSpan = undefined
    super.flushPendingUpdates()
  }

  override send(...args: Parameters<HocuspocusProvider['send']>) {
    // A scheduled flush may run while the socket is closing, before onClose.
    if (this.configuration.websocketProvider.webSocket?.readyState === WebSocket.OPEN) super.send(...args)
  }
}
