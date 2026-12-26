import type { Node as EditorNode } from '@tiptap/pm/model'
import { uuid } from './uuid.js'
import { applyEdit, matchesEdit, paragraphPatch, type BlockEdit } from './editor/changes'
export { uuid }

export type Doc = { type: 'doc'; content: any[] }
export type Page = {
  id: string
  title: string
  parentId: string | null
  version: number
  createdAt?: string | null
  deletedAt: string | null
  position: number
}
export type Snapshot = Page & { instanceId: string; doc: Doc; live?: boolean; outline?: { id: string; level: number; text: string }[] }
export type RoomState = { dirty: boolean; lost: boolean; ready: boolean; version: number; currentDoc: () => Doc }
export type User = { id: string; username: string }
export const emptyDoc = (): Doc => ({ type: 'doc', content: [{ type: 'paragraph' }] })
export class HttpError extends Error {
  constructor(
    public status: number,
    public data: any,
  ) {
    super(data.message || data.error || '请求失败（' + status + '）')
  }
}
// A legacy server that only understands full docs rejects a patch. Neither
// conflicts nor ambiguous transport failures may switch the request format.
export function rejectedPatch(error: unknown) {
  return error instanceof HttpError && (error.status === 400 || error.status === 413)
}
export async function api<T = any>(path: string, method = 'GET', data?: any, signal?: AbortSignal): Promise<T> {
  const file = data instanceof FormData
  const response = await fetch('/api/' + path, {
    method,
    signal,
    cache: 'no-store',
    credentials: 'same-origin',
    headers: data !== undefined && !file ? { 'Content-Type': 'application/json' } : undefined,
    body: data === undefined ? undefined : file ? data : JSON.stringify(data),
  })
  if (!response.ok) throw new HttpError(response.status, (await response.json().catch(() => null)) ?? {})
  if (response.status === 204) return {} as T
  // A truncated success response must never acknowledge a save or a cleanup.
  return response.json()
}
let opened: Promise<IDBDatabase> | undefined
function db() {
  if (!opened)
    opened = new Promise((resolve, reject) => {
      const req = indexedDB.open('thinkflow-workspace', 1)
      req.onupgradeneeded = () => req.result.createObjectStore('items')
      req.onerror = () => {
        opened = undefined
        reject(req.error)
      }
      req.onsuccess = () => resolve(req.result)
    })
  return opened
}
// The string key holds a complete checkpoint.
// Numeric sequence numbers sort compound keys in replay order in IndexedDB.
function patchKeys(key: string) {
  return IDBKeyRange.bound([key, 0], [key, Infinity])
}
async function loadDrafts(range: IDBKeyRange): Promise<Draft[]> {
  const database = await db()
  return new Promise((resolve, reject) => {
    const tx = database.transaction('items')
    const items = tx.objectStore('items')
    const drafts: Draft[] = []
    const scan = items.openCursor(range)
    scan.onsuccess = () => {
      const cursor = scan.result
      if (!cursor) return
      const draft: Draft = cursor.value
      const journal = items.getAll(patchKeys(String(cursor.key)))
      journal.onsuccess = () => {
        for (const entry of journal.result) {
          draft.doc = applyEdit(draft.doc, entry.patch)
          draft.seq = entry.seq
          draft.at = entry.at
        }
        drafts.push(draft)
        cursor.continue()
      }
    }
    tx.oncomplete = () => resolve(drafts)
    tx.onabort = () => reject(tx.error || new Error('读取草稿失败'))
  })
}
export async function read<T>(key: string): Promise<T | undefined> {
  if (key.includes('/draft/')) return (await loadDrafts(IDBKeyRange.only(key)))[0] as T | undefined
  const database = await db()
  return new Promise((resolve, reject) => {
    const req = database.transaction('items').objectStore('items').get(key)
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}
export async function list<T>(prefix: string): Promise<T[]> {
  if (prefix.includes('/draft/')) return await loadDrafts(IDBKeyRange.bound(prefix, prefix + '\uffff')) as T[]
  const database = await db()
  return new Promise((resolve, reject) => {
    const req = database
      .transaction('items')
      .objectStore('items')
      .getAll(IDBKeyRange.bound(prefix, prefix + '\uffff'))
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}
// Close each cursor transaction before processing text, so searching never
// holds a read lock over a long document or delays the next draft write.
export async function* cachedPages(userId: string, pages: ReadonlyMap<string, Page>, signal: AbortSignal) {
  const database = await db()
  const prefix = userId + '/page/'
  let after = ''
  do {
    signal.throwIfAborted()
    const range = IDBKeyRange.bound(after || prefix, prefix + '\uffff', !!after)
    after = ''
    const batch = await new Promise<Snapshot[]>((resolve, reject) => {
      const tx = database.transaction('items')
      const scan = tx.objectStore('items').openCursor(range)
      const entries: Snapshot[] = []
      let scanned = 0
      scan.onsuccess = () => {
        const cursor = scan.result
        if (!cursor || signal.aborted) return
        const key = String(cursor.key)
        if (pages.has(key.slice(prefix.length))) entries.push(cursor.value)
        scanned++
        if (entries.length === 4 || scanned === 64) after = key
        else cursor.continue()
      }
      tx.oncomplete = () => resolve(entries)
      tx.onabort = () => reject(tx.error || new Error('读取离线副本失败'))
    })
    signal.throwIfAborted()
    yield* batch
  } while (after)
}
export async function store(entries: [IDBValidKey, any][]) {
  const database = await db()
  return new Promise<void>((resolve, reject) => {
    const tx = database.transaction('items', 'readwrite')
    const items = tx.objectStore('items')
    try {
      for (const [key, value] of entries) {
        if (typeof key === 'string' && key.includes('/draft/')) items.delete(patchKeys(key))
        if (value === undefined) items.delete(key)
        else items.put(value, key)
      }
    } catch (error) {
      tx.abort()
      reject(error)
      return
    }
    tx.oncomplete = () => resolve()
    tx.onabort = () => reject(tx.error || new Error('本机存储不可用'))
    tx.onerror = () => reject(tx.error)
  })
}
const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined
const tabKey = 'thinkflow-tab'
export const tab = nav?.type === 'reload' ? sessionStorage.getItem(tabKey) || uuid() : uuid()
sessionStorage.setItem(tabKey, tab)

// A live writer owns its draft until the document closes. The browser also releases
// this lock on a process exit, when sessionStorage may no longer identify the tab.
async function lockDraft(key: string): Promise<(() => void) | undefined> {
  return new Promise((resolve, reject) => {
    navigator.locks.request('thinkflow-workspace/' + key, { ifAvailable: true }, (lock) => {
      if (!lock) return resolve(undefined)
      return new Promise<void>((release) => resolve(release))
    }).catch(reject)
  })
}

interface Pending {
  baseVersion: number
  baseInstanceId?: string
  key: string
  doc: Doc
  patch?: ReturnType<typeof paragraphPatch>
  seq: number
}
export interface Draft {
  lockProtected?: boolean
  baseInstanceId?: string
  doc: Doc
  version: number
  seq: number
  pending?: Pending
  at: number
  session: string
  title: string
}
type Conflict = Pick<Snapshot, 'doc' | 'version' | 'instanceId'>
export class Writer {
  room?: RoomState
  private liveShare = false
  get paused() { return this.liveShare && !this.page.live }
  setLiveShare(enabled: boolean) {
    if (this.liveShare === enabled) return
    this.liveShare = enabled
    if (enabled) clearTimeout(this.timer)
    else this.schedule()
    this.notify()
  }
  observeRoom = (room: RoomState) => {
    if (this.stopped) return
    this.room = room
    this.version = Math.max(this.version, room.version)
    this.notify()
  }
  initialKey = uuid()
  doc: Doc
  initialOutline?: Snapshot['outline']
  initial: Doc
  version: number
  baseInstanceId?: string
  seq: number
  status: string
  dirty: boolean
  pending?: Pending
  conflict?: Conflict
  error = ''
  storageError = ''
  saving = false
  private timer?: ReturnType<typeof setTimeout>
  private stopped = false
  private writes = Promise.resolve()
  private key: string
  private draftPrefix: string
  private listeners = new Set<() => void>()
  private revision = 0
  getRevision = () => this.revision
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  private notify() {
    this.revision++
    for (const listener of this.listeners) listener()
  }
  static async open(user: User, page: Snapshot, selected?: string): Promise<Writer> {
    // A room owns the document baseline. Never adopt a pre-existing local
    // draft into it. The recovery dialog still lists drafts for separate copies.
    if (page.live) {
      if (selected) throw new Error('此页正在实时协作，请将本机草稿另存为新页。')
      return new Writer(user, page, undefined, uuid(), () => {})
    }
    const prefix = 'thinkflow/' + user.id + '/draft/' + page.id + '/'
    // A window opened from another tab can inherit its sessionStorage. Without
    // exclusive locks, only a reload can safely reuse that window's selection.
    const remembered = navigator.locks || nav?.type === 'reload' ? sessionStorage.getItem(prefix) : null
    const own = remembered || tab
    const candidates = await list<Draft>(prefix)
    const preferred = candidates.find((d) => d.session === (selected || own))
      || (!selected && candidates.length === 1 ? candidates[0] : undefined)
    if (selected && !preferred) throw new Error('此草稿已在另一窗口处理，请重新打开页面。')
    // A browser without Web Locks may be actively writing a
    // draft without holding a lock. Only copy those across sessions by explicit choice.
    const canAdopt = preferred && (preferred.session === own || (navigator.locks && preferred.lockProtected))
    if (canAdopt) {
      const release = navigator.locks ? await lockDraft(prefix + preferred.session) : () => {}
      if (release) {
        try {
          const draft = await read<Draft>(prefix + preferred.session)
          if (draft) return new Writer(user, page, draft, preferred.session, release)
          if (selected) throw new Error('此草稿已在另一窗口处理，请重新打开页面。')
        } catch (error) {
          release()
          throw error
        }
        release()
      } else if (selected) {
        throw new Error('另一窗口正在编辑此草稿，请关闭该窗口后继续，或将草稿另存为新页。')
      }
    }
    let session = uuid()
    let release = navigator.locks ? await lockDraft(prefix + session) : () => {}
    while (!release) {
      session = uuid()
      release = await lockDraft(prefix + session)
    }
    try {
      let copy: Draft | undefined
      if (selected) {
        const draft = await read<Draft>(prefix + selected)
        if (!draft) throw new Error('此草稿已在另一窗口处理，请重新打开页面。')
        copy = { ...draft, session, lockProtected: !!navigator.locks }
        await store([[prefix + session, copy]])
      }
      return new Writer(user, page, copy, session, release)
    } catch (error) {
      release()
      throw error
    }
  }
  constructor(
    public user: User,
    public page: Snapshot,
    draft: Draft | undefined,
    private session: string,
    private release: () => void,
  ) {
    this.doc = this.initial = draft?.doc || page.doc
    this.version = draft?.version ?? page.version
    // A draft with an unknown baseline must never inherit the current
    // instance just because it was opened after a restore.
    this.baseInstanceId = draft ? draft.baseInstanceId : page.instanceId
    this.seq = draft?.seq ?? 0
    this.pending = draft?.pending
    this.dirty = !!draft
    this.status = draft ? '草稿已存本机' : '已保存到服务器'
    this.draftPrefix = 'thinkflow/' + user.id + '/draft/' + page.id + '/'
    this.key = this.draftPrefix + session
  }
  rememberSession() {
    sessionStorage.setItem(this.draftPrefix, this.session)
  }
  async others() {
    return (await list<Draft>(this.draftPrefix)).filter((x) => x.session !== this.session).sort((a, b) => b.at - a.at)
  }
  private draft(): Draft {
    return {
      doc: this.doc,
      version: this.version,
      baseInstanceId: this.baseInstanceId,
      seq: this.seq,
      pending: this.pending,
      at: Date.now(),
      session: this.session,
      lockProtected: !!navigator.locks,
      title: this.page.title,
    }
  }
  private write(entries: [IDBValidKey, any][], fallback?: Draft) {
    // A skipped patch would invalidate subsequent offsets. Repair the entire
    // checkpoint after any failed write, even when later edits were already queued.
    this.writes = this.writes.then(async () => {
      try {
        await store(this.storageError && fallback ? [[this.key, fallback]] : entries)
        if (this.storageError) {
          this.storageError = ''
          this.notify()
        }
      } catch {
        this.storageError = '本机存储失败，请立即下载草稿'
        this.notify()
      }
    })
    return this.writes
  }
  editBlocks = (patch: BlockEdit, before: EditorNode, after: EditorNode) => {
    // On drift, checkpoint the visible document instead of replaying an
    // offset against a different branch of a nested table or list.
    if (!matchesEdit(this.doc, before, patch)) return this.edit(after.toJSON())
    this.edit(applyEdit(this.doc, patch), patch)
  }
  edit(doc: Doc, patch?: BlockEdit) {
    if (this.stopped || this.page.live) return
    const base = !this.dirty ? this.draft() : undefined
    this.doc = doc
    this.seq++
    this.dirty = true
    const snapshot = this.draft()
    const seq = this.seq
    this.status = this.conflict ? '保存版本冲突' : '正在写入本机'
    this.notify()
    const entries: [IDBValidKey, any][] = []
    // Bound offline replay time. Starting a draft pins its own base in the same
    // transaction so another tab refreshing the page cache cannot change it.
    if (patch && seq % 128 !== 0) {
      if (base) entries.push([this.key, base])
      entries.push([[this.key, seq], {seq, at: snapshot.at, patch}])
    } else entries.push([this.key, snapshot])
    void this.write(entries, snapshot).then(() => {
      if (this.dirty && this.seq === seq && !this.saving && !this.conflict) {
        this.status = this.storageError ? '本地保存失败' : '草稿已存本机'
        this.notify()
      }
    })
    this.schedule()
  }
  applyMerge(doc: Doc) {
    const latest = this.conflict
    if (!latest) return
    this.version = latest.version
    this.baseInstanceId = latest.instanceId
    this.page = { ...this.page, ...latest, outline: undefined }
    this.pending = undefined
    this.conflict = undefined
    this.error = ''
    this.initial = doc
    this.initialOutline = undefined
    this.initialKey = uuid()
    this.edit(doc)
  }
  schedule(delay = 650) {
    clearTimeout(this.timer)
    if (!this.stopped && !this.page.live && !this.paused && this.dirty && !this.conflict) this.timer = setTimeout(() => void this.flush(), delay)
  }
  private get unknownBaseline() {
    return !this.baseInstanceId || this.baseInstanceId !== this.page.instanceId ||
      (this.pending && this.pending.baseInstanceId !== this.baseInstanceId)
  }
  private compare({ doc, version, instanceId }: Conflict) {
    this.conflict = { doc, version, instanceId }
    this.status = '保存版本冲突'
  }
  get instanceConflict() {
    return this.unknownBaseline || this.conflict?.instanceId !== this.baseInstanceId
  }
  checkBaseline() {
    if (this.dirty && this.unknownBaseline) this.compare(this.page)
  }
  async flush() {
    clearTimeout(this.timer)
    if (!this.dirty || this.saving || this.stopped || this.conflict || this.page.live || this.paused) return
    if (!navigator.onLine) {
      const seq = this.seq
      await this.writes
      if (this.stopped || this.seq !== seq || this.saving || !this.dirty) return
      this.status = this.storageError ? '本地保存失败' : '草稿已存本机'
      this.notify()
      return
    }
    this.saving = true
    this.error = ''
    let confirmed = false
    try {
      // A draft opened from an offline cache has not seen a live baseline yet.
      if (this.unknownBaseline) {
        this.compare(await api<Snapshot>('pages/' + this.page.id))
        return
      }
      let request: Pending = (this.pending ||= {
        baseVersion: this.version,
        baseInstanceId: this.baseInstanceId,
        key: uuid(),
        doc: this.doc,
        patch: this.version === this.page.version ? paragraphPatch(this.page.doc, this.doc) : undefined,
        seq: this.seq,
      })
      const path = 'pages/' + this.page.id
      let result: { version: number; headVersion?: number }
      for (;;) {
        // Persist both the recovery snapshot and the exact attempt. A lost
        // acknowledgement must retry the same key, payload and baseline.
        await this.write([[this.key, this.draft()]])
        if (this.paused || this.stopped) return
        this.status = '正在保存'
        this.notify()
        const body = request.patch ? { ...request, doc: undefined } : request
        try {
          result = await api(path + '/content', 'PUT', body)
          break
        } catch (error) {
          if (!request.patch || !rejectedPatch(error)) throw error
          // The full snapshot has a different hash. Journal it with its own
          // key before retrying, keeping any newer keystrokes in this.doc.
          request = this.pending = { ...request, patch: undefined, key: uuid() }
        }
      }
      if (result?.version !== request.baseVersion + 1) throw new Error('保存响应缺少正确的版本号')
      // A lost response can be retried after another tab has saved. The receipt
      // confirms our write, not that its content is still the latest snapshot.
      const headVersion = Math.max(result.headVersion ?? result.version, this.page.version)
      let latest: Snapshot | undefined
      if (headVersion > result.version) {
        latest = this.page.version === headVersion ? this.page : await api<Snapshot>(path)
        if (latest.instanceId !== request.baseInstanceId) {
          this.compare(latest)
          return
        }
        if (!(latest.version >= headVersion) || !latest.doc) throw new Error('未能读取最新版本')
      }
      confirmed = true
      this.pending = undefined
      this.version = result.version
      this.page = latest ?? { ...this.page, doc: request.doc, version: result.version, outline: undefined }
      this.dirty = this.seq !== request.seq
      this.status = this.dirty ? '草稿已存本机' : '已保存到服务器'
      if (latest && this.dirty) {
        this.compare(latest)
      } else if (latest) {
        this.version = latest.version
        this.doc = this.initial = latest.doc
        this.initialOutline = latest.outline
        this.initialKey = uuid()
        this.notify()
      }
      await this.write([
        [this.user.id + '/page/' + this.page.id, this.page],
        [this.key, this.dirty ? this.draft() : undefined],
      ])
    } catch (e) {
      if (e instanceof HttpError && e.status === 409 && e.data.live) {
        this.setLiveShare(true)
      } else if (e instanceof HttpError && e.status === 409 && e.data.doc) {
        this.compare(e.data)
      } else {
        if (e instanceof HttpError && [400, 413, 422].includes(e.status)) {
          // A rejected snapshot cannot commit. Keep newer local edits for a fresh request.
          this.pending = undefined
          await this.write([[this.key, this.draft()]])
        }
        this.status = e instanceof HttpError ? '保存失败' : '草稿已存本机'
        this.error = e instanceof HttpError ? e.message : '网络不可用，恢复连接后重试'
      }
    } finally {
      this.saving = false
      if (this.stopped) void this.writes.then(this.release)
      this.notify()
      if (confirmed && this.dirty) this.schedule(50)
    }
  }
  stop() {
    this.stopped = true
    if (!this.saving) void this.writes.then(this.release)
    clearTimeout(this.timer)
    this.listeners.clear()
  }
  async discard() {
    const deletion = this.writes.then(() => store([[this.key, undefined]]))
    this.writes = deletion.catch(() => {})
    this.stop()
    await deletion
  }
}
export function copyDoc(doc: Doc, sourcePage?: string): Doc {
  const result = structuredClone(doc)
  const ids = new Map<string, string>()
  function walk(node: any, visit: (node: any) => void) {
    visit(node)
    node.content?.forEach((c: any) => walk(c, visit))
  }
  walk(result, (n) => {
    if (n.attrs?.id) {
      const id = uuid()
      ids.set(n.attrs.id, id)
      n.attrs.id = id
    }
  })
  walk(result, (n) => {
    for (const m of n.marks || []) {
      if (m.type !== 'link') continue
      const href = m.attrs?.href
      if (typeof href !== 'string') continue
      const match = href.match(/^(?:\/p\/([^/#]+))?#b-([\w-]+)$/)
      if (match && (!match[1] || match[1] === sourcePage) && ids.has(match[2]))
        m.attrs.href = '#b-' + ids.get(match[2])
    }
  })
  return result
}
