import { useLayoutEffect, useState } from 'react'
import type { Editor } from '@tiptap/react'
import type { Node } from '@tiptap/pm/model'
import { Plugin, PluginKey, TextSelection } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import { commitBlock } from './blockActions'
import { duplicateFragment } from './sections'

type Range = {doc:Node, anchor:number, from:number, to:number, count:number}
type Action = 'up'|'down'|'copy'|number

const key = new PluginKey<DecorationSet>('block-range')
function decorate(range?:Range) {
  if (!range) return DecorationSet.empty
  const marks:Decoration[]=[]
  range.doc.nodesBetween(range.from,range.to,(block,pos)=>{
    marks.push(Decoration.node(pos,pos+block.nodeSize,{class:'editor-marked-block'}))
    return false
  })
  return DecorationSet.create(range.doc,marks)
}

// The endpoints are top-level boundaries in one specific document. Never map
// the selection through an intervening edit or silently move a different span.
export function useBlockRange(editor:Editor|null, readOnly:boolean, close:()=>void, warn:(message:string)=>void) {
  const [range,setRange]=useState<Range>()
  const batch=range && range.count>1 ? range : undefined

  useLayoutEffect(()=>{
    if (!editor || readOnly) return
    editor.registerPlugin(new Plugin<DecorationSet>({
      key,
      state:{
        init:()=>DecorationSet.empty,
        apply:(tr,old)=>tr.docChanged ? DecorationSet.empty : tr.getMeta(key) ?? old,
      },
      props:{decorations:state=>key.getState(state)},
    }))
    return ()=>{ if (!editor.isDestroyed) editor.unregisterPlugin(key) }
  },[editor,readOnly])

  function change(value?:Range) {
    setRange(value)
    if (editor && !editor.isDestroyed && key.getState(editor.state))
      editor.view.dispatch(editor.state.tr.setMeta(key,decorate(value)))
  }
  function clear() {
    close()
    change()
  }
  useLayoutEffect(()=>{
    if (!range) return
    if (!editor || readOnly || editor.state.doc!==range.doc) { clear(); return }
    const changed=()=>{
      if (editor.state.doc===range.doc) return
      close()
      setRange(undefined)
    }
    const outside=(e:PointerEvent)=>{
      if (!(e.target instanceof Element) || !e.target.closest('.editor-gutter [draggable],.editor-block-menu')) clear()
    }
    const keyboard=(e:KeyboardEvent)=>{
      if (e.key==='Escape') clear()
      if (e.key==='Shift') close()
    }
    editor.on('transaction',changed)
    document.addEventListener('pointerdown',outside,true)
    document.addEventListener('keydown',keyboard)
    return ()=>{
      editor.off('transaction',changed)
      document.removeEventListener('pointerdown',outside,true)
      document.removeEventListener('keydown',keyboard)
    }
  },[editor,readOnly,range])

  function select(at:number,extend:boolean) {
    if (!editor?.isEditable) return false
    const {doc}=editor.state
    if (!extend && batch && batch.doc===doc && at>=batch.from && at<batch.to) return true
    if (extend && range && range.doc!==doc) { clear(); return false }
    const anchor=extend && range ? range.anchor : at
    const from=Math.min(anchor,at), last=Math.max(anchor,at)
    const count=doc.resolve(last).index()-doc.resolve(from).index()+1
    const to=last+doc.nodeAt(last)!.nodeSize
    if (count>1 && editor.view.dom.querySelector('.editor-fold-hidden')) {
      warn('请先展开折叠的章节，再选择多个块。')
      clear()
      return false
    }
    change({doc,from,to,anchor,count})
    return true
  }
  function apply(action:Action) {
    if (!batch || !editor?.isEditable) return
    const {doc,from,to}=batch
    if (editor.state.doc!==doc) { clear(); warn('正文已变化，请重新选择。'); return }
    const fragment=doc.content.cut(from,to)
    const tr=editor.state.tr
    let at=to
    if (action==='copy') tr.insert(at,duplicateFragment(fragment))
    else {
      const dest=action==='up' ? from-(doc.resolve(from).nodeBefore?.nodeSize??0) :
        action==='down' ? to+(doc.resolve(to).nodeAfter?.nodeSize??0) : action
      if (dest>=from && dest<=to || doc.resolve(dest).depth) return
      at=dest>to ? dest-fragment.size : dest
      tr.delete(from,to).insert(at,fragment)
    }
    tr.setSelection(TextSelection.near(tr.doc.resolve(at+1)))
    commitBlock(editor.view,tr)
    editor.view.focus()
  }
  return {batch, select, apply, clear}
}
