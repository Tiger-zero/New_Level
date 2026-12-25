import {useState} from 'react'
import {api,type Page} from './data'

export default function Trash({pages,refresh}:{pages:Page[],refresh:()=>Promise<Page[]>}){
  const [query,filter]=useState('')
  const [plan,setPlan]=useState<{id:string,destination:string,count:number,token:string}>()
  const [error,setError]=useState('')
  const [busy,setBusy]=useState(false)
  const map=new Map(pages.map(p=>[p.id,p]))
  function path(page:Page) {
    const names:string[]=[]
    let parent=page.parentId
    while(parent && map.has(parent) && names.length<pages.length){
      const p=map.get(parent)!
      names.unshift(p.title)
      parent=p.parentId
    }
    return names.join(' / ')||'根目录'
  }
  async function restore(id:string){
    setBusy(true);setError('')
    try{
      const endpoint='pages/'+id+'/restore'
      if(plan?.id===id){
        await api(endpoint+'?scope='+plan.token,'POST')
        setPlan(undefined)
        await refresh()
      }else{
        const info=await api(endpoint)
        setPlan({id,...info})
      }
    }catch(e){setPlan(undefined);setError(e instanceof Error?e.message:'恢复失败')}
    finally{setBusy(false)}
  }
  const matches=pages.filter(p=>p.deletedAt&&p.title.toLowerCase().includes(query.trim().toLowerCase()))
    .sort((a,b)=>b.deletedAt!.localeCompare(a.deletedAt!))
  return <div className="ws-list tf-trash">
    <input type="search" aria-label="搜索回收站" placeholder="按页名查找" value={query} onChange={e=>{filter(e.target.value);setPlan(undefined)}}/>
    {error&&<p role="alert">{error}</p>}
    {!matches.length&&<p>{query?'未找到匹配的页面':'回收站为空'}</p>}
    {matches.map(p=><div key={p.id}><div><strong>{p.title}</strong><small>{path(p)} · {new Date(p.deletedAt!).toLocaleString()}</small>
      {plan?.id===p.id&&<p role="status">将恢复到「{plan.destination}」，包含同批删除的 {plan.count-1} 个子页。原分享链接保持失效。</p>}</div>
      <button disabled={busy} onClick={()=>restore(p.id)}>{plan?.id===p.id?'确认恢复':'恢复页面'}</button>
    </div>)}
  </div>
}
