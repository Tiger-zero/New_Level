import {useEffect, useLayoutEffect, useRef, useState} from 'react'
import {api} from './data'

type Node = {id:string, title:string, depth:number}
type Edge = {src:string, dst:string, kind:'tree'|'link'}
type Graph = {nodes:Node[], edges:Edge[], limited:boolean}
type Navigation = {onOpen:(id:string) => void}

function Diagram({data,onOpen}:Navigation & {data:Graph}) {
  // Place each breadth-first layer in its own column with fixed row spacing.
  // This keeps hit targets distinct even at the 32-page limit.
  const ref = useRef<HTMLDivElement>(null)
  const layers = [0,1,2].map(depth => data.nodes.filter(node => node.depth===depth)).filter(group => group.length)
  const height = Math.max(4,...layers.map(group => group.length))*48
  const width = layers.length===3 ? 630 : 470
  const position = new Map<string,{x:number, y:number}>()
  layers.forEach((group,i) => group.forEach((node,j) => {
    const x = 14+i*(width-160)/(layers.length-1)
    const y = (height-48*group.length)/2+48*j+24
    position.set(node.id,{x,y})
  }))
  useLayoutEffect(() => {
    const panel = ref.current!
    panel.scrollTop = (height-panel.clientHeight)/2
  }, [height])
  return <div ref={ref} className="ws-graph-scroll">
    <div style={{width,height,position:'relative',margin:'auto'}}>
      <svg width={width} height={height} aria-hidden="true">
        {(['link','tree'] as const).map(kind =>
          <marker key={kind} id={'arrow-'+kind} markerWidth="6" markerHeight="6" refX="6" refY="3" orient="auto">
            <path d="M0 0 L6 3 L0 6 Z" fill={kind==='tree'?'var(--ws-muted)':'var(--ws-active)'}/>
          </marker>)}
        {data.edges.map(({src,dst,kind}) => {
          const a=position.get(src)!, b=position.get(dst)!
          const reverse = b.x<a.x
          const x1 = a.x+(reverse?0:132), x2 = b.x+(b.x>a.x ? 0 : 132)
          const bend = a.x===b.x ? x1+17 : (x1+x2)/2
          const shift = reverse ? -4 : 4
          const y1 = a.y+shift, y2 = b.y+shift
          return <path key={src+dst+kind} d={`M${x1} ${y1} C${bend} ${y1},${bend} ${y2},${x2} ${y2}`}
            stroke={kind==='tree'?'var(--ws-muted)':'var(--ws-active)'} strokeWidth="1.4" strokeDasharray={kind==='tree'?'5 3':undefined}
            markerEnd={`url(#arrow-${kind})`} fill="none"/>
        })}
      </svg>
      {data.nodes.map(node => {
        const {x,y} = position.get(node.id)!
        return <button key={node.id} type="button" title={node.title} style={{left:x,top:y-18}}
          aria-current={node.depth===0?'page':undefined} onClick={() => onOpen(node.id)}>{node.title}</button>
      })}
    </div>
  </div>
}

export default function PageGraph({id,onOpen}:Navigation & {id:string}) {
  const [tree,setTree] = useState(true)
  const [links,setLinks] = useState(true)
  const [deep,setDeep] = useState(false)
  const [list,setList] = useState(() => matchMedia('(max-width: 540px)').matches)
  const [data,setData] = useState<Graph>()
  const [error,setError] = useState(false)
  useEffect(() => {
    let current=true
    setData(undefined)
    setError(false)
    api<Graph>(`pages/${id}/graph?depth=${deep?2:1}&tree=${+tree}&links=${+links}`)
      .then(result => {if (current) setData(result)})
      .catch(() => {if (current) setError(true)})
    return () => {current=false}
  },[id,tree,links,deep])
  const names = new Map(data?.nodes.map(n => [n.id,n.title]))
  return <section className="ws-graph">
    <div className="ws-graph-filters">
      <label><input type="checkbox" checked={tree} onChange={e=>setTree(e.target.checked)}/>父子页面</label>
      <label><input type="checkbox" checked={links} onChange={e=>setLinks(e.target.checked)}/>页面引用</label>
      <label><input type="checkbox" checked={deep} onChange={e=>setDeep(e.target.checked)}/>展开两层</label>
      <button onClick={()=>setList(v=>!v)}>{list?'图形视图':'文字列表'}</button>
    </div>
    {!data ? <p role="status">{error?'暂时无法读取页面关系，请联网重试。':'正在读取…'}</p> :
      !data.edges.length ? <p>当前范围内没有关联页面</p> : <>
        <p>共 {data.nodes.length} 页{data.limited?'（仅显示附近的 32 页）':''} · 虚线从上级指向子页，实线从引用处指向原文。</p>
        {list ? <div className="ws-graph-list">{data.edges.map(({src,dst,kind}) =>
          <div key={src+dst+kind}>
            <button onClick={()=>onOpen(src)}>{names.get(src)}</button>
            <span>{kind==='tree'?'下含':'引用'} →</span>
            <button onClick={()=>onOpen(dst)}>{names.get(dst)}</button>
          </div>)}</div> :
          <Diagram data={data} onOpen={onOpen}/>}
      </>}
  </section>
}
