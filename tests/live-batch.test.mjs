import { test } from 'node:test'
import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate, removeAwarenessStates } from 'y-protocols/awareness'
import { caretAwareness, hasPeers, liveFlushDelay, watchPresence } from '../web/liveBatch.ts'
import { HocuspocusProviderWebsocket, MessageType } from '@hocuspocus/provider'
import { Doc } from 'yjs'
import { createEncoder, toUint8Array, writeVarString, writeVarUint } from 'lib0/encoding'
import { createDecoder, readVarString, readVarUint, readVarUint8Array } from 'lib0/decoding'
import { readSyncMessage, writeSyncStep1 } from 'y-protocols/sync'
import { LiveProvider } from '../web/liveProvider.ts'

test('isolated edits use the short window but fast input or a pending batch keeps 35 ms', () => {
  assert.equal(liveFlushDelay(Infinity, false), 16)
  for (const gap of [0, 8, 16, 24, 34.9, 35]) assert.equal(liveFlushDelay(gap, false), 35)
  assert.equal(liveFlushDelay(35.1, false), 16)
  assert.equal(liveFlushDelay(100, true), 35)
  assert.equal(liveFlushDelay(100, false), 16)
})

test('offline batches replay in one handshake, without early acknowledgement or stale frames', () => {
  const transport = new HocuspocusProviderWebsocket({url: 'ws://localhost', autoConnect: false})
  const remote = new Doc()
  const socket = new LiveProvider({name:'room', websocketProvider:transport, awareness:null, flushDelay:35})
  const sent = []
  transport.send = bytes => sent.push(bytes)
  socket.attach()
  try {
    const text = socket.document.getText('body')
    for (const char of '离线一二三') {
      text.insert(text.length, char)
      socket.flushPendingUpdates()
    }
    assert.equal(socket.unsyncedChanges, 0)
    assert.equal(sent.length, 0)
    transport.webSocket = {readyState:WebSocket.OPEN}
    socket.startSync()
    socket.authenticatedHandler('read-write')
    text.insert(text.length, '四')
    socket.flushPendingUpdates()
    assert.equal(sent.length, 1)
    assert.equal(socket.unsyncedChanges, 1)
    const encoder = createEncoder()
    writeVarString(encoder, 'room')
    writeVarUint(encoder, MessageType.Sync)
    writeSyncStep1(encoder, remote)
    socket.onMessage({data:toUint8Array(encoder)})
    assert.equal(sent.length, 2)
    const step2 = createDecoder(sent.at(-1))
    assert.equal(readVarString(step2), 'room')
    assert.equal(readVarUint(step2), MessageType.Sync)
    readSyncMessage(step2, createEncoder(), remote, socket)
    assert.equal(remote.getText('body').toString(), '离线一二三四')
    text.insert(text.length, '五')
    assert.equal(socket.unsyncedChanges, 2)
    socket.decrementUnsyncedChanges()
    assert.equal(socket.hasUnsyncedChanges, true)
    transport.webSocket.readyState = WebSocket.CLOSING
    socket.flushPendingUpdates()
    assert.equal(sent.length, 2)
    socket.onClose()
  } finally {
    transport.webSocket = null
    socket.destroy()
    socket.document.destroy()
    remote.destroy()
    transport.destroy()
  }
})

test('only continuous solo editing uses a longer fixed outgoing window', () => {
  assert.equal(liveFlushDelay(Infinity, false, true), 16)
  assert.equal(liveFlushDelay(151, false, true), 16)
  for (const elapsed of [1, 30, 62, 130, 150]) {
    assert.equal(liveFlushDelay(elapsed, true, true), 100)
    assert.equal(liveFlushDelay(elapsed, false, true), 100)
    assert.ok(liveFlushDelay(elapsed, false, false) <= 35)
  }
})

test('solo cursor redraws are skipped without suppressing outbound presence or peer removal', () => {
  const local = new Awareness(new Doc()), peer = new Awareness(new Doc())
  const view = caretAwareness(local)
  let redraws = 0, updates = 0
  const redraw = () => redraws++
  const update = () => updates++
  try {
    view.on('change', redraw)
    view.on('update', update)
    view.setLocalStateField('cursor', 1)
    assert.equal(hasPeers(local), false)
    assert.equal(updates, 1)
    assert.equal(redraws, 0)
    const position = {tname:'default', assoc:-1}
    peer.setLocalState({user:{name:'访客'}, cursor:{anchor:position, head:position}})
    applyAwarenessUpdate(local, encodeAwarenessUpdate(peer, [peer.clientID]), 'remote')
    assert.ok(hasPeers(local))
    assert.equal(redraws, 1)
    view.setLocalState({...view.getLocalState(), cursor:2})
    assert.equal(redraws, 2)
    removeAwarenessStates(local, [peer.clientID], 'local')
    assert.equal(redraws, 3)
    assert.equal(hasPeers(local), false)
    view.setLocalStateField('cursor', 3)
    assert.equal(redraws, 3)
    assert.equal(updates, 5)
    view.off('change', redraw)
    view.off('update', update)
    peer.setLocalStateField('cursor', 1)
    applyAwarenessUpdate(local, encodeAwarenessUpdate(peer, [peer.clientID]), 'remote')
    assert.equal(updates, 5)
    assert.equal(redraws, 3)
  } finally {
    local.doc.destroy()
    peer.doc.destroy()
  }
})

test('online peers without a cursor skip local redraws until any peer focuses', () => {
  const local = new Awareness(new Doc()), idle = new Awareness(new Doc()), peer = new Awareness(new Doc())
  const view = caretAwareness(local)
  const position = {tname:'default', assoc:-1}
  const cursor = {anchor:position, head:position}
  const receive = other => applyAwarenessUpdate(local, encodeAwarenessUpdate(other, [other.clientID]), 'remote')
  let redraws = 0, sent = 0
  try {
    view.on('change', () => redraws++)
    local.on('update', (_, origin) => { if (origin === 'local') sent++ })
    idle.setLocalState({user:{name:'访客 1'}})
    peer.setLocalState({user:{name:'访客 2'}, cursor:null})
    receive(idle)
    receive(peer)
    assert.ok(hasPeers(local))
    assert.equal(redraws, 2)
    view.setLocalStateField('cursor', cursor)
    local.setLocalState(local.getLocalState()) // heartbeat
    assert.equal(redraws, 2)
    assert.equal(sent, 2)

    peer.setLocalStateField('cursor', cursor)
    receive(peer)
    assert.equal(redraws, 3)
    view.setLocalStateField('cursor', null)
    assert.equal(redraws, 4)
    peer.setLocalStateField('cursor', null)
    receive(peer)
    assert.equal(redraws, 5)
    view.setLocalStateField('cursor', cursor)
    assert.equal(redraws, 5)
    assert.equal(sent, 4)
  } finally {
    local.doc.destroy()
    idle.doc.destroy()
    peer.doc.destroy()
  }
})

test('peer edits flush after buffering and wait for acknowledgement on the same connection', async ()=>{
  const transport = new HocuspocusProviderWebsocket({url:'ws://localhost', autoConnect:false})
  const socket = new LiveProvider({name:'room', websocketProvider:transport, awareness:null, flushDelay:1000})
  const remote = new Doc(), sent = []
  transport.send = bytes => sent.push(bytes)
  socket.attach()
  try {
    transport.webSocket = {readyState:WebSocket.OPEN}
    socket.startSync()
    socket.authenticatedHandler('read-write')
    const encoder = createEncoder()
    writeVarString(encoder, 'room')
    writeVarUint(encoder, MessageType.Sync)
    writeSyncStep1(encoder, remote)
    socket.onMessage({data:toUint8Array(encoder)})
    socket.decrementUnsyncedChanges()
    sent.length = 0
    const text = socket.document.getText('body')
    socket.flushPeerEdit()
    text.insert(0,'甲')
    text.insert(1,'乙')
    assert.equal(sent.length, 0)
    assert.equal(socket.unsyncedChanges, 1)
    await Promise.resolve()
    assert.equal(sent.length, 1)
    assert.equal(socket.unsyncedChanges, 1)
    const message = createDecoder(sent[0])
    assert.equal(readVarString(message),'room')
    assert.equal(readVarUint(message),MessageType.Sync)
    readSyncMessage(message, createEncoder(), remote, socket)
    assert.equal(remote.getText('body').toString(), '甲乙')
    socket.decrementUnsyncedChanges()
    assert.equal(socket.hasUnsyncedChanges, false)
    socket.flushPeerEdit()
    text.insert(2,'丙')
    transport.webSocket = {readyState:WebSocket.OPEN}
    await Promise.resolve()
    assert.equal(sent.length, 1)
    assert.equal(socket.hasUnsyncedChanges, true)
    socket.onClose()
  } finally {
    transport.webSocket = null
    socket.destroy()
    socket.document.destroy()
    remote.destroy()
    transport.destroy()
  }
})

function peerRoom(t) {
  const transport = new HocuspocusProviderWebsocket({url:'ws://localhost', autoConnect:false})
  const socket = new LiveProvider({name:'room', websocketProvider:transport, flushDelay:35})
  const remote = new Doc(), peer = new Awareness(remote)
  const sent = []
  transport.send = bytes => sent.push(bytes)
  socket.attach()
  t.after(() => {
    t.mock.timers.reset()
    transport.webSocket = null
    socket.destroy()
    socket.document.destroy()
    remote.destroy()
    transport.destroy()
  })
  transport.webSocket = {readyState:WebSocket.OPEN}
  socket.startSync()
  socket.authenticatedHandler('read-write')
  const encoder = createEncoder()
  writeVarString(encoder, 'room')
  writeVarUint(encoder, MessageType.Sync)
  writeSyncStep1(encoder, remote)
  socket.onMessage({data:toUint8Array(encoder)})
  socket.decrementUnsyncedChanges()
  peer.setLocalStateField('user', {name:'访客'})
  applyAwarenessUpdate(socket.awareness, encodeAwarenessUpdate(peer, [peer.clientID]), socket)
  assert(hasPeers(socket.awareness))
  socket.flushPendingUpdates()
  sent.length = 0
  t.mock.timers.enable({apis:['setTimeout']})
  const text = socket.document.getText('body')
  const type = c => text.insert(text.length,c)
  async function edit(char, elapsed) {
    const pending = socket.hasUnsyncedChanges
    socket.configuration.flushDelay = liveFlushDelay(elapsed, pending)
    socket.preparePeerEdit(elapsed, pending)
    type(char)
    await Promise.resolve()
  }
  return {socket, remote, peer, sent, type, edit}
}

test('a cached editor rejoins once without replaying its old selection or editing the document', t => {
  const {socket, peer, sent} = peerRoom(t)
  const user = {name:'作者', color:'#1466bc'}
  const scope = new EventTarget()
  const local = socket.awareness
  const view = caretAwareness(local)
  const presence = watchPresence(scope, local, () => user)
  t.after(() => presence.destroy())
  const receive = () => {
    socket.flushPendingUpdates()
    assert.equal(sent.length, 1)
    const msg = createDecoder(sent.shift())
    assert.equal(readVarString(msg), 'room')
    assert.equal(readVarUint(msg), MessageType.Awareness)
    applyAwarenessUpdate(peer, readVarUint8Array(msg), 'remote')
    return peer.getStates().get(local.clientID)
  }
  const old = {anchor:{tname:'default', assoc:0}, head:{tname:'default', assoc:0}}
  view.setLocalState({user, cursor:old, lastSelection:{default:old}})
  assert.deepEqual(receive().cursor,old)
  socket.pageHide()
  assert.equal(receive(), undefined)
  scope.dispatchEvent(Object.assign(new Event('pageshow'), {persisted:false}))
  assert.equal(view.getLocalState(), null)
  scope.dispatchEvent(Object.assign(new Event('pageshow'), {persisted:true}))
  assert.deepEqual(receive(),{user})
  // The caret plugin can now publish a new selection on focus. Duplicate
  // pageshow/focus notifications must neither clear it nor resend it.
  const cursor = {anchor:{tname:'default', assoc:-1}, head:{tname:'default', assoc:-1}}
  view.setLocalStateField('cursor',cursor)
  assert.deepEqual(receive(),{user,cursor})
  scope.dispatchEvent(Object.assign(new Event('pageshow'), {persisted:true}))
  scope.dispatchEvent(new Event('focus'))
  socket.flushPendingUpdates()
  assert.equal(sent.length,0)
  assert.equal(view.getLocalState().cursor,cursor)
  assert.equal(socket.hasUnsyncedChanges,false)
})

test('focus and reconnect wait for a current identity and never rejoin after loss or unmount', t => {
  const {socket, sent} = peerRoom(t)
  const scope = new EventTarget()
  const local = socket.awareness
  let identity
  const presence = watchPresence(scope, local, () => identity)
  socket.pageHide()
  sent.length = 0
  scope.dispatchEvent(Object.assign(new Event('pageshow'), {persisted:true}))
  scope.dispatchEvent(new Event('focus'))
  assert.equal(local.getLocalState(),null)
  identity = {name:'访客 3', color:'#7b48bf'}
  presence.refresh()
  assert.deepEqual(local.getLocalState(),{user:identity})
  socket.pageHide()
  scope.dispatchEvent(new Event('focus'))
  assert.deepEqual(local.getLocalState(),{user:identity})
  socket.pageHide()
  identity = undefined // the session is no longer authorized
  sent.length = 0
  scope.dispatchEvent(Object.assign(new Event('pageshow'), {persisted:true}))
  scope.dispatchEvent(new Event('focus'))
  presence.refresh()
  assert.equal(local.getLocalState(),null)
  for (const event of ['pageshow','focus']) assert.equal(getEventListeners(scope,event).length,1)
  presence.destroy()
  for (const event of ['pageshow','focus']) assert.equal(getEventListeners(scope,event).length,0)
  socket.flushPendingUpdates()
  assert.equal(sent.length,0)
})

test('the first authenticated roster restores idle peers without waiting for another heartbeat', t => {
  const {socket, peer, sent} = peerRoom(t)
  const local = socket.awareness
  const presence = watchPresence(new EventTarget(), local, () => undefined)
  t.after(() => presence.destroy())
  socket.on('authenticated', presence.authenticated)
  const snapshot = encodeAwarenessUpdate(peer, [peer.clientID])
  socket.pageHide()
  const localClock = local.meta.get(local.clientID).clock
  sent.length = 0
  socket.onClose()
  assert.equal(hasPeers(local),false)
  socket.authenticatedHandler('read-write')
  applyAwarenessUpdate(local, snapshot, socket)
  assert.deepEqual(local.getStates().get(peer.clientID),peer.getLocalState())
  assert.equal(local.getLocalState(),null)
  assert.equal(local.meta.get(local.clientID).clock,localClock)
  const peerClock = local.meta.get(peer.clientID).clock
  socket.authenticatedHandler('read-write')
  assert.equal(local.meta.get(peer.clientID).clock,peerClock)
  socket.flushPendingUpdates()
  assert.equal(sent.length,0)
})

test('a slow peer commit coalesces edits until its receipt or the deadline, without delaying page hide', t=>{
  const {socket, remote, sent, type} = peerRoom(t)
  type('一')
  t.mock.timers.tick(35)
  assert.equal(sent.length,1)
  type('二')
  t.mock.timers.tick(80)
  type('三')
  t.mock.timers.tick(80)
  assert.equal(sent.length,1)
  assert.equal(socket.unsyncedChanges,2)
  assert.equal(socket.configuration.flushDelay,35)
  socket.decrementUnsyncedChanges()
  assert.equal(sent.length,2)
  assert.equal(socket.unsyncedChanges,1)
  type('四')
  t.mock.timers.tick(249)
  assert.equal(sent.length,2)
  t.mock.timers.tick(1)
  assert.equal(sent.length,3)
  type('五')
  socket.pageHide()
  assert.equal(socket.unsyncedChanges,3)
  for (const bytes of sent) {
    const msg = createDecoder(bytes)
    assert.equal(readVarString(msg),'room')
    if (readVarUint(msg) === MessageType.Sync) readSyncMessage(msg,createEncoder(),remote,socket)
  }
  assert.equal(remote.getText('body').toString(),'一二三四五')
  for (let i=0;i<3;i++) socket.decrementUnsyncedChanges()
  assert.equal(socket.hasUnsyncedChanges,false)
})

test('fast receipts keep isolated edits immediate, then release a merged burst before its deadline', async t => {
  const {socket, remote, sent, edit} = peerRoom(t)
  const tick = ms => t.mock.timers.tick(ms)
  for (const [i,c] of Array.from('甲乙丙').entries()) {
    await edit(c, i === 0 ? Infinity : 80)
    assert.equal(sent.length, i + 1)
    tick(40)
    socket.decrementUnsyncedChanges()
    tick(40)
  }
  await edit('丁', 80)
  assert.equal(socket.configuration.flushDelay, 16)
  assert.equal(socket.unsyncedChanges, 1)
  tick(80)
  assert.equal(sent.length, 3)
  await edit('戊', 80)
  assert.equal(sent.length, 4)
  assert.equal(socket.unsyncedChanges, 1)
  socket.decrementUnsyncedChanges()
  assert.equal(socket.hasUnsyncedChanges, false)
  tick(160)
  await edit('己', 180)
  assert.equal(sent.length, 5)
  for (const frame of sent) {
    const msg = createDecoder(frame)
    assert.equal(readVarString(msg), 'room')
    assert.equal(readVarUint(msg), MessageType.Sync)
    readSyncMessage(msg, createEncoder(), remote, socket)
  }
  assert.equal(remote.getText('body').toString(), '甲乙丙丁戊己')
})

test('very fast edits stay together and the last incomplete batch has a fixed 100 ms deadline', async t => {
  const {socket, sent, edit} = peerRoom(t)
  const tick = ms => t.mock.timers.tick(ms)
  await edit('甲', Infinity)
  tick(50)
  await edit('乙', 50)
  socket.decrementUnsyncedChanges()
  socket.decrementUnsyncedChanges()
  assert.equal(sent.length, 2)
  tick(40)
  await edit('丙', 40)
  for (const c of '丁戊') {
    tick(20)
    await edit(c, 20)
  }
  assert.equal(sent.length, 2)
  tick(20)
  await edit('己', 20)
  assert.equal(sent.length, 3)
  socket.decrementUnsyncedChanges()
  tick(60)
  await edit('庚', 60)
  tick(40)
  await edit('辛', 40)
  tick(59)
  assert.equal(sent.length, 3)
  assert.equal(socket.unsyncedChanges, 1)
  tick(1)
  assert.equal(sent.length, 4)
  assert.equal(socket.hasUnsyncedChanges, true)
  socket.decrementUnsyncedChanges()
  tick(500)
  assert.equal(sent.length, 4)
  assert.equal(socket.hasUnsyncedChanges, false)
})

test('overlap starts batching but never holds a receipt, cursor deadline, explicit flush or disconnect', async t => {
  const {socket, sent, edit} = peerRoom(t)
  const tick = ms => t.mock.timers.tick(ms)
  await edit('甲', Infinity)
  tick(80)
  await edit('乙', 80)
  assert.equal(sent.length, 1)
  assert.equal(socket.unsyncedChanges, 2)
  socket.decrementUnsyncedChanges()
  assert.equal(sent.length, 2)
  assert.equal(socket.unsyncedChanges, 1)
  socket.decrementUnsyncedChanges()
  tick(80)
  await edit('丙', 80)
  assert.equal(sent.length, 2)
  socket.flushPendingUpdates()
  assert.equal(sent.length, 3)
  socket.decrementUnsyncedChanges()
  tick(80)
  socket.awareness.setLocalStateField('cursor', null)
  await edit('丁', 80)
  tick(16)
  assert.equal(sent.length, 5) // document followed by local presence
  assert.equal(socket.unsyncedChanges, 1)
  socket.decrementUnsyncedChanges()
  socket.resetPeerPace()
  await edit('戊', 80)
  assert.equal(sent.length, 6)
  await edit('己', 80)
  assert.equal(socket.unsyncedChanges, 2)
  socket.onClose()
  tick(500)
  assert.equal(sent.length, 6)
  assert.equal(socket.document.getText('body').toString(), '甲乙丙丁戊己')
})
