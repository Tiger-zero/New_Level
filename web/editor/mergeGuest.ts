import { Fragment, type Node } from '@tiptap/pm/model'

function uniqueBlocks(doc: Node) {
  const seen = new Set<string>()
  let valid = true
  doc.descendants(node => {
    if (!valid || node.isInline) return false
    const id = node.attrs.id
    if (typeof id !== 'string' || !id.trim() || seen.has(id.toLowerCase())) valid = false
    else seen.add(id.toLowerCase())
    return !node.isTextblock
  })
  return valid
}

function pick(base: Node, local: Node, remote: Node): Node | null {
  if (local.eq(remote) || base.eq(remote)) return local
  if (base.eq(local)) return remote
  return null
}

// Never infer identity from the position alone. Even a subtree changed by
// only one writer must keep its shape when both writers changed the document.
function combine(base: Node, local: Node, remote: Node): Node | null {
  if (base.type !== local.type || base.type !== remote.type ||
      base.attrs.id !== local.attrs.id || base.attrs.id !== remote.attrs.id) return null
  // Text, marks and hard breaks in one paragraph form a single unit.
  if (base.isTextblock || base.isLeaf) return pick(base, local, remote)
  if (base.childCount !== local.childCount || base.childCount !== remote.childCount) return null
  let source = base
  if (!base.sameMarkup(local) || !base.sameMarkup(remote)) {
    // A task's checkbox belongs to its container. Don't combine a changed
    // checkbox with another writer's edit to the task it describes.
    if (base.type.name !== 'taskItem') return null
    const task = pick(base, local, remote)
    if (!task) return null
    source = task
  }
  const children: Node[] = []
  for (let i = 0; i < base.childCount; i++) {
    const child = combine(base.child(i), local.child(i), remote.child(i))
    if (!child) return null
    children.push(child)
  }
  return source.copy(Fragment.fromArray(children))
}

/** Return a proposal for explicit review. Null means manual reconciliation. */
export function mergeGuest(base: Node, local: Node, remote: Node): Node | null {
  if (![base, local, remote].every(uniqueBlocks)) return null
  return pick(base, local, remote) ?? combine(base, local, remote)
}
