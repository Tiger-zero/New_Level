import { TextSelection } from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'

const margin = { top: 84, bottom: 12, left: 0, right: 0 }

// ProseMirror checks the caret and each ancestor's scroll position, even
// for a simple keystroke in the middle of a fully visible line. Only answer
// for a native caret in the same plain paragraph, inside the owner scroller.
function paragraphInView(view: EditorView) {
  const {selection} = view.state
  if (view.composing || !(selection instanceof TextSelection) || !selection.$cursor) return false
  const {$from} = selection
  if ($from.depth !== 1 || $from.parent.type.name !== 'paragraph' || !$from.parent.attrs.id) return false
  const doc = view.dom.ownerDocument
  const native = doc.getSelection()
  const focus = native?.focusNode
  if (!native?.isCollapsed || !focus || focus.nodeType !== Node.TEXT_NODE) return false
  const p = focus.parentElement
  if (!p || p.tagName !== 'P' || p.parentElement !== view.dom || p.dataset.id !== $from.parent.attrs.id) return false
  const frame = view.dom.closest('.ws-document')
  const win = doc.defaultView
  if (!frame || !win) return false
  const viewport = win.visualViewport
  if (viewport && (viewport.scale !== 1 || viewport.offsetTop || viewport.offsetLeft)) return false
  const box = p.getBoundingClientRect(), bounds = frame.getBoundingClientRect()
  return box.height > 0 && box.width > 0 &&
    box.top >= Math.max(bounds.top, 0) + margin.top &&
    box.bottom <= Math.min(bounds.bottom, viewport?.height ?? win.innerHeight) - margin.bottom &&
    box.left >= Math.max(bounds.left, 0) && box.right <= Math.min(bounds.right, viewport?.width ?? win.innerWidth)
}

export const manuscriptScroll = {
  scrollThreshold: { top: 76, bottom: 5, left: 0, right: 0 },
  scrollMargin: margin,
  handleScrollToSelection: paragraphInView,
}
