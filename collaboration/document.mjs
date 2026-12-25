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

// Never apply an untrusted update to the shared room before Go authorizes
// the resulting content. A rejected edit must not appear in a peer's editor.
export function prepareUpdate(previous, payload) {
  const draft = new Y.Doc()
  try {
    draft.getXmlFragment('default')
    Y.applyUpdate(draft, previous)
    let changed = false
    draft.once('update', () => { changed = true })
    Y.applyUpdate(draft, payload)
    if (draft.share.size !== 1 || draft.subdocs.size || draft.store.pendingStructs || draft.store.pendingDs) {
      throw new Error('Incomplete or unsupported collaborative document')
    }
    if (!changed) return null
    const state = Y.encodeStateAsUpdate(draft)
    if (state.length > limit) throw new Error('Document too large')
    const doc = yDocToProsemirrorJSON(draft, 'default')
    // Preserve the raw attributes for Go's allowlist. nodeFromJSON drops
    // unknown attributes, so never use its normalized output for validation.
    schema.nodeFromJSON(doc).check()
    return { state, doc }
  } finally {
    draft.destroy()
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
