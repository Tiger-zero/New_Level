export type Doc = { type: 'doc'; content: any[] }
export type Page = {
  id: string
  title: string
  parentId: string | null
  version: number
  deletedAt: string | null
  position: number
}
export type Snapshot = Page & { doc: Doc; outline?: { id: string; level: number; text: string }[] }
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
export async function api<T = any>(path: string, method = 'GET', data?: any): Promise<T> {
  const file = data instanceof FormData
  const response = await fetch('/api/' + path, {
    method,
    cache: 'no-store',
    credentials: 'same-origin',
    headers: data !== undefined && !file ? { 'Content-Type': 'application/json' } : undefined,
    body: data === undefined ? undefined : file ? data : JSON.stringify(data),
  })
  const payload = response.status === 204 ? {} : await response.json().catch(() => ({}))
  if (!response.ok) throw new HttpError(response.status, payload)
  return payload as T
}
export function uuid() {
  const b = crypto.getRandomValues(new Uint8Array(16))
  b[6] = (b[6] & 15) | 64
  b[8] = (b[8] & 63) | 128
  let h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
  return [h.slice(0, 8), h.slice(8, 12), h.slice(12, 16), h.slice(16, 20), h.slice(20)].join('-')
}
let opened: Promise<IDBDatabase> | undefined
function db() {
  if (!opened)
    opened = new Promise((resolve, reject) => {
      const req = indexedDB.open('manual-workspace', 1)
      req.onupgradeneeded = () => req.result.createObjectStore('items')
      req.onerror = () => {
        opened = undefined
        reject(req.error)
      }
      req.onsuccess = () => resolve(req.result)
    })
  return opened
}
export async function read<T>(key: string): Promise<T | undefined> {
  const database = await db()
  return new Promise((resolve, reject) => {
    const req = database.transaction('items').objectStore('items').get(key)
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}
export async function list<T>(prefix: string): Promise<T[]> {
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
export async function store(entries: [string, any][]) {
  const database = await db()
  return new Promise<void>((resolve, reject) => {
    const tx = database.transaction('items', 'readwrite')
    const items = tx.objectStore('items')
    for (const [key, value] of entries) value === undefined ? items.delete(key) : items.put(value, key)
    tx.oncomplete = () => resolve()
    tx.onabort = () => reject(tx.error || new Error('本机存储不可用'))
    tx.onerror = () => reject(tx.error)
  })
}
const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined
const tabKey = 'manual-tab'
export const tab = nav?.type === 'reload' ? sessionStorage.getItem(tabKey) || uuid() : uuid()
sessionStorage.setItem(tabKey, tab)

interface Pending {
  baseVersion: number
  key: string
  doc: Doc
  seq: number
}
export interface Draft {
  doc: Doc
  version: number
  seq: number
  pending?: Pending
  at: number
  session: string
  title: string
}
type Conflict = { doc: Doc; version: number }
export class Writer {
  readonly initialKey = uuid()
  doc: Doc
  initialOutline?: Snapshot['outline']
  initial: Doc
  version: number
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
  private key: string
  private draftPrefix: string
  onUpdate: () => void = () => {}
  constructor(
    public user: User,
    public page: Snapshot,
    draft?: Draft,
  ) {
    this.doc = this.initial = draft?.doc || page.doc
    this.version = draft?.version ?? page.version
    this.seq = draft?.seq ?? 0
    this.pending = draft?.pending
    this.dirty = !!draft
    this.status = draft ? '草稿已存本机' : '已保存到服务器'
    this.draftPrefix = user.id + '/draft/' + page.id + '/'
    this.key = this.draftPrefix + tab
  }
  async others() {
    return (await list<Draft>(this.draftPrefix)).filter((x) => x.session !== tab).sort((a, b) => b.at - a.at)
  }
  private draft(): Draft {
    return {
      doc: this.doc,
      version: this.version,
      seq: this.seq,
      pending: this.pending,
      at: Date.now(),
      session: tab,
      title: this.page.title,
    }
  }
  private async write(entries: [string, any][]) {
    try {
      await store(entries)
      this.storageError = ''
    } catch {
      this.storageError = '本机存储失败，请立即下载草稿'
      this.onUpdate()
    }
  }
  edit(doc: Doc) {
    if (this.stopped) return
    this.doc = doc
    this.seq++
    this.dirty = true
    const seq = this.seq
    this.status = this.conflict ? '保存版本冲突' : '正在写入本机'
    void this.write([[this.key, this.draft()]]).then(() => {
      if (this.dirty && this.seq === seq && !this.saving && !this.conflict)
        this.status = this.storageError ? '本地保存失败' : '草稿已存本机'
      this.onUpdate()
    })
    this.schedule()
  }
  schedule(delay = 650) {
    clearTimeout(this.timer)
    if (!this.stopped && this.dirty && !this.conflict) this.timer = setTimeout(() => void this.flush(), delay)
  }
  async flush() {
    clearTimeout(this.timer)
    if (!this.dirty || this.saving || this.stopped || this.conflict) return
    if (!navigator.onLine) {
      this.status = this.storageError ? '本地保存失败' : '草稿已存本机'
      this.onUpdate()
      return
    }
    this.saving = true
    const request = (this.pending ||= {
      baseVersion: this.version,
      key: uuid(),
      doc: this.doc,
      seq: this.seq,
    })
    await this.write([[this.key, this.draft()]])
    this.status = '正在保存'
    this.error = ''
    this.onUpdate()
    let confirmed = false
    try {
      const result = await api<{ version: number }>('pages/' + this.page.id + '/content', 'PUT', request)
      confirmed = true
      this.pending = undefined
      this.version = result.version
      this.page = { ...this.page, doc: request.doc, version: result.version, outline: undefined }
      this.dirty = this.seq !== request.seq
      this.status = this.dirty ? '草稿已存本机' : '已保存到服务器'
      await this.write([
        [this.user.id + '/page/' + this.page.id, this.page],
        [this.key, this.dirty ? this.draft() : undefined],
      ])
    } catch (e) {
      if (e instanceof HttpError && e.status === 409 && e.data.doc) {
        this.conflict = { doc: e.data.doc, version: e.data.version }
        this.status = '保存版本冲突'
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
      this.onUpdate()
      if (confirmed && this.dirty) this.schedule(50)
    }
  }
  stop() {
    this.stopped = true
    clearTimeout(this.timer)
    this.onUpdate = () => {}
  }
  async discard() {
    this.stop()
    await store([[this.key, undefined]])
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
