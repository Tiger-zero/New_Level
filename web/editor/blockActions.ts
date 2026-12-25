import { selectedRect, splitCell } from '@tiptap/pm/tables'
import { closeHistory } from '@tiptap/pm/history'
import { Fragment, Slice, type Node, type Schema } from '@tiptap/pm/model'
import { TextSelection, type EditorState, type Transaction } from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'
import { yUndoPluginKey } from '@tiptap/y-tiptap'
import { uuid } from '../uuid.js'

export const snippets = [
  { title: '每周巡检', items: ['检查磁盘空间', '确认备份完成', '查看系统日志'] },
  { title: '读书摘录', items: ['记录书名和页码', '摘录原文', '写下我的思考'] },
  { title: '会议跟进', items: ['整理会议结论', '确认负责人和截止日期', '跟进执行结果'] },
]

export function snippet(schema: Schema, preset: typeof snippets[number]) {
  // Presets contain only text. Generate every block afresh, including list
  // items and their children. Nothing is parsed as HTML or fetched remotely.
  const items = preset.items.map(label => schema.node('taskItem', {id: uuid(), checked: false},
    schema.node('paragraph', {id: uuid()}, schema.text(label))))
  return Fragment.from([
    schema.node('heading', {id: uuid(), level: 3}, schema.text(preset.title)),
    schema.node('taskList', {id: uuid()}, items),
  ])
}

export function insertSnippet(state: EditorState, from: number, to: number, preset: typeof snippets[number]) {
  return insertListFragment(state,from,to,snippet(state.schema,preset))
}

export function insertListFragment(state: EditorState, from: number, to: number, blocks: Fragment) {
  const $from = state.doc.resolve(from)
  const $to = state.doc.resolve(to)
  // Replace an empty standalone paragraph. Inside text, preserve the parts
  // on both sides of the caret (UniqueID remaps the new split paragraph).
  if ($from.sameParent($to) && $from.depth === 1 && $from.parent.type.name === 'paragraph'
      && !$from.parentOffset && $to.parentOffset === $to.parent.content.size) {
    from = $from.before()
    to = $to.after()
  }
  const tr = state.tr.replaceRange(from,to,new Slice(blocks,0,0))
  const tail = tr.mapping.map(to,1)
  tr.setSelection(TextSelection.near(tr.doc.resolve(tail),-1))
  return tr
}

export const conversions = [
  ['paragraph','正文'],['h1','一级标题'],['h2','二级标题'],['h3','三级标题'],
  ['h4','四级标题'],['h5','五级标题'],['h6','六级标题'],['blockquote','引用'],
  ['taskList','待办列表'],['bulletList','无序列表'],['orderedList','有序列表'],
]

export function canConvert(node?: Node | null) {
  return node?.type.name === 'paragraph' || node?.type.name === 'heading'
}

export function convertBlock(state: EditorState, at: number, key: string, typed?: {start:number, end:number}) {
  const source = state.doc.nodeAt(at)
  if (!source || !canConvert(source) || state.doc.resolve(at).depth ||
      !conversions.some(([type]) => type === key)) return
  const schema = state.schema
  // Carry the paragraph's anchor and all inline marks into the new block.
  const attrs = {id: source.attrs.id}
  let content = source.content
  if (typed) {
    const start = typed.start - at - 1, end = typed.end - at - 1
    if (start < 0 || start >= end || end > content.size) return
    const gap = start > 0 && source.textBetween(start-1,start) === ' ' ? 1 : 0
    content = content.cut(0,start-gap).append(content.cut(end))
  }
  const paragraph = schema.node('paragraph',attrs,content)
  let result: Node
  if (key.startsWith('h')) result = schema.node('heading',{...attrs,level:Number(key[1])},content)
  else if (key === 'paragraph') result = paragraph
  else if (key === 'blockquote') result = schema.node(key,{id:uuid()},paragraph)
  else result = schema.node(key,{id:uuid()},schema.node(key === 'taskList' ? 'taskItem' : 'listItem',{id:uuid()},paragraph))
  if (result.eq(source)) return
  const tr = state.tr.replaceWith(at, at + source.nodeSize,result)
  tr.setSelection(TextSelection.near(tr.doc.resolve(at + result.nodeSize),-1))
  return tr
}

// ProseMirror and Yjs each maintain their own grouping window.
export function commitBlock(view: EditorView, tr: Transaction) {
  const manager = yUndoPluginKey.getState(view.state)?.undoManager
  manager?.stopCapturing()
  view.dispatch(closeHistory(tr).scrollIntoView())
  manager?.stopCapturing()
  view.dispatch(closeHistory(view.state.tr))
}

// prosemirror-tables copies *all* attributes, including the original ID,
// into every new cell. The changes can be in separate transaction ranges
// so the per-range UniqueID plugin cannot always see the duplicates.
export function splitDistinctCells(view: EditorView) {
  if (!view.editable || !splitCell(view.state)) return false
  const {tableStart} = selectedRect(view.state)
  return splitCell(view.state, tr => {
    const ids = new Set<string>()
    tr.doc.nodeAt(tableStart-1)?.descendants((node,offset) => {
      if (node.type.spec.tableRole === 'row') return true
      if (ids.has(node.attrs.id)) tr.setNodeAttribute(tableStart+offset,'id',uuid())
      ids.add(node.attrs.id)
      return false
    })
    commitBlock(view,tr)
  })
}
