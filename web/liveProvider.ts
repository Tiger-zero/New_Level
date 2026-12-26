import { HocuspocusProvider, MessageType, type HocuspocusProviderConfiguration, type onMessageParameters } from '@hocuspocus/provider'
import { messageYjsSyncStep1 } from 'y-protocols/sync'

// Hocuspocus resets its outstanding count to one on reconnect. Replaying
// separately queued offline frames as well would let the first old receipt
// acknowledge all of them. Keep offline edits solely in the existing Y.Doc.
export class LiveProvider extends HocuspocusProvider {
  private receivedVector = false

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

  override onClose() {
    this.receivedVector = false
    super.onClose()
  }

  override documentUpdateHandler(update: Uint8Array, origin: unknown) {
    if (this.receivedVector && this.isAuthenticated) super.documentUpdateHandler(update, origin)
  }

  override send(...args: Parameters<HocuspocusProvider['send']>) {
    // A scheduled flush may run while the socket is closing, before onClose.
    if (this.configuration.websocketProvider.webSocket?.readyState === WebSocket.OPEN) super.send(...args)
  }
}
