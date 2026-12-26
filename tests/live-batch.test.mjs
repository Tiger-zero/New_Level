import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate, removeAwarenessStates } from 'y-protocols/awareness'
import { caretAwareness, hasPeers, liveFlushDelay } from '../web/liveBatch.ts'
import { HocuspocusProviderWebsocket, MessageType } from '@hocuspocus/provider'
import { Doc } from 'yjs'
import { createEncoder, toUint8Array, writeVarString, writeVarUint } from 'lib0/encoding'
import { createDecoder, readVarString, readVarUint } from 'lib0/decoding'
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
    peer.setLocalStateField('user', {name:'访客'})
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

test('a slow peer commit coalesces edits until its receipt or the deadline, without delaying page hide', t=>{
  const transport = new HocuspocusProviderWebsocket({url:'ws://localhost', autoConnect:false})
  const socket = new LiveProvider({name:'room', websocketProvider:transport, flushDelay:35})
  const remote = new Doc(), peer = new Awareness(remote)
  const sent = []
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
    peer.setLocalStateField('user', {name:'访客'})
    applyAwarenessUpdate(socket.awareness, encodeAwarenessUpdate(peer, [peer.clientID]), socket)
    assert(hasPeers(socket.awareness))
    socket.flushPendingUpdates()
    sent.length = 0
    t.mock.timers.enable({apis:['setTimeout']})
    const text = socket.document.getText('body')
    const type = c => text.insert(text.length,c)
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
  } finally {
    t.mock.timers.reset()
    transport.webSocket = null
    socket.destroy()
    socket.document.destroy()
    remote.destroy()
    transport.destroy()
  }
})
