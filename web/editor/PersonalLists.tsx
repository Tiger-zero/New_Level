import { useEffect, useMemo, useState } from 'react'
import type { Editor } from '@tiptap/core'
import type { Node } from '@tiptap/pm/model'
import { api, uuid, type Doc } from '../data'
import Dialog from '../Dialog'
import { duplicateFragment } from './sections'
import { commitBlock, insertListFragment } from './blockActions'

type Entry = {id:string, title:string, doc:Doc}
type Library = {revision:string, lists:Entry[]}

function useLibrary() {
  const [library,setLibrary]=useState<Library>()
  const [error,setError]=useState('')
  const [busy,setBusy]=useState(false)
  useEffect(()=>{
    let active=true
    api<Library>('snippets').then(value=>{ if (active) setLibrary(value) },
      ()=>{ if (active) setError('暂时无法获取个人清单，请联网后重试。') })
    return ()=>{active=false}
  },[])
  async function save(lists:Entry[]) {
    if (!library || busy) return
    setBusy(true)
    setError('')
    try {
      setLibrary(await api<Library>('snippets','PUT',{revision:library.revision,lists}))
      return true
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存清单失败，请重新打开。')
    } finally { setBusy(false) }
  }
  return {library,save,error,setError,busy}
}

export function SaveList({source,close}: {source:Node,close:(message?:string)=>void}) {
  const {library,save,error,busy}=useLibrary()
  const [title,setTitle]=useState('')
  return <Dialog title="保存为我的清单" close={()=>close()}>
    <form onSubmit={async e=>{
      e.preventDefault()
      if (!library || !title.trim()) return
      const entry:Entry={id:uuid(),title:title.trim(),doc:{type:'doc',content:[source.toJSON()]}}
      if (await save([entry,...library.lists])) close('已保存个人清单。输入 /snippet 就能再次使用。')
    }}>
      <label>清单名称
        <input autoFocus value={title} required maxLength={64} placeholder="例如，每月维护" onChange={e=>setTitle(e.target.value)}/>
      </label>
      <p className="ws-template-note">按当前内容保存副本，同一账号可跨设备使用。清单不能包含图片或附件。</p>
      <small className="editor-list-text">{source.textBetween(0,source.content.size,' · ')}</small>
      {error && <p role="alert">{error}</p>}
      <footer>
        <button type="button" onClick={()=>close()}>取消</button>
        <button className="ws-primary" disabled={!library || busy || !title.trim()}>保存清单</button>
      </footer>
    </form>
  </Dialog>
}

export function PersonalLists({editor,request,close}: {
  editor:Editor,request:{doc:Node,from:number,to:number},close:()=>void,
}) {
  const {library,save,error,setError,busy}=useLibrary()
  const [selected,setSelected]=useState('')
  const [reset,setReset]=useState(true)
  const [title,setTitle]=useState('')
  const items=library?.lists ?? []
  const index=items.findIndex(item=>item.id===selected)
  const current=items[index]
  const preview=useMemo(()=>{
    if (!current) return ''
    try {
      const doc=editor.schema.nodeFromJSON(current.doc)
      return doc.textBetween(0,doc.content.size,'\n') || '空白清单'
    } catch { return '请更新应用以查看此清单。' }
  },[current,editor])

  function move(delta:number) {
    const next=items.slice()
    next.splice(index,1)
    next.splice(index+delta,0,current)
    void save(next)
  }
  function insert() {
    if (!editor.isEditable || editor.state.doc!==request.doc) {
      setError('正文已变化，请重新选择插入位置。')
      return
    }
    try {
      const doc=editor.schema.nodeFromJSON(current.doc)
      doc.check()
      const clear=(node:Node):Node=> {
        if (node.isText) return node
        const attrs=node.type.name==='taskItem' ?
          {...node.attrs,checked:false,taskState:'',taskDate:''} : node.attrs
        return node.type.create(attrs,node.content.content.map(clear),node.marks)
      }
      const blocks=duplicateFragment((reset ? clear(doc) : doc).content)
      const tr=insertListFragment(editor.state,request.from,request.to,blocks)
      if (!tr.docChanged) throw new Error()
      commitBlock(editor.view,tr)
      close()
    } catch { setError('当前位置无法插入这份清单，请在独立段落中重试。') }
  }
  return <section className="editor-saved-lists">
    <h3>我的清单{library && ' · '+items.length}</h3>
    {error && <p role="alert">{error}</p>}
    {library && (!items.length ? <small>打开列表左侧的六点菜单，选择「保存为我的清单」。</small> : <>
      <select aria-label="我的清单" value={selected} onChange={e=>{
        const id=e.target.value
        setSelected(id)
        setTitle(items.find(i=>i.id===id)?.title || '')
      }}>
        <option value="">选择个人清单预览</option>
        {items.map(item=><option key={item.id} value={item.id}>{item.title}</option>)}
      </select>
      {current && <>
        <div className="editor-list-text">{preview}</div>
        <label><input type="checkbox" checked={reset} onChange={e=>setReset(e.target.checked)}/>重置待办勾选、状态和日期</label>
        <div>
          <button disabled={busy} className="ws-primary" onClick={insert}>插入个人清单</button>
          <button disabled={busy || !index} onClick={()=>move(-1)}>上移</button>
          <button disabled={busy || index===items.length-1} onClick={()=>move(1)}>下移</button>
        </div>
        <div>
          <input aria-label="修改清单名称" maxLength={64} value={title} onChange={e=>setTitle(e.target.value)}/>
          <button disabled={busy || !title.trim() || title.trim()===current.title} onClick={()=>
            void save(items.map(item=>item===current ? {...item,title:title.trim()} : item))}>改名</button>
          <button className="ws-danger" disabled={busy} onClick={async()=>{
            if (!window.confirm('删除「'+current.title+'」？已经插入的内容不会改变。')) return
            if (await save(items.filter(item=>item!==current))) setSelected('')
          }}>删除</button>
        </div>
      </>}
    </>)}
  </section>
}
