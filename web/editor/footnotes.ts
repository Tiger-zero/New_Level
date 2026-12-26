import {Node} from '@tiptap/core'
import type {Node as PMNode} from '@tiptap/pm/model'
import {Plugin, PluginKey, TextSelection, type EditorState, type Transaction} from '@tiptap/pm/state'
import {ReplaceStep} from '@tiptap/pm/transform'
import {Decoration, DecorationSet, type EditorView} from '@tiptap/pm/view'
import {uuid} from '../uuid.js'
import {isRemotePlainParagraph} from './remoteParagraph.js'

// A normal local link retains its target through paste, duplicate, import and
// page templates. Only its marker gets a view-only ordinal, never a Yjs write.
export const noteMarker = '※'
export type NoteRange = {doc: PMNode, from: number, to: number}
type Note = {id:string, number:number, pos:number, text:string, refs:number[]}
type Notes = Map<string,Note>

type Repair = {from:number, to:number}

export function notesOf(doc: PMNode, repairs?:Repair[]) {
  const notes:Notes = new Map()
  doc.forEach((node,pos)=>{
    if (node.type.name==='footnote' && node.attrs.id) {
      const id = node.attrs.id
      notes.set(id,{id,pos,text:node.textContent,number:0,refs:[]})
    }
  })
  if (!notes.size) return notes
  let number=0
  doc.descendants((node,pos)=>{
    if (node.type.name==='footnote') return false
    if (!node.text?.includes(noteMarker)) return
    const href=node.marks.find(m=>m.type.name==='link')?.attrs.href
    const note=typeof href==='string' && href.startsWith('#b-') && notes.get(href.slice(3))
    if (!note) return
    // Detect mixed link runs during the existing scan. Looking up every
    // reference with nodeAt on each keystroke scales with refs × blocks.
    if (repairs && node.text.length>1) {
      for (const part of node.text.matchAll(/[^※]+/g)) {
        const from=pos+part.index
        repairs.push({from,to:from+part[0].length})
      }
    }
    if (!note.number) note.number=++number
    // Adjacent links to the same note can form one ProseMirror text node.
    for (let i=node.text.indexOf(noteMarker); i>=0; i=node.text.indexOf(noteMarker,i+1)) note.refs.push(pos+i)
  })
  return notes
}

export function insertFootnote(state:EditorState, {doc,from,to}:NoteRange, reuse:string, text:string) {
  if (state.doc!==doc || from>to || (!reuse && !text.trim())) return
  if (reuse && !notesOf(doc).has(reuse)) return
  const {schema,tr}=state
  const at=doc.resolve(from)
  if (!at.sameParent(doc.resolve(to)) || (!at.depth && from!==to)) return
  if (at.depth && !['paragraph','heading'].includes(at.parent.type.name)) return
  const id=reuse || uuid()
  const marker=schema.text(noteMarker,[schema.mark('link',{href:'#b-'+id})])
  let caret=from+1
  if (at.depth) {
    tr.replaceWith(from,to,marker)
  } else {
    tr.insert(from,schema.node('paragraph',{id:uuid()},marker))
    caret++
  }
  if (!reuse) {
    const content=text.trim().split(/\r?\n/).flatMap((line,i)=>[
      ...(i ? [schema.node('hardBreak')] : []), ...(line ? [schema.text(line)] : []),
    ])
    tr.insert(tr.doc.content.size,schema.node('footnote',{id},content))
  }
  return tr.setSelection(TextSelection.create(tr.doc,caret)).setStoredMarks([]).setMeta('preventAutolink',true)
}

type Labels = ReadonlyMap<string,Pick<Note,'id'|'number'|'text'>>
type Index = {labels:Labels, readonly notes:Notes, decorations:DecorationSet, last:Map<string,number>, repairs:Repair[]}
const key=new PluginKey<Index>('footnotes')

function jump(view:EditorView,id:string,from?:number) {
  const index=key.getState(view.state)
  const note=index?.notes.get(id)
  if (!index || !note?.refs.length) return
  const returning=from===undefined
  const ref=from ?? index.last.get(id) ?? note.refs[0]
  const block=returning ? view.state.doc.resolve(ref).parent.attrs.id : id
  if (!returning) view.dispatch(view.state.tr.setMeta(key,{id,from}))
  // The owner can reveal a collapsed section. Guests and read-only previews
  // scroll only within their own view and never change the share URL fragment.
  view.dom.dispatchEvent(new CustomEvent('thinkflow:footnote',{detail:block}))
  const target=returning
    ? view.dom.querySelectorAll<HTMLButtonElement>('[data-note-ref="'+CSS.escape(id)+'"]')[note.refs.indexOf(ref)]
    : view.dom.querySelector<HTMLButtonElement>('[data-note-back="'+CSS.escape(id)+'"]')
  if (!target) return
  target.scrollIntoView({block:'center'})
  target.focus({preventScroll:true})
  if (!matchMedia('(prefers-reduced-motion: reduce)').matches)
    target.animate([{backgroundColor:'var(--ws-tint)',outline:'2px solid currentColor'},{}],{duration:900})
}

function noteButton(view:EditorView,note:Note,position?:()=>number|undefined) {
  const button=document.createElement('button')
  button.type='button'
  button.className=position?'tf-note-ref':'tf-note-back'
  button.dataset[position?'noteRef':'noteBack']=note.id
  button.disabled=!note.number
  button.textContent=note.number ? '['+note.number+']'+(position?'':' ↩') : '未引用'
  button.title=position ? note.text.slice(0,160) : note.number ? '回到刚才的引用位置' : '可从脚注菜单再次引用'
  button.setAttribute('aria-label',position ? '查看脚注 '+note.number : note.number ? '返回引用 '+note.number : '未引用')
  button.onmousedown=e=>e.preventDefault()
  button.onclick=e=>{
    e.preventDefault()
    e.stopPropagation()
    const pos=position?.()
    if (!position || pos!=null) jump(view,note.id,pos)
  }
  return button
}

function indexNotes(doc:PMNode,last=new Map<string,number>()):Index {
  const repairs:Repair[]=[]
  const notes=notesOf(doc,repairs)
  const items:Decoration[]=[]
  for (const note of notes.values()) {
    const {id,number,pos,refs}=note
    const at=last.get(id)
    if (at!=null && !refs.includes(at)) last.delete(id)
    const stamp=id+'-'+number
    items.push(Decoration.widget(pos+1,view=>noteButton(view,note),
      {key:'note-back-'+stamp,noteBack:id,side:-1,marks:[],stopEvent:()=>true}))
    const preview=note.text.slice(0,160)
    for (const ref of refs) {
      items.push(Decoration.widget(ref,(view,getPos)=>noteButton(view,note,getPos),
        {key:'note-ref-'+stamp+preview,noteRef:id,marks:[],stopEvent:()=>true}))
      items.push(Decoration.inline(ref,ref+1,{class:'tf-note-marker','aria-hidden':'true'}))
    }
  }
  return {labels:notes,notes,last,repairs,decorations:DecorationSet.create(doc,items)}
}

// ProseMirror already maintains the exact widget positions. Resolve them
// only when someone follows a reference. Keep no mapping history or previous
// document here, even after thousands of consecutive keystrokes.
function mappedIndex(labels:Labels, decorations:DecorationSet, last:Map<string,number>):Index {
  let positions: Notes | undefined
  return {
    labels, decorations, last, repairs:[],
    get notes() {
      if (positions) return positions
      positions = new Map()
      for (const {id,number,text} of labels.values())
        positions.set(id,{id,number,text,pos:0,refs:[]})
      for (const {from,spec} of decorations.find()) {
        if (spec.noteBack) positions.get(spec.noteBack)!.pos = from-1
        if (spec.noteRef) positions.get(spec.noteRef)!.refs.push(from)
      }
      return positions
    },
  }
}

// A single inline replacement cannot change ordinals unless it touches
// a marker. Include both neighboring characters: inclusive links can join
// the replacement to a marker even if the marker itself wasn't replaced.
function canMapNotes(tr:Transaction, old:Index) {
  const step=tr.steps[0]
  if (old.repairs.length || tr.steps.length!==1 || !(step instanceof ReplaceStep) ||
      step.slice.openStart || step.slice.openEnd) return false
  // Both versions are unmarked paragraphs, so neither can contain an
  // actual footnote link or the footnote body. Other references still shift.
  if (isRemotePlainParagraph(tr)) return true
  const from=tr.before.resolve(step.from), to=tr.before.resolve(step.to)
  if (!from.parent.isTextblock || !from.sameParent(to) || from.parent.type.name==='footnote' ||
      step.slice.content.content.some(n=>!n.isInline || n.text?.includes(noteMarker))) return false
  if (!from.parent.content.content.some(n=>n.text?.includes(noteMarker))) return true
  return !from.parent.textBetween(Math.max(0,from.parentOffset-1),
    Math.min(from.parent.content.size,to.parentOffset+1)).includes(noteMarker)
}

export function footnotePlugin() {
  return new Plugin<Index>({
    key,
    state:{
      init:(_,state)=>indexNotes(state.doc),
      apply(tr,old) {
        const clicked=tr.getMeta(key)
        if (clicked) return {...old,last:new Map(old.last).set(clicked.id,clicked.from)}
        if (!tr.docChanged) return old
        const mapped=new Map<string,number>()
        for (const [id,pos] of old.last) {
          const next=tr.mapping.mapResult(pos)
          if (!next.deleted) mapped.set(id,next.pos)
        }
        if (!canMapNotes(tr,old)) return indexNotes(tr.doc,mapped)
        if (!old.labels.size || tr.before.content.size===tr.doc.content.size) return old
        return mappedIndex(old.labels, old.decorations.map(tr.mapping,tr.doc), mapped)
      },
    },
    // Tiptap links are inclusive. After revisiting a note at the end of a
    // paragraph, ordinary typing must not extend the hidden marker's link.
    appendTransaction(transactions,_old,state) {
      const index=key.getState(state)
      if (!index?.labels.size) return
      // Browser DOM edits (including IME commits) and remote Yjs updates
      // can supply explicit marks and bypass storedMarks. Split only mixed
      // text runs pointing at real footnotes, keeping all other styles.
      if (index.repairs.length && transactions.some(t=>t.docChanged)) {
        const tr=state.tr
        for (const {from,to} of index.repairs) tr.removeMark(from,to,state.schema.marks.link)
        if (tr.docChanged) return tr.setMeta('preventAutolink',true)
      }
      if (state.storedMarks || !state.selection.empty ||
          !transactions.some(t=>t.selectionSet || t.docChanged)) return
      const {$from}=state.selection
      const href=$from.marks().find(m=>m.type.name==='link')?.attrs.href
      if (typeof href!=='string' || !href.startsWith('#b-') || !index.labels.has(href.slice(3))) return
      if ($from.nodeBefore?.text?.endsWith(noteMarker) || $from.nodeAfter?.text?.startsWith(noteMarker))
        return state.tr.removeStoredMark(state.schema.marks.link).setMeta('addToHistory',false)
    },
    props:{decorations:state=>key.getState(state)?.decorations},
  })
}

export const Footnote=Node.create({
  name:'footnote',
  content:'inline*',
  defining:true,
  parseHTML() { return [{tag:'aside[data-footnote]'}] },
  renderHTML({HTMLAttributes}) { return ['aside',{...HTMLAttributes,'data-footnote':''},0] },
  addProseMirrorPlugins() { return [footnotePlugin()] },
})
