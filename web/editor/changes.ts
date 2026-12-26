import type { Node as PMNode } from '@tiptap/pm/model'
import type { Doc } from '../data'

// The path identifies the parent of a contiguous splice. Plain typing inside
// a list or table replaces just the text block, not the whole list or table.
export type BlockEdit = { path?: number[]; from: number; removed: number; blocks: any[] }

// applyEdit preserves object identity outside the changed branch. Compare once
// at flush time; reorders, nested edits and restored drafts use a full save.
export function paragraphPatch(base: Doc, next: Doc) {
  const count = base.content.length
  if (count !== next.content.length) return
  const paragraphs: {index: number, block: Doc['content'][number]}[] = []
  for (let index = 0; index < count; index++) {
    const old = base.content[index], block = next.content[index]
    if (old === block) continue
    if (old.type !== 'paragraph' || block.type !== 'paragraph' ||
        !old.attrs?.id || old.attrs.id !== block.attrs?.id || paragraphs.length >= 64) return
    paragraphs.push({ index, block })
  }
  if (paragraphs.length && paragraphs.length < count) return { paragraphs }
}

export function blockEdit(before: PMNode, after: PMNode, textPath?: number[]): BlockEdit | undefined {
  if (textPath) {
    const from = textPath[textPath.length - 1]
    const path = textPath.slice(0, -1)
    const parent = path.reduce((node, i) => node.child(i), after)
    return { path, from, removed: 1, blocks: [parent.child(from).toJSON()] }
  }
  // Structural edits and plugin-appended transactions can change several
  // blocks, including IDs outside the original step. Use the final document.
  let from = 0, oldEnd = before.childCount, newEnd = after.childCount
  while (from < oldEnd && from < newEnd && before.child(from) === after.child(from)) from++
  while (oldEnd > from && newEnd > from && before.child(oldEnd - 1) === after.child(newEnd - 1)) {
    oldEnd--
    newEnd--
  }
  if (oldEnd === from && newEnd === from) return
  const blocks = []
  for (let i = from; i < newEnd; i++) blocks.push(after.child(i).toJSON())
  return { from, removed: oldEnd - from, blocks }
}

// A positional patch is only safe on the matching branch. Check every
// ancestor and both neighbors of the splice, including for pure insertions.
export function matchesEdit(doc: Doc, before: PMNode, edit: BlockEdit): boolean {
  let blocks = doc.content
  let parent = before
  for (const i of edit.path ?? []) {
    if (blocks.length !== parent.childCount) return false
    parent = parent.child(i)
    if (blocks[i].attrs?.id !== parent.attrs.id || !Array.isArray(blocks[i].content)) return false
    blocks = blocks[i].content
  }
  if (blocks.length !== parent.childCount) return false
  const end = Math.min(blocks.length, edit.from + edit.removed + 1)
  for (let i = Math.max(0, edit.from - 1); i < end; i++) {
    if (blocks[i].attrs?.id !== parent.child(i).attrs.id) return false
  }
  return true
}

// Keep in-flight requests and previous checkpoints immutable. Only the
// ancestors on the edited branch need new arrays.
export function applyEdit(doc: Doc, { path = [], from, removed, blocks }: BlockEdit): Doc {
  function splice(content: any[], depth: number): any[] {
    if (depth < path.length) {
      const next = content.slice()
      const i = path[depth], parent = content[i]
      next[i] = { ...parent, content: splice(parent.content, depth + 1) }
      return next
    }
    if (removed === 1 && blocks.length === 1) {
      const next = content.slice()
      next[from] = blocks[0]
      return next
    }
    return content.slice(0, from).concat(blocks, content.slice(from + removed))
  }
  return { ...doc, content: splice(doc.content, 0) }
}
