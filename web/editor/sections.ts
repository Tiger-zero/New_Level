import type { Node as DocNode } from '@tiptap/pm/model'
import { Fragment } from '@tiptap/pm/model'
import { closeHistory } from '@tiptap/pm/history'
import { Plugin, PluginKey, TextSelection, type Transaction } from '@tiptap/pm/state'
import { ReplaceStep } from '@tiptap/pm/transform'
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view'
import { uuid } from '../uuid.js'
import { isRemotePlainParagraph } from './remoteParagraph.js'

export interface Chapter {
  id: string
  title: string
  level: number
  parent: string | null
  start: number
  end: number
}

// Only a heading directly under the document starts a chapter. Table cells,
// blockquotes and list items may contain headings without ending a chapter.
export function chapters(doc: DocNode): Chapter[] {
  const result: Chapter[] = []
  const ancestors: Chapter[] = []
  doc.forEach((node, start) => {
    if (node.type.name !== 'heading') return
    const level = Number(node.attrs.level)
    while (ancestors.length && ancestors[ancestors.length - 1].level >= level) {
      ancestors.pop()!.end = start
    }
    const item = {
      id: String(node.attrs.id || ''), title: node.textContent || '未命名章节',
      level, parent: ancestors.at(-1)?.id ?? null, start, end: doc.content.size,
    }
    ancestors.push(item)
    result.push(item)
  })
  return result
}

// Build navigation and reorder targets in one pass. A skipped heading level
// starts a separate sibling group, even when the parent is the same.
export function outlineRows(items: Chapter[], folded: Set<string>) {
  const hidden = new Set<string>()
  const depths = new Map<string, number>()
  const groups = new Map<string, Chapter[]>()
  const rows = []
  for (const chapter of items) {
    const { id, parent, level } = chapter
    if (parent && (folded.has(parent) || hidden.has(parent))) {
      hidden.add(id)
      continue
    }
    const depth = parent ? (depths.get(parent) ?? 0) + 1 : 0
    depths.set(id, depth)
    const key = (parent ?? '') + ':' + level
    const siblings = groups.get(key) ?? []
    if (!siblings.length) groups.set(key, siblings)
    rows.push({ chapter, depth, siblings, index: siblings.length })
    siblings.push(chapter)
  }
  return rows
}

// The unfolded top-level headings are in document order. Measure the live
// positions (images and line wrapping can shift them) in logarithmic time.
export function headingAtLine(headings: readonly HTMLElement[], line: number) {
  let lo = 0, hi = headings.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    const heading = headings[mid]
    if (!heading.isConnected) return
    if (heading.getBoundingClientRect().top <= line) lo = mid + 1
    else hi = mid
  }
  return headings[Math.max(0, lo - 1)]
}

export function blockOffset(doc: DocNode, id: string): number | null {
  let found: number | null = null
  doc.descendants((node, pos) => {
    if (found !== null) return false
    if (node.attrs.id === id) { found = pos; return false }
    return true
  })
  return found
}

export function moveSection(view: EditorView, sourceId: string, targetId: string, after: boolean): boolean {
  const index = chapters(view.state.doc)
  const source = index.find(s => s.id === sourceId)
  const target = index.find(s => s.id === targetId)
  if (!source || !target || target.id === source.id || target.level !== source.level || target.parent !== source.parent) return false
  return moveRange(view, source.start, source.end, after ? target.end : target.start)
}

export function moveRange(view: EditorView, from: number, to: number, dest: number): boolean {
  if (dest >= from && dest <= to) return false
  const { state } = view
  const moved = state.doc.content.cut(from, to)
  const tr = closeHistory(state.tr)
  tr.delete(from, to)
  const position = dest > to ? dest - (to - from) : dest
  tr.insert(position, moved)
  tr.setSelection(TextSelection.near(tr.doc.resolve(position + 1)))
  view.dispatch(tr)
  // Both boundaries matter: subsequent typing must not join the move.
  view.dispatch(closeHistory(view.state.tr))
  return true
}

// Plain typing, IME commits and deletions contained within one text block.
export function editedTextPath(tr: Transaction): number[] | undefined {
  const step = tr.steps[0]
  if (tr.steps.length !== 1 || !(step instanceof ReplaceStep)) return
  const from = tr.before.resolve(step.from)
  if (!from.parent.isTextblock || !from.sameParent(tr.before.resolve(step.to))) return
  if (step.slice.openStart || step.slice.openEnd || step.slice.content.content.some(n => !n.isInline)) return
  return Array.from({ length: from.depth }, (_, depth) => from.index(depth))
}

// The ID extension normally rebuilds a Transform to rediscover changed nodes.
// A closed inline replacement inside one identified top-level paragraph can
// neither insert a block nor change an ID. Never skip Yjs initialization.
export function keepsParagraphId(transactions: readonly Transaction[]) {
  if (transactions.length !== 1) return false
  const tr = transactions[0]
  if (tr.getMeta('y-sync$')) return false
  const path = editedTextPath(tr)
  if (path?.length !== 1) return false
  const paragraph = tr.before.child(path[0])
  return paragraph.type.name === 'paragraph' && !!paragraph.attrs.id && paragraph.sameMarkup(tr.doc.child(path[0]))
}

// Table repair normally compares siblings across the whole document. Only
// a top-level paragraph and an ordinary text caret can skip both that scan
// and table selection normalization.
export function keepsTables(transactions: readonly Transaction[]) {
  if (transactions.length !== 1) return false
  const tr = transactions[0]
  const caret = tr.selection instanceof TextSelection && tr.selection.$cursor
  return !!caret && caret.depth === 1 && caret.parent.type.name === 'paragraph' &&
    (keepsParagraphId(transactions) || isRemotePlainParagraph(tr))
}

const foldKey = new PluginKey<{ ids: Set<string>, decorations: DecorationSet }>('chapter-fold')

function foldDecorations(doc: DocNode, ids: Set<string>) {
  if (!ids.size) return DecorationSet.empty
  const marks: Decoration[] = []
  let hiddenTo = -1
  const ranges = new Map(chapters(doc).map(s => [s.start, s.end]))
  doc.forEach((node, pos) => {
    if (pos < hiddenTo) marks.push(Decoration.node(pos, pos + node.nodeSize, { class: 'editor-fold-hidden' }))
    if (ids.has(node.attrs.id) && ranges.has(pos)) {
      hiddenTo = Math.max(hiddenTo, ranges.get(pos)!)
      marks.push(Decoration.node(pos, pos + node.nodeSize, { 'data-folded': 'true' }))
    }
  })
  return DecorationSet.create(doc, marks)
}

export function foldPlugin() {
  return new Plugin({
    key: foldKey,
    state: {
      init: () => ({ ids: new Set<string>(), decorations: DecorationSet.empty }),
      apply(tr, old) {
        const ids = tr.getMeta(foldKey) as Set<string> | undefined
        if (!ids && (!tr.docChanged || !old.ids.size)) return old
        if (!ids && (editedTextPath(tr) || isRemotePlainParagraph(tr))) {
          // Replacing a hidden paragraph removes its own node decoration.
          let removed = false
          const decorations = old.decorations.map(tr.mapping, tr.doc, {onRemove: () => { removed = true }})
          if (!removed) return { ids: old.ids, decorations }
        }
        return { ids: ids ?? old.ids, decorations: foldDecorations(tr.doc, ids ?? old.ids) }
      },
    },
    props: { decorations(state) { return foldKey.getState(state)?.decorations } },
  })
}
export function applyFold(view: EditorView, ids: Set<string>) {
  view.dispatch(view.state.tr.setMeta(foldKey, ids))
}

export const pendingKey = new PluginKey<Map<string, number>>('upload-positions')
export function uploadPositions() {
  return new Plugin({
    key: pendingKey,
    state: {
      init: () => new Map<string, number>(),
      apply(tr, old) {
        const change = tr.getMeta(pendingKey) as { id: string, pos?: number } | undefined
        if (!tr.docChanged && !change) return old
        const next = new Map<string, number>()
        for (const [id, pos] of old) next.set(id, tr.mapping.map(pos))
        if (change?.pos !== undefined) next.set(change.id, change.pos)
        else if (change) next.delete(change.id)
        return next
      },
    },
  })
}

// Used for duplicating a block, including links between nodes in the copy.
export function duplicateFragment(fragment: Fragment) {
  const ids = new Map<string, string>()
  fragment.descendants(node => {
    if (node.attrs.id) ids.set(node.attrs.id, uuid())
  })
  function copy(content: Fragment): Fragment {
    const nodes: DocNode[] = []
    content.forEach(node => {
      const marks = node.marks.map(mark => {
        if (mark.type.name !== 'link') return mark
        const href = String(mark.attrs.href || '')
        const hash = href.lastIndexOf('#b-')
        if (hash < 0) return mark
        const id = ids.get(href.slice(hash + 3))
        return id ? mark.type.create({ ...mark.attrs, href: '#b-' + id }) : mark
      })
      nodes.push(node.isText ? node.mark(marks) : node.type.create(
        node.attrs.id ? { ...node.attrs, id: ids.get(node.attrs.id) } : node.attrs,
        copy(node.content), marks,
      ))
    })
    return Fragment.from(nodes)
  }
  return copy(fragment)
}
