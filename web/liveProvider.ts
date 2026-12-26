import { HocuspocusProvider, MessageType, type HocuspocusProviderConfiguration, type onMessageParameters } from '@hocuspocus/provider'
import { messageYjsSyncStep1 } from 'y-protocols/sync'

// Hocuspocus resets its outstanding count to one on reconnect. Replaying
// separately queued offline frames as well would let the first old receipt
// acknowledge all of them. Keep offline edits solely in the existing Y.Doc.
export class LiveProvider extends HocuspocusProvider {
  private receivedVector = false
  private awaitingReceipt = false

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
    super.onClose()
  }

  override documentUpdateHandler(update: Uint8Array, origin: unknown) {
    if (!this.receivedVector || !this.isAuthenticated || origin === this) return
    const delay = this.configuration.flushDelay
    if (!delay || !this.hasUnsyncedChanges || (this.awareness?.getStates().size ?? 0) < 2)
      return super.documentUpdateHandler(update, origin)

    // While another commit is in flight, let the provider merge the next
    // edits. Its fixed timer bounds the wait even when a receipt is delayed.
    // Restore the normal window for independent cursor and heartbeat messages.
    this.configuration.flushDelay = Math.max(delay, 250)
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
    super.flushPendingUpdates()
  }

  override send(...args: Parameters<HocuspocusProvider['send']>) {
    // A scheduled flush may run while the socket is closing, before onClose.
    if (this.configuration.websocketProvider.webSocket?.readyState === WebSocket.OPEN) super.send(...args)
  }
}
