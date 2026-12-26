import type { Placed } from './mindMapLayout'

const pad=26, column=276, width=222, gap=22, lineHeight=22
const maxSide=8192, maxPixels=12_000_000
const tooLarge='导图过大，请先折叠部分章节或缩短标题再导出。'
const failed='无法生成 PNG，请尝试缩小展开层级后重试。'
export class MapExportError extends Error {}

export function imageScale(w:number,h:number) {
  // Keep the backing store below 48 MB even on high-DPI devices.
  const scale=Math.min(2,maxSide/w,maxSide/h,Math.sqrt(maxPixels/(w*h)))
  if (scale<1) throw new MapExportError(tooLarge)
  return scale
}

const segmenter=typeof Intl.Segmenter==='function' ? new Intl.Segmenter('zh',{granularity:'grapheme'}) : null
export function wrapLabel(text:string,limit:number,measure:(text:string)=>number) {
  const lines:string[]=[]
  let line=''
  const glyphs=segmenter?.segment(text) ?? text
  for (const part of glyphs) {
    const glyph=typeof part==='string' ? part : part.segment
    if (line && measure(line+glyph)>limit) {
      lines.push(line)
      line=''
    }
    line+=glyph
  }
  lines.push(line)
  return lines
}

type Box = { x:number; y:number; height:number; span:number; childrenHeight:number; next:number; lines:string[] }

// The screen clamps titles to two lines. Allocate extra space for the full
// labels in the PNG without reserving the tallest node's height on every row.
export function imageLayout(positions:Placed[],measure:(label:string,root:boolean)=>number) {
  const boxes=new Map<Placed,Box>()
  let w=0, chars=0
  for (const p of positions) {
    chars+=p.topic.label.length
    if (chars>64000) throw new MapExportError(tooLarge)
    const x=pad+p.depth*column
    w=Math.max(w,x+width+pad)
    const lines=wrapLabel(p.topic.label,width-(p.depth?50:24),label=>measure(label,!p.depth))
    const height=Math.max(54,lines.length*lineHeight+20)
    boxes.set(p,{x,y:0,height,span:height,childrenHeight:0,next:0,lines})
  }
  // The input is in document order. Measure each subtree bottom up, then
  // center its children in the available space from the root down.
  for (const p of [...positions].reverse()) {
    const box=boxes.get(p)!
    box.span=Math.max(box.height,box.childrenHeight)
    if (p.parent) {
      const parent=boxes.get(p.parent)!
      parent.childrenHeight+=box.span+(parent.childrenHeight?gap:0)
    }
  }
  const h=boxes.get(positions[0])!.span+pad*2
  const scale=imageScale(w,h)
  for (const [p,box] of boxes) {
    const parent=p.parent && boxes.get(p.parent)!
    box.y=(parent?.next ?? pad)+box.span/2
    box.next=box.y-box.childrenHeight/2
    if (parent) parent.next+=box.span+gap
  }
  return {boxes,w,h,scale}
}

export async function downloadMap(viewport:HTMLElement,positions:Placed[]) {
  const canvas=document.createElement('canvas')
  const ctx=canvas.getContext('2d')
  if (!ctx) throw new MapExportError(failed)
  const style=getComputedStyle(viewport)
  const ink=style.getPropertyValue('--ws-ink'), paper=style.getPropertyValue('--ws-paper')
  const root=viewport.querySelector<HTMLElement>('.map-topic')!
  const colors=Array.from({length:4},(_,i)=>{
    const node=viewport.querySelector('.map-topic[data-branch="'+i+'"]')
    return getComputedStyle(node||root).color
  })
  const font='15px '+style.fontFamily, bold='600 '+font
  const {boxes,w,h,scale}=imageLayout(positions,(label,isRoot)=>{
    ctx.font=isRoot?bold:font
    return ctx.measureText(label).width
  })
  canvas.width=Math.floor(w*scale)
  canvas.height=Math.floor(h*scale)
  ctx.scale(scale,scale)
  ctx.fillStyle=style.backgroundColor
  ctx.fillRect(0,0,w,h)
  ctx.lineWidth=2
  for (const [p,box] of boxes) {
    if (!p.parent) continue
    const parent=boxes.get(p.parent)!
    const start=parent.x+width, mid=(start+box.x)/2
    ctx.strokeStyle=colors[p.branch%4]
    ctx.beginPath()
    ctx.moveTo(start,parent.y)
    ctx.bezierCurveTo(mid,parent.y,mid,box.y,box.x,box.y)
    ctx.stroke()
  }
  ctx.textBaseline='middle'
  ctx.lineWidth=1.5
  for (const [p,{x,y,height,lines,childrenHeight}] of boxes) {
    const color=p.depth?colors[p.branch%4]:getComputedStyle(root).color
    ctx.strokeStyle=color
    ctx.fillStyle=p.depth?paper:getComputedStyle(root).backgroundColor
    ctx.beginPath()
    ctx.roundRect(x,y-height/2,width,height,10)
    ctx.fill()
    ctx.stroke()
    if (p.depth) {
      ctx.fillStyle=color
      ctx.font='600 13px '+style.fontFamily
      ctx.textAlign='left'
      ctx.fillText('H'+p.topic.level,x+10,y)
      if (p.topic.children.length && !childrenHeight) ctx.fillText('+',x+width+6,y)
    }
    ctx.fillStyle=p.depth?ink:color
    ctx.font=p.depth?font:bold
    ctx.textAlign=p.depth?'left':'center'
    lines.forEach((text,i)=>ctx.fillText(text,x+(p.depth?38:width/2),y+(i-(lines.length-1)/2)*lineHeight))
  }
  const blob=await new Promise<Blob|null>(resolve=>canvas.toBlob(resolve,'image/png'))
  canvas.width=canvas.height=0
  if (!blob) throw new MapExportError(failed)
  const link=document.createElement('a')
  link.href=URL.createObjectURL(blob)
  const title=Array.from(positions[0].topic.label).slice(0,50).join('').replace(/[\\/:*?"<>|\p{Cc}]/gu,'_')
  link.download=(title||'未命名')+'-思维导图.png'
  try { link.click() } finally { setTimeout(()=>URL.revokeObjectURL(link.href),30000) }
}
