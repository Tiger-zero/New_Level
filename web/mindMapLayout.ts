import type { JSONContent } from '@tiptap/core'
import type { Doc } from './data'

export type Topic = { id:string; label:string; level:number; children:Topic[] }

// Only direct headings divide a document. Match the editor's behavior when
// a heading skips a level, including when several headings share a title.
export function outlineTree(doc:Doc, title:string) {
  const root:Topic = { id:'', label:title, level:0, children:[] }
  const ancestors = [root]
  const parents = new Set<string>()
  let count = 0, maxDepth = 0
  for (const node of doc.content as JSONContent[]) {
    if (node.type !== 'heading' || !node.attrs?.id) continue
    const level = Number(node.attrs.level)
    if (!Number.isInteger(level) || level<1 || level>6) continue
    while (ancestors.at(-1)!.level >= level) ancestors.pop()
    const label = node.content?.map(n => n.text || (n.type==='hardBreak' ? ' ' : '')).join('').trim()
    const topic:Topic = { id:node.attrs.id, label:label || '未命名章节', level, children:[] }
    const parent = ancestors.at(-1)!
    if (parent.id) parents.add(parent.id)
    parent.children.push(topic)
    maxDepth = Math.max(maxDepth,ancestors.length)
    ancestors.push(topic)
    count++
  }
  return {root, parents, count, maxDepth}
}

// Depth counts visible nesting, not heading rank. H1 → H4 has two levels.
export function foldToDepth(root:Topic, limit:number) {
  const folded=new Set<string>()
  function visit(topic:Topic,depth:number) {
    if (!topic.children.length) return
    if (depth>=limit && topic.id) folded.add(topic.id)
    for (const child of topic.children) visit(child,depth+1)
  }
  visit(root,0)
  return folded
}

export type Placed = { topic:Topic; depth:number; branch:number; row:number; parent?:Placed }
// Each visible leaf owns one row, with its parent midway between the first
// and last child. The traversal order also gives a usable linear outline.
export function placeTopics(root:Topic, folded:Set<string>) {
  const positions:Placed[] = []
  let rows=0, columns=0
  function place(topic:Topic, depth:number, branch:number, parent?:Placed) {
    const current:Placed = { topic, depth, branch, row:0, parent }
    positions.push(current)
    columns = Math.max(columns,depth+1)
    if (folded.has(topic.id) || !topic.children.length) {
      current.row = rows++
    } else {
      const children = topic.children.map((child,i):number => place(child,depth+1,depth ? branch : i,current))
      current.row = (children[0] + children.at(-1)!)/2
    }
    return current.row
  }
  place(root,0,-1)
  const uniform=positions.every(p=>!folded.has(p.topic.id) || p.depth===columns-1)
  return {positions,rows,columns,level:uniform ? columns-1 : undefined}
}
