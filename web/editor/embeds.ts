import type { Node } from '@tiptap/pm/model'
import { Plugin, PluginKey, TextSelection, type EditorState } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import { api, HttpError, uuid } from '../data'
import { editedTextPath } from './sections'
import { isRemotePlainParagraph } from './remoteParagraph.js'
import './embeds.css'

const label='嵌入原文'
const key=new PluginKey<DecorationSet>('private-excerpts')
const id='([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})'
const address=new RegExp('^/p/'+id+'#b-'+id+'$')
type Excerpt={title:string,text:string,updatedAt:string}

export function embedLink(state:EditorState,href:string,page:string) {
  const {tr,schema,selection}=state
  const target=address.exec(href)
  const {$from}=selection
  if (!target || target[1]===page || !selection.empty || $from.depth!==1 ||
      $from.parent.type.name!=='paragraph' || $from.pos!==$from.end()) return
  const marker=schema.text(label,[schema.mark('link',{href})])
  const next=schema.node('paragraph',{id:uuid()})
  tr.replaceWith($from.start(),$from.end(),marker)
  const tail=$from.start()+marker.nodeSize+1
  tr.insert(tail,next).setSelection(TextSelection.create(tr.doc,tail+1)).setStoredMarks([])
  return tr.setMeta('preventAutolink',true)
}

function marker(block:Node) {
  if (block.type.name!=='paragraph' || block.childCount!==1 || block.firstChild?.text!==label) return
  const link=block.firstChild.marks.find(m=>m.type.name==='link')
  return link && address.exec(link.attrs.href)
}

// Registered on the owner's editing surface only. The private response is
// plain text in a view decoration, never content, marks, HTML or a nested editor.
export function excerptPlugin(page:string,open:(page:string,block:string)=>void) {
  const pending=new Map<string,Promise<Excerpt>>()
  const observers=new WeakMap<HTMLElement,IntersectionObserver>()
  function card(source:string,block:string) {
    const span=document.createElement('span')
    span.className='editor-excerpt'
    span.contentEditable='false'
    span.setAttribute('role','group')
    span.setAttribute('aria-label','只读原文')
    const header=document.createElement('span')
    const body=document.createElement('span')
    const refresh=document.createElement('button')
    const visit=document.createElement('button')
    header.textContent='仅自己可见'
    body.textContent='正在读取原文…'
    refresh.type=visit.type='button'
    refresh.textContent='刷新原文'
    visit.textContent='查看原文'
    visit.onclick=()=>open(source,block)
    visit.hidden=true
    span.append(header,body,refresh,visit)
    const path='pages/'+source+'/blocks/'+block+'/excerpt'
    async function load() {
      if (refresh.disabled) return
      observers.get(span)?.disconnect()
      refresh.disabled=true
      visit.hidden=true
      header.textContent='仅自己可见'
      body.textContent='正在读取原文…'
      try {
        const request=pending.get(path) ?? api<Excerpt>(path).finally(()=>pending.delete(path))
        pending.set(path,request)
        const excerpt=await request
        if (!span.isConnected) return
        header.textContent=excerpt.title+' · 更新于 '+new Date(excerpt.updatedAt).toLocaleString()+' · 仅自己可见'
        body.textContent=excerpt.text || '原段落为空'
        visit.hidden=false
      } catch (error) {
        body.textContent=error instanceof HttpError && error.status===404 ?
          '来源已移除、无权访问或不支持嵌入。' : '暂时无法读取原文，请联网后刷新。'
      } finally { refresh.disabled=false }
    }
    refresh.onclick=load
    // Folded and far-offscreen blocks don't need a network request.
    if ('IntersectionObserver' in window) {
      const observer=new IntersectionObserver(entries=>{
        if (entries.some(e=>e.isIntersecting)) void load()
      },{rootMargin:'240px'})
      observers.set(span,observer)
      observer.observe(span)
    } else void load()
    return span
  }
  function decorate(doc:Node) {
    const marks:Decoration[]=[]
    doc.forEach((node,pos)=>{
      const match=marker(node)
      if (!match || match[1]===page) return
      marks.push(Decoration.widget(pos+node.nodeSize-1,()=>card(match[1],match[2]),{
        key:'excerpt:'+node.attrs.id+':'+match[0],side:1,marks:[],
        stopEvent:()=>true,ignoreSelection:true,
        destroy:element=>observers.get(element as HTMLElement)?.disconnect(),
      }))
    })
    return DecorationSet.create(doc,marks)
  }
  return new Plugin<DecorationSet>({
    key,
    state:{
      init:(_,state)=>decorate(state.doc),
      apply(tr,old) {
        if (!tr.docChanged) return old
        const path=editedTextPath(tr)
        if (isRemotePlainParagraph(tr) ||
            (path && !marker(tr.before.child(path[0])) && !marker(tr.doc.child(path[0]))))
          return old.map(tr.mapping,tr.doc)
        return decorate(tr.doc)
      },
    },
    props:{decorations:state=>key.getState(state)},
  })
}
