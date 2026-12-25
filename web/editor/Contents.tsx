import { createContext, useContext, useMemo } from 'react'
import { InputRule, Node } from '@tiptap/core'
import { NodeViewWrapper, ReactNodeViewRenderer, useEditorState, type NodeViewProps } from '@tiptap/react'
import { TextSelection, type Transaction } from '@tiptap/pm/state'
import { blockOffset, chapters, outlineRows, type Chapter } from './sections'
import type { HeadingNumbers } from './numbering'
import { uuid } from '../uuid.js'
import { Icon } from './icons'

type Navigation = { items: Chapter[], jump: (id: string) => void, numbers?: HeadingNumbers }
export const ContentsNavigation = createContext<Navigation | null>(null)

function Entries({items, jump, numbers}: Navigation) {
  const rows = useMemo(() => outlineRows(items, new Set()), [items])
  return <>
    <div className="editor-contents-caption"><Icon name="outline"/>页面目录</div>
    {!rows.length && <p>添加标题后，目录会自动更新。</p>}
    {rows.map(({chapter, depth}) =>
      <button type="button" key={chapter.id} data-chapter-number={numbers?.get(chapter.id)} style={{paddingInlineStart: 8 + 16 * depth}}
        onMouseDown={e => e.preventDefault()} onClick={() => jump(chapter.id)}>
        {chapter.title}
      </button>)}
  </>
}

// A version preview or merge draft has its own headings and scroll position.
function PreviewEntries({editor}: Pick<NodeViewProps,'editor'>) {
  const items = useEditorState({ editor, selector: ({editor}) => chapters(editor.state.doc) })
  return <Entries items={items} jump={id => {
    const pos = blockOffset(editor.state.doc,id)
    if (pos === null) return
    const heading = editor.view.nodeDOM(pos)
    if (heading instanceof HTMLElement) heading.scrollIntoView({block:'nearest'})
  }}/>
}

function ContentsView({editor}: NodeViewProps) {
  const navigation = useContext(ContentsNavigation)
  return <NodeViewWrapper as="nav" className="editor-contents" contentEditable={false} aria-label="页面目录">
    {navigation ? <Entries {...navigation}/> : <PreviewEntries editor={editor}/>}
  </NodeViewWrapper>
}

// Only insert between top-level blocks. Never replace selected text or an
// existing heading. Give the caret a place to continue after a final directory.
export function insertContents(tr: Transaction) {
  const { $from, empty } = tr.selection
  if ($from.depth > 1) return false
  const { tableOfContents, paragraph } = tr.doc.type.schema.nodes
  const block = tableOfContents.create({ id: uuid() })
  let at = $from.pos
  if ($from.depth === 1) {
    const p = $from.parent
    if (empty && p.type === paragraph && !p.content.size) {
      at = $from.before()
      tr.delete(at, $from.after())
    } else if (empty && p.type === paragraph && !$from.parentOffset) {
      at = $from.before()
    } else if (empty && p.type === paragraph && $from.parentOffset < p.content.size) {
      tr.split(at)
      at++
    } else at = $from.after()
  }
  tr.insert(at, block)
  const next = at + block.nodeSize
  if (tr.doc.resolve(next).nodeAfter?.type !== paragraph) tr.insert(next, paragraph.create())
  tr.setSelection(TextSelection.create(tr.doc, next + 1)).scrollIntoView()
  return true
}

export const ContentsBlock = Node.create({
  name: 'tableOfContents',
  atom: true,
  parseHTML() { return [{ tag: 'nav[data-page-contents]' }] },
  renderHTML({ HTMLAttributes }) { return ['nav', { ...HTMLAttributes, 'data-page-contents': '' }, '[toc]'] },
  renderText() { return '[toc]' },
  addNodeView() {
    return ReactNodeViewRenderer(ContentsView, { attrs: ({node}) => ({'data-id': node.attrs.id}) })
  },
  addInputRules() {
    return [new InputRule({
      find: /^\[toc\]$/i,
      handler({ state, range }) {
        const start = state.doc.resolve(range.from)
        if (start.depth !== 1 || start.parent.type.name !== 'paragraph' ||
            start.parentOffset || range.to !== start.end()) return null
        insertContents(state.tr.delete(range.from, range.to))
      },
    })]
  },
})
