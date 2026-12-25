import {useState} from 'react'
import {Fragment} from '@tiptap/pm/model'
import type {Editor} from '@tiptap/core'
import type {Doc} from './data'
import {duplicateFragment,blockOffset} from './editor/sections'
import {commitBlock} from './editor/blockActions'

function label(n:Doc['content'][number]):string {
  if(n.type==='hardBreak')return '\n'
  return n.text??n.attrs?.name??n.attrs?.alt??n.content?.map(label).join(n.type==='paragraph'||n.type==='heading'?'':'\n')??''
}

export function HistoryExtract({doc,editor,close}:{doc:Doc,editor:Editor|null,close:()=>void}){
  const [choice,setChoice]=useState(0)
  const [notice,setNotice]=useState('')
  const block=doc.content[choice]??doc.content[0]
  const text=label(block)
  const live=editor&&!editor.isDestroyed?editor:null
  const pos=live&&block.attrs?.id?blockOffset(live.state.doc,block.attrs.id):null
  const current=pos===null?null:live?.state.doc.nodeAt(pos)
  async function copy(){
    try {await navigator.clipboard.writeText(text);setNotice('已复制旧版文字。')}
    catch{setNotice('请在上方选中旧版文字并手动复制。')}
  }
  function insert(){
    if(!live?.isEditable || live.isDestroyed)return
    try{
      const {state,view}=live
      const from=state.selection.$from
      const at=from.depth?from.after(1):from.pos
      const fragment=duplicateFragment(Fragment.from(state.schema.nodeFromJSON(block)))
      const tr=state.tr.insert(at,fragment)
      if(!tr.docChanged)throw Error()
      commitBlock(view,tr)
      close()
      live.commands.focus()
    }catch{setNotice('此位置无法插入，请换一个段落。')}
  }
  return <details className="tf-extract"><summary>找回单个内容块</summary>
    <select aria-label="选择历史内容块" value={choice} onChange={e=>{setChoice(+e.target.value);setNotice('')}}>
      {doc.content.map((n,i)=><option key={i} value={i}>{i+1} · {label(n).slice(0,55)||n.type}</option>)}
    </select>
    <small>历史内容</small><pre>{text||'非文字内容 · '+block.type}</pre>
    <small>当前内容</small><pre>{current?label(current.toJSON())||'非文字内容':'当前页面已无此块'}</pre>
    <div className="tf-tabs"><button onClick={copy} disabled={!text}>复制旧版文字</button>
      <button disabled={!live?.isEditable} onClick={insert}>在当前块后插入副本</button></div>
    <p className="tf-muted">{notice||(!live?.isEditable?'只读时可以复制文字。':'保留后续修改，插入后可以撤销。')}</p></details>
}
