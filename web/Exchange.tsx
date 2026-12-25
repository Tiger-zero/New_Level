import {useMemo, useRef, useState} from 'react'
import {readMarkdown, textOf, type DocNode} from './markdown'
import {branch, treePackage, checkDoc, importPackage, makePackage, MAX_PACKAGE, openPackage, pageMarkdown, type ImportPackage} from './portable'
import {api, type Page, type Snapshot} from './data'
import './exchange.css'

type Props = {pages?: Page[],doc?:DocNode,title:string,pageId?:string,onImport:(doc:any,title:string)=>Promise<void>}
type Preview = {doc:DocNode,title:string,warnings:string[],pkg?:ImportPackage}

function download(data:BlobPart, mime:string, filename:string) {
  const url=URL.createObjectURL(new Blob([data],{type:mime}))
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
export default function Exchange({pages=[],doc,title,pageId,onImport}: Props) {
  const tree=useMemo(()=>branch(pageId || '',pages),[pageId,pages])
  const [selected,setSelected]=useState(new Set<string>())
  const picker=useRef<HTMLInputElement>(null)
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
  async function fetchAsset(id:string) {
    const response=await fetch('/api/assets/'+id,{cache:'no-store'})
    if(!response.ok) throw Error('无法下载附件 '+id+'（'+response.status+'）。')
    if(Number(response.headers.get('content-length'))>MAX_PACKAGE) throw Error('单个附件超过 128 MiB。')
    return {data:new Uint8Array(await response.arrayBuffer()),mime:(response.headers.get('x-asset-type') || response.headers.get('content-type') || 'application/octet-stream').split(';')[0],name:nameFromHeader(response.headers.get('content-disposition'))}
  }
  function exportTree() {
    if (!doc || !pageId) return
    const items=tree.filter(item=>item.id===pageId || selected.has(item.id))
    void run('正在生成离线资料包',async()=>{
      const result=await treePackage(items, async item=>{
        if (item.id===pageId) return doc
        const snapshot=await api<Snapshot>('pages/'+item.id)
        if (snapshot.parentId!==item.parentId || snapshot.deletedAt || snapshot.title!==item.title)
          throw Error('页面结构已更改，请刷新后重新选择。')
        return snapshot.doc
      },fetchAsset,location.origin)
      download(result.zip.slice().buffer,'application/zip',label+'-资料包.zip')
      setNotice('已生成 '+items.length+' 页、'+result.assets+' 个附件。解压后打开 index.html。'+
        (result.omitted?'未选页面的链接仅保留文字。':''))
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
