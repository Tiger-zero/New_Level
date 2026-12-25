import { useEffect, useRef, useState } from 'react'
import type { Editor } from '@tiptap/react'
import type { Node } from '@tiptap/pm/model'
import { TextSelection } from '@tiptap/pm/state'
import { uuid, type Doc, type Page } from '../data'
import Dialog from '../Dialog'
import { TemplatePicker, templateDoc } from '../Templates'
import { commitBlock } from './blockActions'

export type CreateChild = (title: string, doc?: Doc, key?: string) => Promise<string>
export type PageAction = {doc: Node, from:number, to:number} & (
  {kind:'reference', query:string} | {kind:'child', afterBlock?:boolean}
)

function ancestors(page:Page, pages:Map<string,Page>) {
  const result:Page[] = []
  const seen=new Set([page.id])
  let id=page.parentId
  while (id && !seen.has(id)) {
    seen.add(id)
    const parent=pages.get(id)
    if (!parent || parent.deletedAt) break
    result.unshift(parent)
    id=parent.parentId
  }
  return result
}

// Retain an immutable range across the dialog. Even a remote insertion into
// another block invalidates offsets. Never attach a link to an arbitrary range.
export function PageActions({editor, request, pages, parent, create, close, placed}: {
  editor: Editor, request:PageAction, pages:Map<string,Page>, parent:string,
  create?:CreateChild, close:()=>void, placed:(id:string, title:string, inserted:boolean)=>void,
}) {
  const reference=request.kind==='reference'
  const [text,setText]=useState(reference ? request.query : '')
  const [active,setActive]=useState(0)
  const [saving,setSaving]=useState(false)
  const [error,setError]=useState('')
  const last=useRef<{signature:string,key:string,doc?:Doc} | undefined>(undefined)
  const submitting=useRef(false)
  const hit=useRef<HTMLButtonElement>(null)
  const available=[...pages.values()].filter(p=>!p.deletedAt)
  const results=reference ? available.filter(p=>p.title.toLowerCase().includes(text.trim().toLowerCase())).slice(0,50) : []
  const existing=reference ? [] : available.filter(p=>p.parentId===parent && p.title===text.trim())
  useEffect(()=>{ hit.current?.scrollIntoView({block:'nearest'}) },[active,text])

  function insert(id:string,title:string) {
    const {doc,from,to}=request
    if (editor.isDestroyed) return
    if (!editor.isEditable || editor.state.doc!==doc) {
      if (reference) return setError('正文已更新，请重新选择要引用的文字。')
      placed(id,title,false)
      close()
      return
    }
    const {tr,schema}=editor.state
    const link=schema.mark('link',{href:'/p/'+id})
    if (reference) {
      tr.removeMark(from,to,schema.marks.link).addMark(from,to,link)
    } else {
      const label=schema.text(title,[link])
      if (request.afterBlock) tr.insert(from,schema.node('paragraph',{id:uuid()},label))
      else tr.replaceWith(from,to,label)
      const end=from+label.nodeSize+(request.afterBlock ? 1 : 0)
      tr.setSelection(TextSelection.create(tr.doc,end)).setStoredMarks([])
    }
    commitBlock(editor.view,tr.setMeta('preventAutolink',true))
    if (!reference) placed(id,title,true)
    close()
  }

  if (reference) return <Dialog title="引用页面" close={close}>
    <label>查找页面
      <input autoFocus type="search" placeholder="输入页名，回车引用" value={text}
        aria-controls="page-action-list" aria-activedescendant={results[active] ? 'page-action-'+active : undefined}
        onFocus={e=>e.currentTarget.select()}
        onChange={e=>{setText(e.target.value);setActive(0)}}
        onKeyDown={e=>{
          if (!results.length || e.nativeEvent.isComposing || e.keyCode===229) return
          if (e.key==='ArrowDown' || e.key==='ArrowUp') {
            e.preventDefault()
            setActive((active+(e.key==='ArrowDown'?1:-1)+results.length)%results.length)
          } else if (e.key==='Enter' && results[active]) {
            e.preventDefault()
            insert(results[active].id,results[active].title)
          }
        }}/>
    </label>
    <p className="ws-template-note">仅添加链接，保留原文和样式。</p>
    <div id="page-action-list" className="ws-list">
      {!results.length && <p>未找到页面，试试更短的关键词。</p>}
      {results.map((p,i)=><button key={p.id} ref={i===active?hit:null} aria-pressed={i===active}
        id={'page-action-'+i} onClick={()=>insert(p.id,p.title)}>{p.title}
        <small>{ancestors(p,pages).map(a=>a.title).join(' / ') || '根目录'}</small>
      </button>)}
    </div>
    {error && <p role="alert">{error}</p>}
  </Dialog>
  async function submit(form: FormData) {
    const title=text.trim()
    if (!create || submitting.current || !title) return
    submitting.current=true
    setSaving(true)
    setError('')
    try {
      // Keep the source snapshot AND key identical if the creation response
      // was lost, even when the template page has since been edited.
      const signature=JSON.stringify([title,form.get('template'),form.get('sourcePage')])
      if (last.current?.signature!==signature)
        last.current={signature,key:uuid(),doc:await templateDoc(form)}
      const id=await create(title,last.current.doc,last.current.key)
      insert(id,title)
    } catch (e) {
      setError(e instanceof Error ? e.message : '暂时无法创建子页，请重试。')
    } finally {
      submitting.current=false
      setSaving(false)
    }
  }
  return <Dialog title="新建子页并插入链接" close={()=>{ if (!submitting.current) close() }}>
    <form onSubmit={e=>{e.preventDefault();void submit(new FormData(e.currentTarget))}}>
      <label>子页面名称
        <input autoFocus required maxLength={300} value={text} onChange={e=>setText(e.target.value)} disabled={saving}/>
      </label>
      {existing.map(p=><button key={p.id} type="button" disabled={saving} onClick={()=>insert(p.id,p.title)}>
        使用已有同名子页「{p.title}」
      </button>)}
      <TemplatePicker pages={available} ancestors={p=>ancestors(p,pages)}/>
      <p className="ws-template-note">创建后继续编辑当前页面。撤销链接不会删除子页。</p>
      {error && <p role="alert">{error}</p>}
      <footer>
        <button type="button" disabled={saving} onClick={close}>取消</button>
        <button className="ws-primary" disabled={saving || !text.trim()}>{saving?'正在创建…':'创建并插入'}</button>
      </footer>
    </form>
  </Dialog>
}
