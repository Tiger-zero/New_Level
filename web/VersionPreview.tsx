import { EditorContent, useEditor } from '@tiptap/react'
import { useLayoutEffect, useState } from 'react'
import { manuscriptExtensions } from './editor/schema'
import type { Doc } from './data'

type Props = {
  doc: Doc
  reference?: { block?: string }
  onMerge?: (doc: Doc) => void
  onView?: (root: HTMLElement) => void
}

export default function VersionPreview({ doc, onMerge, reference, onView }: Props) {
  const [changed, setChanged] = useState(false)
  const editor = useEditor({
    immediatelyRender: false,
    content: doc,
    extensions: manuscriptExtensions,
    editable: !!onMerge,
    shouldRerenderOnTransaction: false,
    editorProps: {
      attributes: { 'aria-label': onMerge ? '编辑合并稿' : reference ? '参考页正文' : '版本正文', lang: 'zh-CN' },
    },
    onUpdate: () => setChanged(true),
  })
  useLayoutEffect(() => {
    if (editor) onView?.(editor.view.dom)
  }, [editor,onView])
  const [missing, setMissing] = useState(false)
  useLayoutEffect(() => {
    if (!editor || !reference?.block) return
    const target = editor.view.dom.querySelector<HTMLElement>('[data-id="' + CSS.escape(reference.block) + '"]')
    setMissing(!target)
    if (!target) return
    target.classList.add('ws-reference-target')
    target.scrollIntoView({block:'center'})
    return () => {target.classList.remove('ws-reference-target')}
  }, [editor, reference])
  return (
    <>
      {missing && <p role="status">来源段落已移除。</p>}
      <EditorContent className="ws-preview" editor={editor} />
      {onMerge && (
        <button
          className="ws-primary"
          disabled={!editor || !changed}
          onClick={() => editor && onMerge(editor.getJSON() as Doc)}
        >
          采用合并稿并保存
        </button>
      )}
    </>
  )
}
