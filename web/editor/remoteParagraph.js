// @ts-check
import { TextSelection } from '@tiptap/pm/state'
import { ReplaceStep } from '@tiptap/pm/transform'

/** @param {import('@tiptap/pm/model').Node} node */
function plain(node) {
  const text = node.firstChild
  return !text || (node.childCount === 1 && text.isText && !text.marks.length)
}

// Yjs projects changed top-level children as whole replacements. A whole
// replacement can drop decorations *inside* that block, unlike a text edit.
// Only reuse indexes for which this paragraph has no local decorations.
/** @param {import('@tiptap/pm/state').Transaction} tr */
export function isRemotePlainParagraph(tr) {
  const sync = tr.getMeta('y-sync$')
  if (!sync?.isChangeOrigin || sync.isUndoRedoOperation || sync.binding ||
      sync.snapshot || sync.prevSnapshot || sync.restore || tr.getMeta('appendedTransaction')) return false
  const step = tr.steps[0]
  if (tr.steps.length !== 1 || !(step instanceof ReplaceStep) || step.slice.openStart ||
      step.slice.openEnd || step.slice.content.childCount !== 1 ||
      tr.before.childCount !== tr.doc.childCount ||
      !(tr.selection instanceof TextSelection) || !tr.selection.empty || tr.storedMarks?.length) return false
  const from = tr.before.resolve(step.from)
  if (from.depth || from.index() >= tr.before.childCount) return false
  const before = tr.before.child(from.index()), after = tr.doc.child(from.index())
  return step.to === step.from + before.nodeSize && before.type.name === 'paragraph' &&
    typeof before.attrs.id === 'string' && before.attrs.id !== '' && before.sameMarkup(after) && !before.marks.length &&
    plain(before) && plain(after)
}
