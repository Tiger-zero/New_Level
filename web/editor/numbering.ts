import type { Node } from '@tiptap/pm/model'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view'
import type { Chapter } from './sections'

export type HeadingNumbers = ReadonlyMap<string, string> | null

// Count actual children, including hidden ones. H1 → H4 → H2 gives 1, 1.1,
// 1.2 without inventing missing ancestors or restarting at the same parent.
export function chapterNumbers(items: Chapter[]) {
  const counts = new Map<string | null, number>()
  const numbers = new Map<string, string>()
  for (const {id, parent} of items) {
    const n = (counts.get(parent) ?? 0) + 1
    counts.set(parent, n)
    numbers.set(id, parent ? numbers.get(parent) + '.' + n : String(n))
  }
  return numbers
}

type Numbering = {numbers: HeadingNumbers, decorations: DecorationSet}
const key = new PluginKey<Numbering>('chapter-numbers')

// Outline positions can predate inline edits. Match by stable ID in the
// live document and use view-only attributes, never editable number text.
function decorate(doc: Node, numbers: HeadingNumbers) {
  if (!numbers?.size) return {numbers, decorations: DecorationSet.empty}
  const marks: Decoration[] = []
  doc.forEach((node, pos) => {
    if (node.type.name !== 'heading') return
    const label = numbers.get(node.attrs.id)
    if (label) marks.push(Decoration.node(pos, pos + node.nodeSize, {'data-chapter-number': label}))
  })
  return {numbers, decorations: DecorationSet.create(doc, marks)}
}

export function numberingPlugin() {
  return new Plugin<Numbering>({
    key,
    state: {
      init: () => ({numbers: null, decorations: DecorationSet.empty}),
      apply(tr, old) {
        const numbers = tr.getMeta(key) as HeadingNumbers | undefined
        if (numbers !== undefined) return decorate(tr.doc, numbers)
        if (!tr.docChanged || !old.numbers?.size) return old
        // Typing only shifts existing decorations. A whole-node replacement
        // can discard a decoration while keeping the very same heading ID.
        let removed = false
        const decorations = old.decorations.map(tr.mapping, tr.doc, {onRemove: () => { removed = true }})
        return removed ? decorate(tr.doc, old.numbers) : {numbers: old.numbers, decorations}
      },
    },
    props: { decorations(state) { return key.getState(state)?.decorations } },
  })
}

export function applyNumbers(view: EditorView, numbers: HeadingNumbers) {
  const old = key.getState(view.state)?.numbers
  if (old === numbers) return
  if (numbers && old && numbers.size === old.size) {
    let changed = false
    for (const [id, label] of numbers) {
      if (old.get(id) !== label) { changed = true; break }
    }
    if (!changed) return
  }
  view.dispatch(view.state.tr.setMeta(key, numbers))
}
