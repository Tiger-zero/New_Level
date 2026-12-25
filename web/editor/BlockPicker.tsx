import { useEffect, useRef, useState } from 'react'
import type { Editor } from '@tiptap/core'
import type { Node } from '@tiptap/pm/model'
import Dialog from '../Dialog'
import { PersonalLists } from './PersonalLists'
import { commitBlock, conversions, convertBlock, insertSnippet, snippets } from './blockActions'

export type PickBlock = { doc: Node } & (
  { kind: 'snippet', from: number, to: number } |
  { kind: 'convert', at: number }
)

export function BlockPicker({ editor, request, close }: {
  editor: Editor, request: PickBlock, close: () => void,
}) {
  const [error, setError] = useState('')
  const isSnippet = request.kind === 'snippet'
  const choices = isSnippet ? snippets.map(s => s.title) : conversions.map(c => c[1])
  const source = !isSnippet && request.doc.nodeAt(request.at)
  const current = source && (source.type.name === 'heading' ? 'h' + source.attrs.level : source.type.name)
  const [index,setIndex] = useState(current === 'paragraph' ? 1 : 0)
  const list = useRef<HTMLDivElement>(null)
  useEffect(() => { list.current?.querySelector<HTMLButtonElement>('button:enabled')?.focus() },[])
  function choose(i: number) {
    const {state,view} = editor
    // Never replace text by a positional range captured before a remote edit.
    if (!editor.isEditable || state.doc !== request.doc) {
      setError('正文已更新，请关闭后重新选择位置。')
      return
    }
    const tr = request.kind === 'snippet'
      ? insertSnippet(state,request.from,request.to,snippets[i])
      : convertBlock(state,request.at,conversions[i][0])
    if (!tr?.docChanged) return setError('这个位置暂不支持该操作。')
    commitBlock(view,tr)
    close()
  }
  return <Dialog title={isSnippet ? '插入常用清单' : '转换为'} close={close}>
    <div ref={list} className="ws-list block-picker" onKeyDown={e => {
      if (e.nativeEvent.isComposing || !['ArrowUp','ArrowDown'].includes(e.key)) return
      e.preventDefault()
      const buttons = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled'))
      const step = e.key === 'ArrowUp' ? -1 : 1
      buttons[(buttons.indexOf(document.activeElement as HTMLButtonElement)+buttons.length+step)%buttons.length]?.focus()
    }}>
      {choices.map((label,i) => {
        const active = !isSnippet && current === conversions[i][0]
        return <button key={label} autoFocus={i === (current === 'paragraph' ? 1 : 0)}
          disabled={active} aria-pressed={index === i && !active} onFocus={() => setIndex(i)}
          onClick={() => choose(i)}>
          {label}{active && '（当前类型）'}
          {isSnippet && <small>{snippets[i].items.join(' · ')}</small>}
        </button>
      })}
    </div>
    {error && <p role="alert">{error}</p>}
    <small>↑ ↓ 选择 · 回车确认 · Esc 取消</small>
    {request.kind==='snippet' && <PersonalLists editor={editor} request={request} close={close}/>}
  </Dialog>
}
