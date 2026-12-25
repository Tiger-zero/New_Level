import {useEffect, useRef, useState} from 'react'
import type {PDFDocumentProxy} from 'pdfjs-dist'
import './next.css'

export type AttachmentFile = {id:string,name:string}
export default function AttachmentReader({file}:{file:AttachmentFile}){
  const [text,setText]=useState('')
  const [doc,setDoc]=useState<PDFDocumentProxy>()
  const [page,setPage]=useState(1)
  const canvas=useRef<HTMLCanvasElement>(null)
  const [message,status]=useState('正在打开附件…')
  const src='/api/assets/'+file.id
  useEffect(()=>{
    const controller=new AbortController()
    let destroy:(()=>void)|undefined
    async function load(){
      const pdf=/\.pdf$/i.test(file.name)
      if(!pdf&&!/\.(txt|md|log|csv|json|ya?ml)$/i.test(file.name))throw Error('这种格式暂不支持预览。')
      const res=await fetch(src,{signal:controller.signal})
      if(!res.ok)throw Error('无法读取附件。')
      const limit=pdf?20<<20:2<<20
      if(Number(res.headers.get('content-length'))>limit){controller.abort();status('文件过大，请下载后打开。');return}
      const bytes=new Uint8Array(await res.arrayBuffer())
      if(bytes.length>limit)throw Error('文件过大，请下载后打开。')
      if(pdf){
        if(new TextDecoder().decode(bytes.slice(0,5))!=='%PDF-')throw Error('文件内容与 PDF 格式不符。')
        const mod=await import('pdfjs-dist')
        const worker=await import('pdfjs-dist/build/pdf.worker.min.mjs?url')
        if(controller.signal.aborted)return
        mod.GlobalWorkerOptions.workerSrc=worker.default
        // Render a single canvas only. Do not enable actions, links or scripts.
        const task=mod.getDocument({data:bytes,maxImageSize:16000000,disableFontFace:true,useWorkerFetch:false})
        destroy=()=>void task.destroy()
        const pdfDoc=await task.promise
        if(!controller.signal.aborted)setDoc(pdfDoc)
      }else{
        if(bytes.includes(0))throw Error('仅支持 UTF-8 文本。')
        setText(new TextDecoder('utf-8',{fatal:true}).decode(bytes))
        status(bytes.length?'':'空文件')
      }
    }
    load().catch(e=>{if(!controller.signal.aborted)status(e.message?.includes('。')?e.message:'无法预览，请下载后打开。')})
    return ()=>{controller.abort();destroy?.()}
  },[file,src])
  useEffect(()=>{
    if(!doc)return
    let active=true,cancel:(()=>void)|undefined
    doc.getPage(page).then(async source=>{
      const el=canvas.current
      if(!active||!el)return
      const original=source.getViewport({scale:1})
      const viewport=source.getViewport({scale:Math.min(2,1500/original.width,2300/original.height)})
      el.width=viewport.width;el.height=viewport.height
      const job=source.render({canvas:el,viewport})
      cancel=()=>job.cancel()
      await job.promise
      if(active)status('')
    }).catch(()=>{if(active)status('此页无法预览，请下载后打开。')})
    return ()=>{active=false;cancel?.()}
  },[doc,page])
  return <div className="ws-reference-body tf-file"><strong>{file.name}</strong>
    <div className="tf-tabs">{doc&&<>
      <button disabled={page===1} onClick={()=>setPage(page-1)}>上一页</button>{page} / {doc.numPages}
      <button disabled={page===doc.numPages} onClick={()=>setPage(page+1)}>下一页</button>
    </>}<a href={src} download={file.name}>下载附件</a></div>
    {message&&<p role="status">{message}</p>}
    {doc?<canvas ref={canvas} aria-label="PDF 预览"/>:<pre>{text}</pre>}
  </div>
}
