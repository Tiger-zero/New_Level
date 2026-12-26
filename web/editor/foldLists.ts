import type {Node} from '@tiptap/pm/model'
import {Plugin, PluginKey, TextSelection} from '@tiptap/pm/state'
import {Decoration, DecorationSet, type EditorView} from '@tiptap/pm/view'
import {editedTextPath} from './sections'
import {isRemotePlainParagraph} from './remoteParagraph.js'

type FoldState={ids:Set<string>, marks:DecorationSet}
const key=new PluginKey<FoldState>('personal-list-fold')
const lists=new Set(['taskList','orderedList','bulletList'])

// Decorations and per-device preferences only. Folding never changes the
// document, its pending uploads, or another collaborator's editor.
function decorate(doc:Node,ids:Set<string>) {
  const marks:Decoration[]=[]
  doc.descendants((item,at)=>{
    if (!['taskItem','listItem'].includes(item.type.name)) return !item.isTextblock
    if (!item.attrs.id || item.childCount<2) return false
    const id:string=item.attrs.id, folded=ids.has(id)
    let hasList=false, count=0, tasks=0, done=0
    item.forEach((child,offset)=>{
      if (!lists.has(child.type.name)) return
      hasList=true
      if (!folded) return
      const start=at+1+offset
      marks.push(Decoration.node(start,start+child.nodeSize,{class:'editor-sublist-folded'}))
      child.descendants(n=>{
        if (n.type.name==='taskItem') {
          if (n.attrs.checked || n.attrs.taskState!=='cancelled') {
            tasks++
            if (n.attrs.checked) done++
          }
        } else if (n.type.name==='listItem') count++
        return !n.isTextblock
      })
    })
    if (!hasList) return
    const size=tasks ? done+'/'+tasks : count ? count+' 项' : ''
    marks.push(Decoration.widget(at+2,(view,getPos)=>{
      const button=document.createElement('button')
      button.type='button'
      button.className='editor-fold-list'
      button.dataset.summary=folded ? size : ''
      button.title=folded?'展开子列表':'折叠子列表'
      button.setAttribute('aria-label',button.title+(folded && size ? ' · '+size : ''))
      button.setAttribute('aria-expanded',String(!folded))
      button.onmousedown=e=>e.preventDefault()
      button.onclick=e=>{
        e.preventDefault()
        e.stopPropagation()
        const state=key.getState(view.state)
        const pos=getPos()
        if (!state || pos===undefined || view.state.doc.nodeAt(pos-2)?.attrs.id!==id) return
        const next=new Set(state.ids)
        const tr=view.state.tr
        if (!next.delete(id)) {
          next.add(id)
          const node=tr.doc.nodeAt(pos-2)!
          if (tr.selection.to>pos+node.firstChild!.content.size && tr.selection.from<pos-2+node.nodeSize)
            tr.setSelection(TextSelection.create(tr.doc,pos))
        }
        view.dispatch(tr.setMeta(key,next))
      }
      return button
    },{key:id+':'+folded+':'+size,side:-1,stopEvent:()=>true,ignoreSelection:true}))
    return !folded
  })
  return DecorationSet.create(doc,marks)
}

function expand(doc:Node,pos:number,ids:Set<string>) {
  const $pos=doc.resolve(pos)
  let next:Set<string>|undefined
  for(let i=1;i<=$pos.depth;i++) {
    const id=$pos.node(i).attrs.id
    if (ids.has(id) && $pos.index(i)>0) {
      next??=new Set(ids)
      next.delete(id)
    }
  }
  return next
}
export function revealList(view:EditorView,pos:number) {
  const state=key.getState(view.state)
  if (!state?.ids.size) return
  const next=expand(view.state.doc,pos,state.ids)
  if (next) view.dispatch(view.state.tr.setMeta(key,next))
}

export function listFolding(user:string,page:string) {
  const storage='thinkflow/'+user+'/folded-lists/'+page
  return new Plugin<FoldState>({
    key,
    state:{
      init(_,state) {
        let ids=new Set<string>()
        try { ids=new Set<string>(JSON.parse(localStorage.getItem(storage)||'[]')) } catch { /* session only */ }
        return {ids,marks:decorate(state.doc,ids)}
      },
      apply(tr,old) {
        let ids=tr.getMeta(key) as Set<string>|undefined
        if (!ids && old.ids.size && tr.selectionSet) ids=expand(tr.doc,tr.selection.from,old.ids)
        if (!ids && !tr.docChanged) return old
        if (!ids && (editedTextPath(tr) || isRemotePlainParagraph(tr)))
          return {ids:old.ids,marks:old.marks.map(tr.mapping,tr.doc)}
        return {ids:ids??old.ids,marks:decorate(tr.doc,ids??old.ids)}
      },
    },
    props:{decorations:state=>key.getState(state)?.marks},
    view:()=>({
      update(view,previous) {
        const ids=key.getState(view.state)?.ids
        if (ids && ids!==key.getState(previous)?.ids) {
          try { localStorage.setItem(storage,JSON.stringify([...ids])) } catch { /* session only */ }
        }
      },
    }),
  })
}
