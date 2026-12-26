import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Doc } from './data'
import { foldToDepth, outlineTree, placeTopics } from './mindMapLayout'
import { downloadMap, MapExportError } from './mindMapExport'
import './mind-map.css'

type Props = {doc:Doc; title:string; close:()=>void; onJump:(id:string)=>void}
const column=248, nodeWidth=190, rowHeight=76, padding=26
const x=(depth:number)=>padding+column*depth
const y=(row:number)=>(row+.5)*rowHeight+padding
const themes=['多彩','松青','靛蓝']

export default function MindMap({doc,title,close,onJump}:Props) {
  const dialog=useRef<HTMLDialogElement>(null)
  const scroll=useRef<HTMLDivElement>(null)
  const {root,parents,count,maxDepth}=useMemo(()=>outlineTree(doc,title),[doc,title])
  const [folded,setFolded]=useState<Set<string>>(()=>count>500 ? parents : new Set())
  const [list,setList]=useState(()=>matchMedia('(max-width:600px)').matches)
  const [zoom,setZoom]=useState(100)
  const [theme,setTheme]=useState(themes[0])
  const [exporting,setExporting]=useState(false)
  const [error,setError]=useState('')
  const scale=zoom/100
  const {positions,rows,columns,level}=useMemo(()=>placeTopics(root,folded),[root,folded])
  const width=x(columns-1)+nodeWidth+padding
  const height=rows*rowHeight+padding*2
  const pan=useRef<{x:number;y:number} | undefined>(undefined)
  const center=useRef<{x:number;y:number} | 'home' | undefined>('home')
  useLayoutEffect(()=>{
    const el=dialog.current!
    const manuscript=document.querySelector<HTMLElement>('.ws-document')
    const position=manuscript?.scrollTop
    el.showModal()
    return ()=>{
      el.close()
      if (manuscript && position!==undefined) manuscript.scrollTop=position
    }
  },[])
  function positionViewport() {
    const el=scroll.current
    if (!el || !center.current) return
    const target=center.current==='home' ? {x:0,y:list?0:y(positions[0].row)} : center.current
    el.scrollLeft=target.x*scale-el.clientWidth/2
    el.scrollTop=target.y*scale-el.clientHeight/2
    center.current=undefined
  }
  useLayoutEffect(positionViewport,[scale,list,positions])
  function recenter() {
    const el=scroll.current!
    el.scrollLeft=(el.scrollWidth-el.clientWidth)/2
    el.scrollTop=(el.scrollHeight-el.clientHeight)/2
  }
  function reset() {
    center.current='home'
    if (zoom===100) positionViewport()
    else setZoom(100)
  }
  function view(asList:boolean) {
    if (list===asList) return
    center.current='home'
    setList(asList)
  }
  function setLevel(depth:number) {
    center.current='home'
    setError('')
    setFolded(foldToDepth(root,depth))
  }
  function changeZoom(value:number) {
    const el=scroll.current, next=Math.min(160,Math.max(50,value))
    if (!el || next===zoom) return
    center.current={
      x:el.scrollLeft/scale+Math.min(width,el.clientWidth/scale)/2,
      y:el.scrollTop/scale+Math.min(height,el.clientHeight/scale)/2,
    }
    setZoom(next)
  }
  function toggle(id:string) {
    setError('')
    const next=new Set(folded)
    if (!next.delete(id)) next.add(id)
    setFolded(next)
  }
  async function save() {
    setError('')
    setExporting(true)
    try {
      await downloadMap(scroll.current!,positions)
    } catch (e) {
      setError(e instanceof MapExportError ? e.message : '导图导出失败，请检查浏览器是否支持 PNG 下载。')
    } finally {
      setExporting(false)
    }
  }
  return <dialog ref={dialog} aria-label="大纲思维导图" className="tf-map"
    onCancel={e=>{e.preventDefault();e.stopPropagation();close()}}
    onClick={e=>{if (e.target===e.currentTarget) close()}}
    onKeyDown={e=>{
      if (!count || list || e.target instanceof HTMLSelectElement || e.ctrlKey || e.metaKey || e.altKey || e.nativeEvent.isComposing) return
      if (e.key==='+' || e.key==='=') changeZoom(zoom+10)
      else if (e.key==='-') changeZoom(zoom-10)
      else if (e.key==='0') reset()
      else return
      e.preventDefault()
    }}>
    <section>
      <header>
        <strong>大纲思维导图</strong>
        <span>{count} 个标题 · 只读</span>
        {!!count && <button className="map-save" title="按当前展开层级导出完整思维导图" disabled={exporting} onClick={save}>
          {exporting?'导出中…':'导出 PNG'}
        </button>}
        <button onClick={close} aria-label="关闭思维导图">关闭 <kbd>Esc</kbd></button>
      </header>
      {!count ? <p className="map-empty">本页还没有标题。添加一级或二级标题后，就能在这里查看章节关系。</p> : <>
        <div className="map-controls">
          <div role="group" aria-label="视图">
            <button aria-pressed={!list} onClick={()=>view(false)}>导图</button>
            <button aria-pressed={list} onClick={()=>view(true)}>文字大纲</button>
          </div>
          {parents.size>0 && <div role="group" aria-label="大纲层级">
            <select aria-label="展开层级" value={level??''} onChange={e=>setLevel(Number(e.target.value))}>
              {!level && <option value="" disabled>自定义</option>}
              {Array.from({length:maxDepth},(_,i)=><option key={i} value={i+1}>展开至 {i+1} 层</option>)}
            </select>
            <button disabled={!folded.size} onClick={()=>setLevel(maxDepth)}>全部展开</button>
            <button disabled={folded.size===parents.size} onClick={()=>setLevel(1)}>全部折叠</button>
          </div>}
          <div role="group" aria-label="导图配色">
            {themes.map(name=><button key={name} className="map-swatch" data-palette={name} aria-label={name+'配色'}
              aria-pressed={theme===name} title={name} onClick={()=>setTheme(name)}/>)}
          </div>
          {!list && <div role="group" aria-label="缩放">
            <button disabled={zoom===50} aria-label="缩小" onClick={()=>changeZoom(zoom-10)}>−</button>
            <button title="复位到根节点和原始大小" onClick={reset}>{zoom}%</button>
            <button disabled={zoom===160} aria-label="放大" onClick={()=>changeZoom(zoom+10)}>＋</button>
            <button onClick={recenter}>居中</button>
          </div>}
        </div>
        <div className={'map-viewport'+(list?' map-list':'')} ref={scroll} tabIndex={0} data-palette={theme}
          aria-label={list?'文字大纲':'导图画布'}
          onPointerDown={e=>{
            if (list || e.pointerType!=='mouse' || e.button!==0 || (e.target as Element).closest('button')) return
            const el=e.currentTarget
            el.setPointerCapture(e.pointerId)
            pan.current={x:e.clientX+el.scrollLeft,y:e.clientY+el.scrollTop}
          }}
          onPointerMove={e=>{
            if (!pan.current || !e.currentTarget.hasPointerCapture(e.pointerId)) return
            e.currentTarget.scrollLeft=pan.current.x-e.clientX
            e.currentTarget.scrollTop=pan.current.y-e.clientY
          }}
          onLostPointerCapture={()=>{pan.current=undefined}}>
          <div className="map-content" style={list?undefined:{width:width*scale,height:height*scale}}>
            <div style={list?undefined:{width,height,transform:'scale('+scale+')',transformOrigin:'top left'}}>
              {!list && <svg width={width} height={height} aria-hidden="true">
                {positions.map(({parent,topic,branch,depth,row})=>{
                  if (!parent) return null
                  const a=x(depth-1)+nodeWidth, b=x(depth), mid=(a+b)/2
                  return <path key={topic.id} data-branch={branch%4} fill="none" stroke="currentColor" strokeWidth="2"
                    d={`M${a},${y(parent.row)} C${mid},${y(parent.row)} ${mid},${y(row)} ${b},${y(row)}`}/>
                })}
              </svg>}
              {positions.map(({topic,branch,depth,row})=>
                <div key={topic.id} data-branch={branch%4} className="map-topic"
                  style={list ? {marginLeft:depth*12} : {left:x(depth),top:y(row)-27,width:nodeWidth}}>
                  {!depth ? <strong title={title}>{title}</strong> : <>
                    <button type="button" className="map-jump" title={topic.label} data-target={topic.id}
                      onClick={()=>{close();onJump(topic.id)}}>
                      <small>H{topic.level}</small><span>{topic.label}</span>
                    </button>
                    {!!topic.children.length && <button className="map-fold" aria-expanded={!folded.has(topic.id)}
                      aria-label={(folded.has(topic.id)?'展开':'折叠')+'「'+topic.label+'」'}
                      onClick={()=>toggle(topic.id)}>{folded.has(topic.id)?'＋':'−'}</button>}
                  </>}
                </div>)}
            </div>
          </div>
        </div>
        <footer>{error ? <span role="alert">{error}</span> : <span>点击标题跳回正文{!list && <> · 拖动画布平移
          <span className="map-keys">，按 + 或 − 缩放，按 0 复位</span>
          <span className="map-touch">，点百分比复位</span>
        </>}</span>}</footer>
      </>}
    </section>
  </dialog>
}
