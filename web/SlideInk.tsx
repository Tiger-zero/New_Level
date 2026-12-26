import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { PointerEvent, RefObject } from 'react'
import { createPortal } from 'react-dom'
import { Icon } from './icons'
import { editInk, emptyInk, eraseInk, extent, inkPoint } from './slideInkModel'
import type { InkHistory, Point, Stroke } from './slideInkModel'
import './slide-ink.css'

const colors = {红色:'#ed434e', 蓝色:'#3181ea', 绿色:'#0ea57a', 橙色:'#ee8a1b'}
const tools = {
  laser: ['激光笔', 'G', 'M7 13l4 4-5 5-4-4zM12 12l3-3M16 3v2m5 3h-2m2-5-2 2m-8-1 1 1m7 7 1 1'],
  pen: ['画笔', '1', 'm4 16 13-13 4 4-13 13-5 1zM14 6l4 4'],
  eraser: ['橡皮擦', '2', 'M8 20h13M8 20l-5-5L15 3l6 6-11 11M8 10l6 6'],
}
const boards = {black:['黑板','B'], white:['白板','W']}
type Board = keyof typeof boards
type Tool = keyof typeof tools
type InkEvent = PointerEvent<HTMLDivElement>
type Gesture = {id:number, points:Point[], remaining:Stroke[]}

function InkIcon({path}:{path:string}) {
  return <svg aria-hidden="true" width="19" height="19" viewBox="0 0 24 24" fill="none"
    stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
    <path d={path}/>
  </svg>
}

function pathData(points:Point[]) {
  // A second endpoint gives a single tap a round cap as well.
  return 'M' + points[0] + ' L' + points.join(' ')
}

function InkSurface({tool,board,color,strokes,save}:{
  tool:Tool|null, board:Board|null, color:string, strokes:Stroke[], save:(next:Stroke[])=>void
}) {
  const gesture = useRef<Gesture|null>(null)
  const [preview,setPreview] = useState<Stroke[]|null>(null)
  const draft = useRef<SVGPathElement>(null)
  const marker = useRef<HTMLSpanElement>(null)
  const paths = useMemo(() => (preview || strokes).map(({points,color},i) =>
    <path key={i} className="tf-ink-stroke" d={pathData(points)} stroke={color} vectorEffect="non-scaling-stroke"/>
  ),[preview,strokes])

  function reset() {
    gesture.current = null
    draft.current?.removeAttribute('d')
    if (marker.current) marker.current.hidden = true
    setPreview(null)
  }
  useLayoutEffect(reset,[strokes])

  function sample(e:InkEvent) {
    const current = gesture.current
    if (!tool || (current && current.id !== e.pointerId)) return
    const rect = e.currentTarget.getBoundingClientRect()
    if (!rect.width || !rect.height) return
    const point = inkPoint(e.clientX, e.clientY, rect)
    const dot = marker.current
    if (dot) {
      dot.style.left = (e.clientX - rect.left) + 'px'
      dot.style.top = (e.clientY - rect.top) + 'px'
      dot.hidden = false
    }
    if (!current) return
    const previous = current.points.at(-1)
    if (previous && previous[0] === point[0] && previous[1] === point[1]) return
    current.points.push(point)
    if (tool === 'eraser') {
      current.remaining = eraseInk(current.remaining, point, rect, previous)
      setPreview(current.remaining)
    } else {
      draft.current?.setAttribute('d', pathData(current.points))
    }
  }

  function start(e:InkEvent) {
    if (!tool || e.button !== 0 || gesture.current) return
    e.preventDefault()
    // Give Space / Enter back to page navigation after using a toolbar button.
    e.currentTarget.closest<HTMLElement>('article, dialog')?.focus({preventScroll:true})
    e.currentTarget.setPointerCapture(e.pointerId)
    gesture.current = {id:e.pointerId, points:[], remaining:strokes}
    sample(e)
  }

  function finish(e:InkEvent) {
    const current = gesture.current
    if (current?.id !== e.pointerId) return
    sample(e)
    if (tool === 'pen' && current.points.length) save([...strokes, {color,points:current.points}])
    if (tool === 'eraser' && current.remaining !== strokes) save(current.remaining)
    reset()
  }

  return <div className="tf-ink-layer" aria-hidden="true" data-board={board} data-tool={tool}
    onClick={e=>e.stopPropagation()} onPointerDown={start} onPointerMove={sample} onPointerUp={finish}
    onLostPointerCapture={e=>{if (gesture.current?.id === e.pointerId) reset()}}
    onPointerCancel={e=>{if (gesture.current?.id === e.pointerId) reset()}}
    onPointerLeave={()=>{if (marker.current) marker.current.hidden = true}}>
    <svg viewBox={`0 0 ${extent} ${extent}`} preserveAspectRatio="none" fill="none" strokeWidth="4" strokeLinecap="round" strokeLinejoin="round">
      {paths}
      <path ref={draft} stroke={color} vectorEffect="non-scaling-stroke"/>
    </svg>
    {(tool === 'laser' || tool === 'eraser') && <span hidden ref={marker} style={{color}}/>}
  </div>
}

export function useSlideInk({pageKey,active,scroller}:{
  pageKey:string, active:boolean, scroller:RefObject<HTMLElement|null>
}) {
  const [tool,setTool] = useState<Tool|null>(null)
  const [board,setBoard] = useState<Board|null>(null)
  const [color,setColor] = useState(colors.红色)
  // Histories belong only to this presentation. Leaving it drops all references.
  const [surfaces,setSurfaces] = useState(()=>new Map<string,InkHistory>())
  const key = board ?? 'page:' + pageKey
  const history = surfaces.get(key) ?? emptyInk
  function edit(action:Parameters<typeof editInk>[1]) {
    setSurfaces(old=>new Map(old).set(key, editInk(old.get(key) ?? emptyInk, action)))
  }
  function escape() {
    if (!tool) return false
    setTool(null)
    setBoard(null)
    return true
  }
  function openBoard(next:Board) {
    if (board === next) escape()
    else { setBoard(next); setTool('pen') }
  }
  useLayoutEffect(()=>{ if (board) escape() },[pageKey])
  useLayoutEffect(()=>{
    const article = scroller.current
    if (!board || !article) return
    article.inert = true
    return ()=>{ article.inert = false }
  },[board,scroller])

  useLayoutEffect(()=>{
    if (!active) return
    function handle(e:KeyboardEvent) {
      if (e.defaultPrevented || e.altKey || e.isComposing) return
      const k = e.key.toLowerCase()
      if (e.ctrlKey || e.metaKey) {
        if (k !== 'z' || (!tool && !history.past.length && !history.future.length)) return
        edit(e.shiftKey ? 'redo' : 'undo')
      } else if (k === 'e' && (tool || history.present.length)) edit('clear')
      else if (k === 'g') {
        if (!e.repeat) {
          if (tool !== 'laser') setTool('laser')
          else if (board) setTool('pen')
          else escape()
        }
      }
      else if (k === '1') setTool('pen')
      else if (k === '2') setTool('eraser')
      else if (k === 'b' || k === '.') { if (!e.repeat) openBoard('black') }
      else if (k === 'w' || k === ',') { if (!e.repeat) openBoard('white') }
      else return
      e.preventDefault()
      e.stopPropagation()
    }
    window.addEventListener('keydown',handle,true)
    return ()=>window.removeEventListener('keydown',handle,true)
  },[active,tool,key,history])

  const toolbar = <>
    <button type="button" className="tf-ink-toggle" aria-label="演示标注" aria-expanded={!!tool}
      title={tool?'结束标注（Esc）':'演示标注（1）'} onClick={()=>{if (!escape()) setTool('pen')}}>
      <InkIcon path={tools.pen[2]}/><span>标注</span>
    </button>
    {tool && <div className="tf-ink-tools" role="group" aria-label="标注工具">
      <div>{Object.entries(tools).map(([value,[name,key,path]])=>
        <button key={value} type="button" aria-label={name} title={name+'（'+key+'）'}
          aria-pressed={tool===value} onClick={()=>setTool(value as Tool)}><InkIcon path={path}/></button>
      )}</div>
      <div>{Object.entries(colors).map(([name,value])=>
        <button className="tf-ink-color" key={name} type="button" aria-label={name} title={name}
          aria-pressed={color===value} onClick={()=>{setColor(value); if (tool==='eraser') setTool('pen')}}>
          <span style={{backgroundColor:value}}/>
        </button>
      )}</div>
      <div>
        <button type="button" aria-label="撤销标注" title="撤销标注（Ctrl / ⌘ Z）" disabled={!history.past.length}
          onClick={()=>edit('undo')}><InkIcon path="m9 5-6 6 6 6M3 11h11a6 6 0 0 1 6 6v2"/></button>
        <button type="button" aria-label="重做标注" title="重做标注（Ctrl / ⌘ Shift Z）" disabled={!history.future.length}
          onClick={()=>edit('redo')}><InkIcon path="m15 5 6 6-6 6m6-6H10a6 6 0 0 0-6 6v2"/></button>
        <button type="button" aria-label="清空标注" title="清空标注（E）" disabled={!history.present.length}
          onClick={()=>edit('clear')}><Icon name="trash"/></button>
      </div>
      <div>{Object.entries(boards).map(([value,[name,key]])=>
        <button type="button" key={value} title={name+'（'+key+'）'} aria-pressed={board===value}
          onClick={()=>openBoard(value as Board)}>{name}</button>
      )}</div>
    </div>}
  </>
  const surface = <InkSurface key={[key,tool,color,active].join('/')} board={board} tool={active ? tool : null}
    color={color} strokes={history.present} save={edit}/>
  const dialog = board && scroller.current?.closest('dialog')
  const overlay = dialog ? createPortal(surface, dialog) : surface
  return {toolbar, overlay, boardOpen:!!board, escape}
}
