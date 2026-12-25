import {useMemo, useState} from 'react'
import type {Editor} from '@tiptap/core'
import Dialog from '../Dialog'
import {commitBlock} from './blockActions'
import {insertFootnote, notesOf, type NoteRange} from './footnotes'
export type {NoteRange} from './footnotes'

export function FootnoteDialog({range,editor,close}:{range:NoteRange,editor:Editor,close:()=>void}) {
  const [reuse,setReuse]=useState('')
  const [text,setText]=useState('')
  const [error,setError]=useState('')
  const notes=useMemo(()=>Array.from(notesOf(range.doc).values()).sort((a,b)=>
    (a.number || Infinity)-(b.number || Infinity)),[range.doc])
  return <Dialog title="插入脚注" close={close}>
    <form className="tf-note-form" onSubmit={e=>{
      e.preventDefault()
      if (editor.isDestroyed || !editor.isEditable || editor.state.doc!==range.doc) {
        setError('正文已更新，请复制说明后重新选择引用位置。')
        return
      }
      const tr=insertFootnote(editor.state,range,reuse,text)
      if (!tr) return setError('请在正文段落或标题中插入脚注。')
      commitBlock(editor.view,tr)
      close()
      requestAnimationFrame(()=>{if (!editor.isDestroyed) editor.view.focus()})
    }}>
      {notes.length>0 && <label>复用脚注
        <select value={reuse} onChange={e=>setReuse(e.target.value)}>
          <option value="">新增一条脚注</option>
          {notes.map(note=><option key={note.id} value={note.id}>
            {note.number?'['+note.number+']':'未引用'} {note.text.slice(0,100) || '空白脚注'}
          </option>)}
        </select>
      </label>}
      {reuse ? <p>{notes.find(note=>note.id===reuse)?.text}</p> :
        <label>脚注内容<textarea autoFocus required rows={4} value={text} maxLength={4000}
          placeholder="填写出处或补充说明" onChange={e=>setText(e.target.value)}/></label>}
      <small>按引用顺序自动编号。说明可在页底编辑，分享后访客也能看到。</small>
      {error && <p role="alert">{error}</p>}
      <footer>
        <button type="button" onClick={close}>取消</button>
        <button className="ws-primary" disabled={!reuse && !text.trim()}>插入引用</button>
      </footer>
    </form>
  </Dialog>
}
