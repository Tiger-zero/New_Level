import {useEffect, useMemo, useRef, useState} from 'react'
import {readMarkdown, textOf, type DocNode} from './markdown'
import {branch, treeHTML, treePackage, type TreeReader, checkDoc, importPackage, makePackage, MAX_PACKAGE, openPackage, pageMarkdown, type ImportPackage} from './portable'
import {api, type Page, type Snapshot} from './data'
import './exchange.css'

type Props = {saved?:boolean,pages?: Page[],doc?:DocNode,title:string,pageId?:string,onImport:(doc:any,title:string)=>Promise<void>}
type Preview = {doc:DocNode,title:string,warnings:string[],pkg?:ImportPackage}

function download(data:BlobPart, mime:string, filename:string) {
  const url=URL.createObjectURL(data instanceof Blob ? data : new Blob([data],{type:mime}))
  const a=document.createElement('a')
  a.href=url
  a.download=filename
  a.click()
  setTimeout(()=>URL.revokeObjectURL(url),30000)
}
const message=(error:unknown)=>error instanceof Error ? error.message : '文件处理失败，请重试。'
function nameFromHeader(header:string|null) {
  const part=header?.match(/filename\*=UTF-8''([^;]+)/i)
  if(part) {try {return decodeURIComponent(part[1])} catch {return undefined}}
  return header?.match(/filename="([^"]+)"/i)?.[1]
}

async function requestTree(body:Blob,signal:AbortSignal) {
  let result:Response
  try {
    result=await fetch('/api/export/tree',{method:'POST',body,signal,cache:'no-store'})
  } catch (err) {
    // A connection can fail before a response even when navigator.onLine is true.
    if (!signal.aborted && err instanceof TypeError) return
    throw err
  }
  if (!result.ok) {
    // Older servers return a plain Go 404/405. New API validation and
    // authorization errors must never be bypassed with a local download.
    if ([404,405].includes(result.status) && result.headers.get('content-type')?.startsWith('text/plain')) return
    const detail=await result.json().catch(()=>null)
    throw Error(detail?.message || '资料包下载失败，请重试。')
  }
  // Once streaming starts, a broken response may mean an attachment failed
  // its checksum. Do not silently package those same bytes locally.
  const zip=await result.blob().catch(()=>null)
  if (!zip || zip.type!=='application/zip' || !zip.size || zip.size>MAX_PACKAGE ||
      zip.size!==Number(result.headers.get('X-Archive-Size'))) throw Error('资料包下载不完整，请重试。')
  return zip
}

export default function Exchange({saved=false,pages=[],doc,title,pageId,onImport}: Props) {
  const tree=useMemo(()=>branch(pageId || '',pages),[pageId,pages])
  const [selected,setSelected]=useState(new Set<string>())
  const picker=useRef<HTMLInputElement>(null)
  const transfer=useRef<AbortController | null>(null)
  useEffect(()=>()=>transfer.current?.abort(),[])
  const [busy,setBusy]=useState('')
  const [notice,setNotice]=useState('')
  const [failed,setFailed]=useState(false)
  const [preview,setPreview]=useState<Preview>()
  const label=title.replace(/[\\/:*?"<>|\x00-\x1f]/g,'_').slice(0,120) || '文档'

  async function run(label:string,action:()=>Promise<void>) {
    setBusy(label); setNotice(''); setFailed(false)
    try {await action()} catch(e) {setFailed(true); setNotice(message(e))}
    finally {setBusy('')}
  }
  function md() {
    if (!doc) return
    void run('正在生成 Markdown',async()=>{
      const {markdown,warnings}=pageMarkdown(doc,pageId,location.origin)
      download(markdown,'text/markdown;charset=utf-8',label+'.md')
      setNotice(['已生成 Markdown。',...warnings].join(' '))
    })
  }
  async function fetchAsset(id:string,signal?:AbortSignal) {
    const response=await fetch('/api/assets/'+id,{cache:'no-store',signal})
    if(!response.ok) throw Error('无法下载附件 '+id+'（'+response.status+'）。')
    if(Number(response.headers.get('content-length'))>MAX_PACKAGE) throw Error('单个附件超过 128 MiB。')
    return {data:new Uint8Array(await response.arrayBuffer()),mime:(response.headers.get('x-asset-type') || response.headers.get('content-type') || 'application/octet-stream').split(';')[0],name:nameFromHeader(response.headers.get('content-disposition'))}
  }
  function exportTree() {
    if (!doc || !pageId) return
    const items=tree.filter(item=>item.id===pageId || selected.has(item.id))
    void run('正在生成离线资料包',async()=>{
      const controller=new AbortController()
      transfer.current=controller
      const {signal}=controller
      const read:TreeReader=async item=>{
        signal.throwIfAborted()
        if (item.id===pageId) return doc
        const snapshot=await api<Snapshot>('pages/'+item.id)
        if (snapshot.parentId!==item.parentId || snapshot.deletedAt || snapshot.title!==item.title)
          throw Error('页面结构已更改，请刷新后重新选择。')
        return snapshot.doc
      }
      const finish=(zip:BlobPart,assets:number,omitted:boolean)=>{
        signal.throwIfAborted()
        download(zip,'application/zip',label+'-资料包.zip')
        setNotice('已生成 '+items.length+' 页、'+assets+' 个附件。解压后打开 index.html。'+
          (omitted?'未选页面的链接仅保留文字。':''))
      }
      // Keep drafts on this device. Very large HTML manifests exceed the
      // normal JSON API request limit and still use the local packer.
      if (saved && navigator.onLine) {
        const {omitted,...manifest}=await treeHTML(items,read,location.origin)
        const body=new Blob([JSON.stringify(manifest)],{type:'application/json'})
        if (body.size<=16*1024*1024) {
          const zip=await requestTree(body,signal)
          if (zip) return finish(zip,manifest.assets.length,omitted)
        }
      }
      const result=await treePackage(items,read,id=>fetchAsset(id,signal),location.origin)
      finish(result.zip.slice().buffer,result.assets,result.omitted)
    })
  }
  function zip() {
    if (!doc) return
    void run('正在打包正文与附件',async()=>{
      const result=await makePackage(doc,title,pageId,fetchAsset,location.origin)
      download(result.zip.slice().buffer,'application/zip',label+'.zip')
      setNotice(['已生成图文包，含 '+result.manifest.assets.length+' 个附件。解压后打开 index.html 即可阅读。',...result.manifest.warnings].join(' '))
    })
  }
  function choose(file:File) {
    setPreview(undefined)
    void run('正在读取文件',async()=>{
      if(file.size>MAX_PACKAGE) throw Error('文件超过 128 MiB。')
      if(/\.zip$/i.test(file.name)) {
        const pkg=await openPackage(new Uint8Array(await file.arrayBuffer()))
        setPreview({doc:pkg.doc,title:pkg.manifest.title,warnings:pkg.manifest.warnings,pkg})
      } else {
        if(!/\.(?:md|markdown|txt)$/i.test(file.name)) throw Error('请选择 Markdown 文件或本应用导出的图文 ZIP。')
        if(file.size>8*1024*1024) throw Error('Markdown 超过 8 MiB。')
        const result=readMarkdown(new TextDecoder('utf-8',{fatal:true}).decode(await file.arrayBuffer()))
        checkDoc(result.doc)
        setPreview({...result,title:file.name.replace(/\.[^.]+$/,'') || '导入文档'})
      }
    })
  }
  function confirm(p:Preview) {
    void run('正在导入新文档',async()=>{
      const content=p.pkg ? await importPackage(p.pkg,async file=>{
        const form=new FormData()
        form.append('file',file)
        const result=await api<{id:string}>('assets','POST',form)
        return result.id
      },location.origin) : p.doc
      await onImport(content,p.title.trim() || '导入文档')
      setPreview(undefined)
      setNotice('已创建导入文档。')
    })
  }
  return <section className="exchange" aria-label="导入与导出">
    {doc && <div className="exchange-section">
      <h3>导出文档</h3>
      <p>Markdown 保留常用排版。图文包含原始正文、附件和离线阅读页，可再次导入。</p>
      <div className="exchange-actions">
        <button type="button" disabled={!!busy || !doc} onClick={md}>下载 Markdown</button>
        <button type="button" disabled={!!busy || !doc} onClick={zip}>下载图文 ZIP</button>
      </div>
      {tree.length>0 && <details className="tf-tree-export">
        <summary>按页面树导出资料包</summary>
        <p>当前页使用打开的正文，子页使用服务器上的内容。只导出所选页面及附件，不含讨论、答卷和历史。最多 100 页、128 MiB，仅供离线阅读。</p>
        <div className="exchange-actions">
          <button disabled={!!busy} onClick={()=>setSelected(new Set(tree.map(p=>p.id)))}>全选子页</button>
          <button disabled={!!busy} onClick={()=>setSelected(new Set())}>只选当前页</button>
        </div>
        <div className="tf-tree-list">
          {tree.map(item=><label key={item.id} style={{paddingLeft:Math.min(10,item.depth)*12}}>
            <input type="checkbox" disabled={!!busy || !item.depth} checked={!item.depth || selected.has(item.id)}
              onChange={e=>{
                const next=new Set(selected)
                if (e.target.checked) next.add(item.id)
                else next.delete(item.id)
                setSelected(next)
              }} />
            {item.title}
          </label>)}
        </div>
        <button disabled={!!busy} onClick={exportTree}>下载资料包 ZIP（{tree.filter(item=>!item.depth || selected.has(item.id)).length} 页）</button>
      </details>}
    </div>}
    <div className="exchange-section">
      <h3>导入为新文档</h3>
      <p>选择 UTF-8 Markdown 或本应用导出的图文 ZIP。普通 Markdown 会分配新块 ID。</p>
      <input ref={picker} type="file" accept=".md,.markdown,.txt,.zip" hidden aria-label="选择导入文件" onChange={e=>{
        const f=e.target.files?.[0]
        e.target.value=''
        if(f) choose(f)
      }}/>
      <button type="button" disabled={!!busy} onClick={()=>picker.current?.click()}>选择文件…</button>
    </div>
    {preview && <div className="exchange-preview">
      <label>新文档标题<input maxLength={200} value={preview.title} onChange={e=>setPreview({...preview,title:e.target.value})}/></label>
      <p>{preview.doc.content?.length || 0} 个顶层块 · {preview.pkg?.manifest.assets.length || 0} 个包内附件</p>
      <blockquote>{(preview.doc.content || []).slice(0,4).map(textOf).join(' ').slice(0,180) || '（无文本预览）'}</blockquote>
      {!!preview.warnings.length && <ul>{preview.warnings.map((w,i)=><li key={i}>{w}</li>)}</ul>}
      <div className="exchange-actions"><button className="ws-primary" type="button" disabled={!!busy || !preview.title.trim()} onClick={()=>confirm(preview)}>确认导入</button><button type="button" disabled={!!busy} onClick={()=>setPreview(undefined)}>取消</button></div>
    </div>}
    {(busy || notice) && <p role={failed?'alert':'status'} className={failed?'exchange-error':''}>{busy || notice}</p>}
  </section>
}
