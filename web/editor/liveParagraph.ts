import type { Node } from '@tiptap/pm/model'
import { Plugin, PluginKey, TextSelection, type Selection, type Transaction } from '@tiptap/pm/state'
import { ReplaceStep } from '@tiptap/pm/transform'
import { absolutePositionToRelativePosition, getRelativeSelection, updateYFragment, ySyncPluginKey, type ProsemirrorBinding } from '@tiptap/y-tiptap'
import { createRelativePositionFromTypeIndex, XmlElement, XmlText } from 'yjs'

const key = new PluginKey('live-paragraph')

function plain(node: Node) {
  return node.childCount === 0 ||
    (node.childCount === 1 && node.firstChild!.isText && !node.firstChild!.marks.length)
}

// Only one closed text replacement in an already mapped top-level paragraph.
// Root identity also rules out stale mappings after a remote edit or restore.
function paragraph(binding: ProsemirrorBinding, tr: Transaction) {
  const step = tr.steps[0]
  if (tr.steps.length !== 1 || !(step instanceof ReplaceStep) ||
      step.slice.openStart || step.slice.openEnd || tr.getMeta(ySyncPluginKey) ||
      tr.getMeta('appendedTransaction') || binding.mapping.get(binding.type) !== tr.before ||
      binding.type.length !== tr.doc.childCount || tr.before.childCount !== tr.doc.childCount) return

  const from = tr.before.resolve(step.from)
  if (from.depth !== 1 || !from.sameParent(tr.before.resolve(step.to))) return
  const index = from.index(0)
  const before = from.parent, after = tr.doc.child(index)
  if (before.type.name !== 'paragraph' || !before.attrs.id || !before.sameMarkup(after) ||
      !plain(before) || !plain(after)) return

  const element = binding.type.get(index)
  if (!(element instanceof XmlElement) || element.nodeName !== 'paragraph' ||
      element.getAttribute('id') !== before.attrs.id || binding.mapping.get(element) !== before) return
  const text = element.length ? element.get(0) : undefined
  if (element.length > 1 || (text && !(text instanceof XmlText)) ||
      (text?.length ?? 0) !== before.content.size) return
  return { element, after, index, before, text, atEnd: step.from === step.to && from.parentOffset === before.content.size }
}

type Paragraph = NonNullable<ReturnType<typeof paragraph>>

// For an append the diff is unambiguous even if the last character repeats.
// Stay inside the binding's undo-aware transaction. Never bypass reconciliation
// for deleted format boundaries, embeds, extra attributes or mismatched text.
function appendPlain(binding: ProsemirrorBinding, target: Paragraph) {
  const {element, text, after, before, atEnd} = target
  const previous = before.firstChild?.text, next = after.firstChild?.text
  if (!atEnd || !previous || !next || next.length <= previous.length || !next.startsWith(previous) ||
      !(text instanceof XmlText) || text._hasFormatting !== false ||
      Object.keys(element.getAttributes()).length !== 1 || Object.keys(before.attrs).length !== 1) return false
  const runs = text.toDelta()
  if (runs.length !== 1 || runs[0].attributes || runs[0].insert !== previous) return false
  text.insert(text.length, next.slice(previous.length))
  binding.mapping.set(element, after)
  binding.mapping.set(text, [after.firstChild!])
  return true
}

// In one mapped text run the cursor offset already is the Y.XmlText offset.
// Match y-tiptap's left association and absolute fallbacks without walking
// from the document root separately for the anchor and head. An empty
// paragraph can retain a deleted text run, so let the library resolve it.
function paragraphCaret(binding: ProsemirrorBinding, target: Paragraph, selection: Selection) {
  const cursor = selection instanceof TextSelection ? selection.$cursor : null
  const {element, after, index} = target
  if (!cursor || cursor.depth !== 1 || cursor.index(0) !== index || cursor.parent !== after ||
      !after.childCount || element.length !== 1) return
  const text = element.get(0)
  if (!(text instanceof XmlText) || text.length !== after.content.size) return
  const mapped = binding.mapping.get(text)
  if (!Array.isArray(mapped) || mapped.length !== 1 || mapped[0] !== after.firstChild) return
  const anchor = createRelativePositionFromTypeIndex(text, cursor.parentOffset, -1)
  return textCaret(anchor, cursor.pos)
}

function textCaret(anchor: ReturnType<typeof createRelativePositionFromTypeIndex>, pos: number) {
  return {
    type: 'text' as const, depth: undefined, anchor, head: anchor,
    absAnchor: pos, absHead: pos, bookmark: undefined,
  }
}

// @tiptap/y-tiptap 3.3.3 supplies verified local transactions to this
// binding hook inside its own mutex and undo-aware Yjs transaction. Reuse
// the library's text reconciliation and selection capture at paragraph scope
// instead of building alignment anchors for every sibling on every key.
export function liveParagraphPlugin() {
  return new Plugin({
    key,
    view(view) {
      const binding = ySyncPluginKey.getState(view.state)?.binding
      if (!binding || typeof binding._prosemirrorChanged !== 'function') return {}
      const original = binding._prosemirrorChanged
      const update: typeof original = (doc, changes) => {
        const sync = ySyncPluginKey.getState(view.state)
        if (view.state.doc !== doc || binding.prosemirrorView !== view ||
            sync?.binding !== binding || sync.isChangeOrigin || sync.isUndoRedoOperation ||
            sync.snapshot != null || sync.prevSnapshot != null || binding.invalidContentError !== null)
          return original.call(binding, doc, changes)
        // Focus, caret and awareness changes can call the binding with the very
        // same immutable document. A remote transaction clears this mapping.
        if (!changes && binding.mapping.get(binding.type) === doc && binding.type.length === doc.childCount) {
          // A collapsed text selection has identical endpoints. Resolve it
          // once against this transaction's mapping, never a prior snapshot.
          const selection = view.state.selection
          binding.beforeTransactionSelection = selection instanceof TextSelection && selection.$cursor
            ? textCaret(absolutePositionToRelativePosition(selection.head, binding.type, binding.mapping), selection.head)
            : getRelativeSelection(binding, view.state)
          return
        }
        const target = changes?.length === 1 && changes[0].doc === doc && paragraph(binding, changes[0])
        if (!target) return original.call(binding, doc, changes)
        binding.doc.transact(() => {
          binding.mapping.set(binding.type, doc)
          if (!appendPlain(binding, target)) updateYFragment(binding.doc, target.element, target.after, binding)
          binding.beforeTransactionSelection = paragraphCaret(binding, target, view.state.selection)
            ?? getRelativeSelection(binding, view.state)
        }, ySyncPluginKey)
      }
      binding._prosemirrorChanged = update
      return {
        destroy() {
          if (binding._prosemirrorChanged === update) binding._prosemirrorChanged = original
        },
      }
    },
  })
}
