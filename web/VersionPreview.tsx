import { EditorContent, useEditor } from '@tiptap/react'
import { useState } from 'react'
import { manuscriptExtensions } from './editor/schema'
import type { Doc } from './data'

export default function VersionPreview({ doc, onMerge }: { doc: Doc; onMerge?: (doc: Doc) => void }) {
  const [changed, setChanged] = useState(false)
  const editor = useEditor({
    immediatelyRender: false,
    content: doc,
    extensions: manuscriptExtensions,
    editable: !!onMerge,
    shouldRerenderOnTransaction: false,
    editorProps: {
      attributes: { 'aria-label': onMerge ? '编辑合并稿' : '版本正文', lang: 'zh-CN' },
    },
    onUpdate: () => setChanged(true),
  })
  return (
    <>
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
