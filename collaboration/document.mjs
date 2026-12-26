import { getSchema, Node, Mark } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import Image from '@tiptap/extension-image'
import { TableKit } from '@tiptap/extension-table'
import { TaskList, TaskItem } from '@tiptap/extension-list'
import UniqueID from '@tiptap/extension-unique-id'
import { prosemirrorToYXmlFragment, yDocToProsemirrorJSON } from '@tiptap/y-tiptap'
import * as Y from 'yjs'

// Mirror web/editor/schema.ts without the DOM views or editing plugins. Only
// seed on first open. Re-creating Yjs items from JSON on each join duplicates
// existing paragraphs when a disconnected tab comes back.
const schema = getSchema([
  Node.create({ name: 'doc', topNode: true, content: '(block | tableOfContents | footnote)+' }),
  Node.create({ name: 'tableOfContents', atom: true }),
  Mark.create({ name: 'highlight', inclusive: false, addAttributes: () => ({ color: { default: 'yellow' } }) }),
  Node.create({ name: 'footnote', content: 'inline*', defining:true }),
  StarterKit.configure({ document: false, trailingNode: false }),
  Image.extend({
    addAttributes() { return { ...this.parent(), assetId: { default: null } } },
  }),
  Node.create({
    name: 'attachment', group: 'block', atom: true,
    addAttributes() { return { assetId: { default: null }, name: { default: '附件' } } },
  }),
  TableKit, TaskList, TaskItem.extend({
    addAttributes() {
      return { ...this.parent(), taskState:{default:''}, taskDate:{default:''} }
    },
  }).configure({ nested: true }),
  UniqueID.configure({ types: ['paragraph', 'heading', 'blockquote', 'codeBlock', 'bulletList', 'orderedList',
    'listItem', 'taskList', 'taskItem', 'table', 'tableRow', 'tableCell', 'tableHeader', 'image', 'attachment',
    'horizontalRule', 'tableOfContents', 'footnote'] }),
])

export const limit = 16 * 1024 * 1024
const draftBytes = 1024 * 1024
export function initialState({ state, doc }) {
  if (state) return Buffer.from(state, 'base64')
  const seed = new Y.Doc()
  try {
    // Stable identities even if the server restarts before the very first edit.
    seed.clientID = 1
    const root = schema.nodeFromJSON(doc)
    root.check()
    prosemirrorToYXmlFragment(root, seed.getXmlFragment('default'))
    return Y.encodeStateAsUpdate(seed)
  } finally {
    seed.destroy()
  }
}

// Take a draft out of the cache before mutating it. Only a confirmed commit
// may return it, under the exact room instance, sequence and snapshot. Cap
// structural overhead too: many small Yjs items can have a tiny wire format.
export class Candidates {
  #entries = new Map()

  discard(room) {
    this.#entries.get(room)?.draft.destroy()
    this.#entries.delete(room)
  }

  take(room) {
    const cached = this.#entries.get(room)
    if (cached && cached.seq === room.seq && cached.state === room.state && !room.closed) {
      this.#entries.delete(room)
      return cached.draft
    }
    this.discard(room)
    return new Y.Doc()
  }

  keep(room, draft) {
    if (room.closed || room.state.length > draftBytes) return draft.destroy()
    let count = 0
    for (const items of draft.store.clients.values()) {
      count += items.length
      if (count > 24000) return draft.destroy()
    }
    this.discard(room)
    if (this.#entries.size >= 4) this.discard(this.#entries.keys().next().value)
    this.#entries.set(room, { seq: room.seq, state: room.state, draft })
  }
}

// Store only primitive values from a previously checked, entirely plain
// document. The key is the isolated draft, never the public room or page ID.
// Do not share objects with the JSON returned to the caller.
const plainSnapshots = new WeakMap()

// Observe the lifetime of the draft, including changes outside prepareUpdate.
// Only a single transaction on a single text run can reuse its checked tree.
function trackChange(transaction, draft) {
  const snapshot = plainSnapshots.get(draft)
  if (!snapshot) return
  const [type] = transaction.changed.keys()
  if (snapshot.changed || transaction.changed.size !== 1 || !(type instanceof Y.XmlText) ||
      !(type.parent instanceof Y.XmlElement) || type.parent.nodeName !== 'paragraph') {
    plainSnapshots.delete(draft)
    return
  }
  snapshot.changed = type
}

function plainBlock({ id, text }) {
  return { type: 'paragraph', attrs: { id }, content: [{ type: 'text', text }] }
}

function checkedDocument(draft, cacheable, allowParagraph) {
  const previous = plainSnapshots.get(draft)
  plainSnapshots.delete(draft)
  const root = draft.getXmlFragment('default')
  if (cacheable && previous?.changed && previous.rows.length === root.length) {
    const { changed, rows } = previous
    const index = root.toArray().indexOf(changed.parent)
    const delta = changed.toDelta()
    if (index >= 0 && changed.parent.length === 1 && changed.parent.get(0) === changed &&
        delta.length === 1 && !delta[0].attributes && typeof delta[0].insert === 'string') {
      // The checked tree differs in one text run only. Retain an immutable
      // view of this sequence for a possible cache miss on the Go side.
      const row = { id: rows[index].id, text: delta[0].insert }
      schema.nodeFromJSON(plainBlock(row)).check()
      const next = rows.slice()
      next[index] = row
      plainSnapshots.set(draft, { rows: next })
      const fullDoc = () => ({ type: 'doc', content: next.map(plainBlock) })
      if (allowParagraph) return { paragraph: { index, ...row }, fullDoc }
      return { doc: fullDoc() }
    }
  }

  const doc = yDocToProsemirrorJSON(draft, 'default')
  // Preserve the raw attributes for Go's allowlist. nodeFromJSON drops
  // unknown attributes, so never use its normalized output for validation.
  schema.nodeFromJSON(doc).check()
  if (cacheable && doc.content.every(b => b.type === 'paragraph' &&
    typeof b.attrs?.id === 'string' && Object.hasOwn(b.attrs, 'id') && Object.keys(b.attrs).length === 1 &&
    b.content?.length === 1 && b.content[0].type === 'text' &&
    typeof b.content[0].text === 'string' && !b.content[0].marks)) {
    const rows = doc.content.map(b => ({ id: b.attrs.id, text: b.content[0].text }))
    plainSnapshots.set(draft, { rows })
    draft.on('afterTransaction', trackChange)
  }
  return { doc }
}

// Never apply an untrusted update to the shared room before Go authorizes
// the resulting content. A rejected edit must not appear in a peer's editor.
export function prepareUpdate(previous, payload, reusable, allowParagraph = false) {
  const draft = reusable ?? new Y.Doc()
  try {
    if (!draft.share.size) {
      draft.getXmlFragment('default')
      Y.applyUpdate(draft, previous)
    }
    let changed = false
    const mark = () => { changed = true }
    draft.on('update', mark)
    try { Y.applyUpdate(draft, payload) }
    finally { draft.off('update', mark) }
    if (draft.share.size !== 1 || draft.subdocs.size || draft.store.pendingStructs || draft.store.pendingDs) {
      throw new Error('Incomplete or unsupported collaborative document')
    }
    if (!changed) return null
    const state = Y.encodeStateAsUpdate(draft)
    if (state.length > limit) throw new Error('Document too large')
    return { state, ...checkedDocument(draft, reusable && state.length <= draftBytes, allowParagraph) }
  } catch (error) {
    plainSnapshots.delete(draft)
    throw error
  } finally {
    if (!reusable) draft.destroy()
  }
}

// Rich text positions are relative to Yjs items. Forward only the two known
// endpoints, never an arbitrary awareness object to every editor in the room.
function itemId(value) {
  return Number.isSafeInteger(value?.client) && value.client >= 0 &&
    Number.isSafeInteger(value?.clock) && value.clock >= 0
}

function position(value) {
  if (!value || (value.type != null && !itemId(value.type)) ||
      (value.item != null && !itemId(value.item)) ||
      (value.tname != null && value.tname !== 'default') ||
      (value.assoc != null && !Number.isSafeInteger(value.assoc)) ||
      (!value.item && !value.type && !value.tname)) return null
  const id = key => key && { client: key.client, clock: key.clock }
  return { type: id(value.type), item: id(value.item), tname: value.tname, assoc: value.assoc ?? 0 }
}

export function safeCursor(cursor) {
  const anchor = position(cursor?.anchor)
  const head = position(cursor?.head)
  return anchor && head ? { anchor, head } : null
}
