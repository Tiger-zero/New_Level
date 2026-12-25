import {useEffect, useRef, useState} from 'react'
import {api, list, read, store, type Page, type Snapshot} from './data'
import {subtree} from './knowledge'
import {assetId} from './markdown'
import Dialog from './Dialog'
import VersionPreview from './VersionPreview'
import './offline-library.css'

type FileInfo = {name:string, size?:number}
type Plan = {page:Snapshot, files:Map<string, FileInfo>, size:number}
type Entry = {id:string,title:string,at:number, size:number, missing:string[]}
type Saved = {page:Snapshot, blobs:Map<string,Blob>}
const limit=200*1024*1024
function size(n:number) {
  return n>=1048576?(n/1048576).toFixed(1)+' MB':Math.ceil(n/1024)+' KB'
}
function assets(page:Snapshot) {
  const files=new Map<string,FileInfo>()
  function visit(n:any){
    const id=assetId(n)
    if(id)files.set(id,{name:n.attrs?.name||n.attrs?.alt||'图片 '+id.slice(0,8)})
    for(const mark of n.marks??[]){
      const link=mark.type==='link' && /^\/api\/assets\/([0-9a-f-]{36})$/i.exec(mark.attrs?.href)
      if(link&&!files.has(link[1]))files.set(link[1],{name:n.text||link[1]})
    }
    n.content?.forEach(visit)
  }
  visit(page.doc)
  return files
}

// Only an isolated, read-only view receives blob URLs. They never enter a
// Writer, an editor transaction, a synced page, or the service worker cache.
function LocalReader({saved,back}:{saved:Saved, back:()=>void}) {
  const [view,setView]=useState<{page:Snapshot,urls:Map<string,string>}>()
  const [message,status]=useState('')
  useEffect(()=>{
    const urls=new Map<string,string>()
    saved.blobs.forEach((b,id)=>urls.set(id,URL.createObjectURL(b)))
    const page=structuredClone(saved.page)
    function resolve(n:any){
      if(n.type==='image'){
        const src=urls.get(assetId(n)||'')
        n.attrs.src=src||'data:,'
        if(!src)n.attrs.alt='图片未下载'
      }
      n.content?.forEach(resolve)
    }
    resolve(page.doc)
    setView({page,urls})
    return ()=>urls.forEach(url=>URL.revokeObjectURL(url))
  },[saved])
  return <div className="tf-local-reader" onClickCapture={e=>{
    const a=(e.target as HTMLElement).closest('a')
    if(!a)return
    e.preventDefault()
    e.stopPropagation()
    const id=/^\/api\/assets\/([a-f0-9-]+)$/i.exec(a.getAttribute('href')||'')?.[1]
    const url=id && view?.urls.get(id)
    if(!url){status(id?'附件未下载，请联网后重新下载。':'离线副本不打开外部页面。');return}
    const download=document.createElement('a')
    download.href=url
    download.download=a.download||a.textContent||'附件'
    download.click()
  }}>
    <button onClick={back}>返回离线列表</button>
    <h3>{saved.page.title} · 只读副本</h3>
    {message&&<p role="status">{message}</p>}
    {view&&<VersionPreview doc={view.page.doc}/>}
  </div>
}

export default function OfflineLibrary({user,pages,current,close}:{
  user:string,pages:Page[],current?:string,close:()=>void
}){
  const prefix=user+'/offline/'
  const [saved,setSaved]=useState<Entry[]>([])
  const [reading,show]=useState<Saved>()
  const [root,select]=useState(current||pages[0]?.id||'')
  const [selected,choose]=useState(new Set([root]))
  const [allowed,permit]=useState<Set<string>>()
  const [available,capacity]=useState<number>()
  const [plans,preview]=useState<Plan[]>([])
  const [message,status]=useState('')
  const [busy,working]=useState(false)
  const [remove,confirm]=useState('')
  const controller=useRef<AbortController>(undefined)
  async function refresh(){
    setSaved((await list<Entry>(prefix+'info/')).sort((a,b)=>b.at-a.at))
    const estimate=await navigator.storage?.estimate?.().catch(()=>undefined)
    if(estimate?.quota)capacity(Math.max(0,estimate.quota-(estimate.usage||0)))
  }
  useEffect(()=>{
    refresh().catch(()=>status('无法读取本机存储，请检查浏览器设置。'))
    api<{id:string,shared:boolean}[]>('capture').then(rows=>permit(new Set(rows.filter(p=>!p.shared).map(p=>p.id)))).catch(()=>status('无法联网，仍可打开已下载的页面。'))
    return ()=>controller.current?.abort()
  },[user])
  const total=plans.reduce((sum,p)=>sum+p.size,0)
  const subset=subtree(pages,root)
  async function prepare(signal:AbortSignal){
    const next:Plan[]=[]
    let count=0, bytes=0
    for(const id of selected){
      signal.throwIfAborted()
      const page=await api<Snapshot>('pages/'+id+'?private')
      if(page.live)throw Error('协作页面不可下载。')
      const files=assets(page)
      count+=files.size
      if(count>500)throw Error('一次最多检查 500 个附件，请减少所选页数。')
      let n=new Blob([JSON.stringify(page)]).size
      for(const [key,file] of files){
        const res=await fetch('/api/assets/'+key,{method:'HEAD',signal,cache:'no-store'})
        if(!res.ok||!res.headers.has('content-length'))continue
        file.size=Number(res.headers.get('content-length'))
        n+=file.size
      }
      bytes+=n
      if(bytes>limit)throw Error('预计超过 200 MB，请减少所选页数。')
      next.push({page,files,size:n})
    }
    preview(next)
  }
  async function download(signal:AbortSignal){
    const updates:[string,Entry|Saved][]=[]
    let failed=0
    for(const {page,files} of plans){
      const blobs=new Map<string,Blob>()
      const missing:string[]=[]
      let bytes=new Blob([JSON.stringify(page)]).size
      for(const [key,file] of files){
        if(file.size===undefined){missing.push(file.name);continue}
        const res=await fetch('/api/assets/'+key,{signal,cache:'no-store'})
        if(!res.ok){missing.push(file.name);continue}
        const blob=await res.blob()
        if(blob.size!==file.size)throw Error('附件大小已变，请重新检查。')
        bytes+=blob.size
        blobs.set(key,blob)
      }
      if(missing.length&&saved.some(p=>p.id===page.id))throw Error('有附件缺失，已保留原副本。')
      failed+=missing.length
      updates.push([prefix+'data/'+page.id,{page,blobs}],[prefix+'info/'+page.id,{id:page.id,title:page.title,at:Date.now(),size:bytes,missing}])
    }
    // Recheck the permission and snapshot after slow downloads, before
    // atomically replacing this account's library entries.
    for(const {page} of plans){
      signal.throwIfAborted()
      const now=await api<Snapshot>('pages/'+page.id+'?private')
      if(now.live||now.version!==page.version||now.instanceId!==page.instanceId)throw Error('页面已变更，请重新检查。')
    }
    signal.throwIfAborted()
    await store(updates)
    await refresh()
    status('已下载 '+plans.length+' 页'+(failed?'，缺失 '+failed+' 个附件。':'。'))
    preview([])
  }
  async function run(action:(signal:AbortSignal)=>Promise<void>){
    controller.current=new AbortController()
    working(true);status('')
    try{await action(controller.current.signal)}
    catch(e){
      preview([])
      status(e instanceof TypeError?'网络不可用，请稍后重试。':e instanceof DOMException?'本机空间不足或存储不可用。':e instanceof Error?e.message:'操作失败，请重试。')
    }finally{working(false)}
  }
  return <Dialog title="离线阅读" close={close}>
    {reading?<LocalReader saved={reading} back={()=>show(undefined)}/>:<div className="tf-library">
      <p>仅下载未分享页面的服务器版本，供此浏览器中的当前账号阅读。不会覆盖草稿。请在可信设备使用。</p>
      {!navigator.serviceWorker?.controller&&<p role="alert">当前没有离线启动支持。请使用 HTTPS 或 localhost，等缓存完成后刷新再试。</p>}
      {message&&<p role="status">{message}</p>}
      <h3>本机副本 · {available===undefined?'容量未知':'可用约 '+size(available)}</h3>
      {saved.length===0&&<p>还没有下载页面。</p>}
      {saved.map(p=><div className="tf-local-row" key={p.id}>
        <div><strong>{p.title}</strong><small>{new Date(p.at).toLocaleString()} · {size(p.size)}</small>
          {p.missing.length>0&&<small>未下载 · {p.missing.join('、')}</small>}
          {remove===p.id&&<small>仅清除此页离线副本，本机草稿和服务器内容保留。</small>}
        </div>
        <button disabled={busy} onClick={()=>run(async()=>{
          const data=await read<Saved>(prefix+'data/'+p.id)
          if(!data)throw Error('本机副本已清除。')
          show(data)
        })}>阅读</button>
        <button disabled={busy} onClick={()=>remove===p.id?run(async()=>{
          await store([[prefix+'info/'+p.id,undefined],[prefix+'data/'+p.id,undefined]])
          confirm('');await refresh()
        }):confirm(p.id)}>{remove===p.id?'确认清除':'清除'}</button>
      </div>)}
      {allowed&&<fieldset disabled={busy}>
        <legend>下载或更新</legend>
        <select aria-label="选择目录" value={root} onChange={e=>{
          const id=e.target.value
          select(id);choose(new Set(allowed.has(id)?[id]:[]));preview([]);status('')
        }}>{pages.map(p=><option key={p.id} value={p.id}>{p.title}</option>)}</select>
        <div className="tf-local-pick">{subset.map(p=><label key={p.id}>
          <input type="checkbox" disabled={!allowed.has(p.id)} checked={allowed.has(p.id)&&selected.has(p.id)} onChange={e=>{
            const ids=new Set([...selected].filter(id=>allowed.has(id)))
            if(e.target.checked)ids.add(p.id);else ids.delete(p.id)
            choose(ids);preview([]);status('')
          }}/>{p.title}{!allowed.has(p.id)&&'（已分享或不可用）'}
        </label>)}</div>
        {plans.length>0?<><p>预计 {size(total)} · {plans.length} 页</p>
          {plans.flatMap(({page,files})=>[...files].filter(([,v])=>v.size===undefined).map(([id,f])=><p key={page.id+id}>缺失附件 · {page.title} / {f.name}</p>))}
          <button className="ws-primary" disabled={available!==undefined&&available<total} onClick={()=>run(download)}>下载到本机</button>
        </>:<button disabled={!selected.size||![...selected].every(id=>allowed.has(id))||selected.size>50} onClick={()=>run(prepare)}>检查大小与附件</button>}
        <small>{busy?'处理中…':'每次最多 50 页、500 个附件、200 MB。'}</small>
      </fieldset>}
    </div>}
  </Dialog>
}
