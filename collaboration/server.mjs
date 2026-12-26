import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { gzip } from 'node:zlib'
import { timingSafeEqual } from 'node:crypto'
import { MessageType, Server } from '@hocuspocus/server'
import { createDecoder, readVarString, readVarUint } from 'lib0/decoding'
import { Candidates, initialState, limit, prepareUpdate, safeCursor } from './document.mjs'

const secret = process.env.COLLAB_SECRET ?? ''
if (Buffer.byteLength(secret) < 32 || secret.trim() !== secret || /[\r\n]/.test(secret)) {
  throw new Error('Set COLLAB_SECRET to a random key of at least 32 bytes')
}
const endpoint = new URL('/api/live/internal', process.env.APP_URL || 'http://app:8080')
const authorization = 'Bearer ' + secret
const colors = ['#1466bc', '#b84b22', '#7b48bf', '#00836b', '#ba3470', '#806313', '#405ac0', '#257984']
const rooms = new WeakMap()
const candidates = new Candidates()

const compress = promisify(gzip)
const profiling = process.env.THINKFLOW_LIVE_PROFILE === '1'
let profileID = 0

function report(profile, result) {
  const ms = n => Math.round(n * 1000) / 1000
  // Never serialize the response, context, or a client-supplied identifier.
  const go = {}
  for (const key of ['decode', 'queue', 'authorize', 'validate', 'index', 'write', 'commit', 'total']) {
    const value = result.timing?.[key]
    if (Number.isFinite(value) && value >= 0) go[key] = ms(value)
  }
  console.log('TF_PROFILE ' + JSON.stringify({
    id: ++profileID, seq: result.seq, mode: profile.mode, queue: ms(profile.queue),
    prepare: ms(profile.prepare), pack: ms(profile.pack), request: ms(profile.request),
    total: ms(performance.now() - profile.start), bytes: profile.bytes, go,
  }))
}

function binaryBody(metadata, state) {
  const json = JSON.stringify(metadata)
  const length = Buffer.byteLength(json)
  const body = Buffer.alloc(4 + length + state.byteLength)
  body.writeUInt32BE(length)
  body.write(json, 4, length, 'utf8')
  body.set(state, 4 + length)
  return body
}

async function call(action, context, data, profile) {
  const start = profile && performance.now()
  const binary = action === 'commit' && context.binaryCommit
  const headers = { Authorization: authorization,
    'Content-Type': binary ? 'application/vnd.thinkflow.commit' : 'application/json' }
  const { state, ...fields } = data ?? {}
  const metadata = { action, room: context.room, ticket: context.ticket, ...fields }
  if (!binary && state) metadata.state = Buffer.from(state).toString('base64')
  let body = binary ? binaryBody(metadata, state) : JSON.stringify(metadata)
  // The binary service hop is normally local. Avoid gzip latency for
  // ordinary snapshots while keeping the legacy JSON compression threshold.
  const threshold = binary ? 4 * 1024 * 1024 : 256 * 1024
  if (context.gzip && action === 'commit' && Buffer.byteLength(body) >= threshold) {
    body = await compress(body, { level: 1 })
    headers['Content-Encoding'] = 'gzip'
  }
  const sent = profile && performance.now()
  if (profile) {
    headers['X-Thinkflow-Profile'] = '1'
    profile.pack += sent - start
    profile.bytes += Buffer.byteLength(body)
  }
  const res = await fetch(endpoint, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
    headers, body,
  })
  if (!res.ok) {
    await res.body?.cancel()
    throw Object.assign(new Error('Collaboration request failed'), { status: res.status })
  }
  const result = await res.json()
  if (profile) profile.request += performance.now() - sent
  return result
}

function stop(connection, reason) {
  connection.sendStateless(JSON.stringify({ reason }))
  connection.close()
}

function invalidate(document, retry = false) {
  if (!document) return
  const room = rooms.get(document)
  room.closed = true
  candidates.discard(room)
  clearTimeout(room.timer)
  for (const connection of document.getConnections()) {
    if (retry) connection.webSocket.close(1012, 'Reload document')
    else stop(connection, 'expired')
  }
}

// A room's lock spans the Go compare-and-set *and* the subsequent Hocuspocus
// apply/ack. Two sockets must never validate against the same previous state.
async function acquire(room) {
  const previous = room.queue
  let release
  room.queue = new Promise(resolve => { release = resolve })
  await previous
  return release
}

async function checkpoint(document, context) {
  const room = rooms.get(document)
  const release = await acquire(room)
  try {
    if (!room.since || room.closed) return
    const result = await call('checkpoint', context, { seq: room.seq })
    room.since = 0
    clearTimeout(room.timer)
    room.version = result.version
    document.broadcastStateless(JSON.stringify({ version: result.version }))
  } catch (error) {
    // The edits are durable. A subsequent check or the next join can retry
    // history compaction even after loss of the last socket.
    candidates.discard(room)
    if (error.status === 409) invalidate(document, true)
  } finally {
    release()
  }
}

function schedule(document, context) {
  const room = rooms.get(document)
  room.since ||= Date.now()
  clearTimeout(room.timer)
  room.timer = setTimeout(() => checkpoint(document, context), Math.min(1500, room.since + 20000 - Date.now()))
}

async function verify(connection) {
  const { document, context } = connection
  const room = rooms.get(document)
  if (context.checking || room.closed) return
  context.checking = true
  try {
    const result = await call('check', context)
    if (result.seq > room.seq) {
      const release = await acquire(room)
      try {
        if (result.seq > room.seq) invalidate(document, true)
      } finally { release() }
    }
    if (room.since && Date.now() - room.since > 20000) await checkpoint(document, context)
  } catch (error) {
    candidates.discard(room)
    if (error.status === 403 || error.status === 404) stop(connection, 'expired')
    else connection.webSocket.close(1012, 'Reconnect')
  } finally {
    context.checking = false
  }
}

export const server = new Server({
  port: 1234, address: process.env.BIND_HOST || '0.0.0.0', quiet: true,
  websocketOptions: { maxPayload: limit + 1024, perMessageDeflate: false },
  authenticationTimeout: 10000, maxPendingDocuments: 1, maxUnauthenticatedQueueSize: 65536,
  async onRequest({ request, response, instance }) {
    let status = 404
    if (request.url === '/health' && request.method === 'GET') status = 200
    if (request.url === '/invalidate' && request.method === 'POST') {
      status = 403
      const header = Buffer.from(request.headers.authorization || '')
      if (header.length === Buffer.byteLength(authorization) && timingSafeEqual(header, Buffer.from(authorization))) {
        try {
          let body = ''
          for await (const chunk of request) {
            body += chunk
            if (body.length > 256) throw new Error('Invalid request')
          }
          invalidate(instance.documents.get(JSON.parse(body).room))
          status = 204
        } catch { status = 400 }
      }
    }
    response.writeHead(status, { 'Cache-Control': 'no-store' }).end()
    // Hocuspocus uses an empty rejection to suppress its default response.
    throw null
  },
  async onAuthenticate({ token, documentName: room }) {
    if (!/^[\da-f-]{36}:[\da-f-]{36}$/.test(room) || !/^[\w-]{43}$/.test(token)) throw new Error('Invalid ticket')
    const join = await call('join', { room, ticket: token }, { stateOnly: true })
    return { room, ticket: join.permit, guest: join.guest, gzip: join.gzip,
      binaryCommit: join.binaryCommit === true, join }
  },
  async onLoadDocument({ document, context }) {
    const { seq, version } = context.join
    const state = initialState(context.join)
    rooms.set(document, { state, seq, version, queue: Promise.resolve(), since: context.join.dirty ? Date.now() - 20000 : 0 })
    return state
  },
  async connected({ connection, context }) {
    const { document } = connection
    const room = rooms.get(document)
    if (room.closed) return connection.webSocket.close(1012, 'Reload document')
    // Discard the potentially large bootstrap snapshot once the room is loaded.
    delete context.join
    const occupied = new Set(document.getConnections().map(c => c.context.number))
    let number = 1
    while (occupied.has(number)) number++
    context.number = number
    const name = context.guest ? '访客 ' + number : '作者' + (number === 1 ? '' : ' ' + number)
    context.user = { name, color: colors[(number - 1) % colors.length] }
    connection.sendStateless(JSON.stringify({ user: context.user, version: room.version }))
    context.checkTimer = setInterval(() => verify(connection), 4000)
  },
  async beforeHandleMessage({ update, document, connection }) {
    const input = createDecoder(update)
    readVarString(input)
    const type = readVarUint(input)
    // Only the server may send identity, permission and saved-version events.
    if (rooms.get(document).closed || !document.hasConnection(connection) ||
        ![MessageType.Sync, MessageType.SyncReply, MessageType.QueryAwareness, MessageType.Awareness, MessageType.CLOSE].includes(type) ||
        (type === MessageType.Awareness && update.length > 4096)) {
      throw new Error('Unsupported message')
    }
  },
  async beforeHandleAwareness({ context, awareness, states, removedClients }) {
    if (!context) return
    for (const [id, state] of states) {
      if (context.client == null && !awareness.getStates().has(id)) context.client = id
      if (id !== context.client) states.delete(id)
      else states.set(id, { user: context.user, cursor: safeCursor(state.cursor) })
    }
    for (const id of removedClients) if (id !== context.client) removedClients.delete(id)
  },
  async beforeSync({ document, context, connection, type, payload }) {
    if (type === 0) return
    if (type !== 1 && type !== 2) throw new Error('Invalid sync message')
    const room = rooms.get(document)
    const profile = profiling && { start: performance.now(), pack: 0, request: 0, bytes: 0 }
    context.release = await acquire(room)
    if (profile) profile.queue = performance.now() - profile.start
    if (room.closed || !document.hasConnection(connection)) throw new Error('Closed room')
    let draft = candidates.take(room)
    try {
      let candidate
      try {
        candidate = prepareUpdate(room.state, payload, draft, context.binaryCommit)
      } catch {
        stop(connection, 'invalid')
        throw new Error('Invalid edit')
      }
      if (!candidate) return
      try {
        const { state, paragraph, doc } = candidate
        const seq = room.seq
        if (profile) {
          profile.prepare = performance.now() - profile.start - profile.queue
          profile.mode = paragraph ? 'paragraph' : context.binaryCommit ? 'binary' : 'json'
        }
        let result = await call('commit', context, { seq, state, paragraph, doc }, profile)
        // Only an explicit cache miss means Go definitely did not commit.
        // Retain the room lock and send the same sequence and Yjs bytes once.
        if (paragraph && result.needDoc === true && result.seq === undefined &&
            !room.closed && document.hasConnection(connection)) {
          const start = profile && performance.now()
          const full = candidate.fullDoc()
          if (profile) {
            profile.mode = 'fallback'
            profile.prepare += performance.now() - start
          }
          result = await call('commit', context, { seq, state, doc: full }, profile)
        }
        if (room.closed || result.needDoc || !Number.isSafeInteger(result.seq) || result.seq !== seq + 1) {
          throw new Error('Stale commit')
        }
        room.seq = result.seq
        room.state = candidate.state
        schedule(document, context)
        if (document.hasConnection(connection)) {
          candidates.keep(room, draft)
          draft = null
        }
        if (profile) report(profile, result)
      } catch (error) {
        if ([403, 404, 401].includes(error.status)) stop(connection, 'expired')
        else if ([400, 413, 422].includes(error.status)) stop(connection, 'invalid')
        // Go may have committed even if its reply was lost. Disconnect the
        // entire room, reload PG and let state-vector sync replay missing items.
        else if (!room.closed) invalidate(document, true)
        throw new Error('Edit not acknowledged')
      }
    } finally {
      draft?.destroy()
    }
  },
  async afterHandleMessage({ context }) {
    context.release?.()
    delete context.release
  },
  async onDisconnect({ document, context }) {
    clearInterval(context.checkTimer)
    candidates.discard(rooms.get(document))
    await checkpoint(document, context)
  },
})

if (process.argv[1] === fileURLToPath(import.meta.url)) await server.listen()
