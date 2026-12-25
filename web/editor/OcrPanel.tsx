import {useEffect, useRef, useState} from 'react'
import {api} from '../data'
import './ocr-panel.css'

const limit=20000
type State='loading'|'busy'|'ready'|'error'|'saving'

// Never forward a URL to the OCR library. Draw the already-decoded local asset,
// flatten transparency on white, and cap the working image on high-DPI screens.
async function pixels(image:HTMLImageElement) {
  const w=image.naturalWidth,h=image.naturalHeight
  if (!w || !h) throw new Error('图片不可用')
  const scale=Math.min(1,3200/Math.max(w,h),Math.sqrt(2500000/(w*h)))
  const canvas=document.createElement('canvas')
  canvas.width=Math.max(1,Math.round(w*scale))
  canvas.height=Math.max(1,Math.round(h*scale))
  const ctx=canvas.getContext('2d')!
  ctx.fillStyle='#fff'
  ctx.fillRect(0,0,canvas.width,canvas.height)
  ctx.drawImage(image,0,0,canvas.width,canvas.height)
  try {
    const blob=await new Promise<Blob>((resolve,reject)=>canvas.toBlob(b=>b?resolve(b):reject()))
    return blob.arrayBuffer()
  } finally {
    canvas.width=0
    canvas.height=0
  }
}

export default function OcrPanel({image,id,close}:{image:HTMLImageElement;id:string;close:()=>void}) {
  const path='assets/'+id+'/text'
  const [state,setState]=useState<State>('loading')
  const [status,setStatus]=useState('正在读取已保存的文字…')
  const [saved,setSaved]=useState('')
  const [text,setText]=useState('')
  const running=useRef<Worker | null>(null)
  const length=Array.from(text).length
  function stop() {
    running.current?.terminate()
    running.current=null
  }
  function cancel() {
    stop()
    setState('ready')
    setStatus('已取消识别，可以手动输入。')
  }
  async function recognize() {
    setState('busy')
    setStatus('正在加载本机识别引擎和中英文语言包…')
    function failed() {
      stop()
      setState('ready')
      setStatus('识别失败，请检查网络和浏览器支持，或手动输入文字。')
    }
    try {
      const engine=new Worker(new URL('./ocr-engine.ts',import.meta.url),{type:'module'})
      running.current=engine
      engine.onerror=failed
      engine.onmessage=({data})=>{
        if (running.current!==engine) return
        if (data.error) {failed();return}
        if (data.progress!==undefined) {
          setStatus('正在本机识别 · '+data.progress+'%')
          return
        }
        stop()
        if (data.text) setText(data.text)
        setState('ready')
        setStatus(data.text?'识别完成，请校对后保存。':'未识别到文字，可以手动输入。')
      }
      const png=await pixels(image)
      if (running.current===engine) engine.postMessage(png,[png])
    } catch {failed()}
  }
  useEffect(()=>{
    let active=true
    api<{text:string}>(path).then(result=>{
      if (!active) return
      setSaved(result.text)
      setText(result.text)
      if (result.text) {
        setState('ready')
        setStatus('已读取保存的文字。重新识别会替换当前草稿。')
      } else void recognize()
    },()=>{
      if (!active) return
      setState('error')
      setStatus('读取失败，请联网后重新打开。')
    })
    return ()=>{active=false;stop()}
  },[path])
  async function save() {
    setState('saving')
    setStatus('正在保存…')
    try {
      const result=await api<{text:string}>(path,'PUT',{text:text.trim()})
      setText(result.text)
      setSaved(result.text)
      setStatus(result.text?'已保存，可以在工作区搜索这张图片。':'已清除图片的检索文字。')
    } catch {
      setStatus('保存失败，请检查网络后重试。')
    }
    setState('ready')
  }
  return <section aria-label="图片文字" className="ocr-panel">
    <header>
      <strong>识别文字</strong>
      <span>图片在本机识别，确认后仅保存到你的搜索索引。</span>
      <button type="button" onClick={close} disabled={state==='saving'}>返回图片</button>
    </header>
    <textarea aria-label="校对图片文字" value={text} onChange={e=>setText(e.target.value)}
      placeholder="支持简体中文、英文和数字，可手动校对。清空后保存可移除索引。"
      disabled={state!=='ready'} rows={4} spellCheck={false}/>
    <footer>
      <span role="status">{length>limit?'请先缩短到 20000 字以内。':status}</span>
      {state==='busy' && <button type="button" onClick={cancel}>取消识别</button>}
      {(state==='ready' || state==='saving') && <>
        <button type="button" disabled={state!=='ready'} onClick={recognize}>重新识别</button>
        <button type="button" onClick={save} disabled={state!=='ready' || length>limit || text.trim()===saved}>
          {text.trim() || !saved?'保存文字':'清除文字'}
        </button>
      </>}
    </footer>
  </section>
}
