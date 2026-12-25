import {useState} from 'react'
type Layout={wide:boolean,font:string}
function load(user:string):Record<string,Layout>{
  try{return JSON.parse(localStorage.getItem('thinkflow/'+user+'/layouts')||'{}')??{}}catch{return {}}
}
export function usePageLayout(user:string,page?:string){
  const [pages,setPages]=useState(()=>load(user))
  const [defaults,update]=useState({wide:localStorage.getItem('thinkflow-wide')==='true',font:localStorage.getItem('thinkflow-type-size')||'normal'})
  const special=page&&pages[page]
  const layout=special||defaults
  function save(value?:Layout){
    if(!page)return
    const next={...pages}
    if(value)next[page]=value
    else delete next[page]
    localStorage.setItem('thinkflow/'+user+'/layouts',JSON.stringify(next))
    setPages(next)
  }
  function set(change:Partial<Layout>){
    if(special)return save({...layout,...change})
    const next={...defaults,...change}
    localStorage.setItem('thinkflow-wide',String(next.wide))
    localStorage.setItem('thinkflow-type-size',next.font)
    update(next)
  }
  return {...layout,independent:!!special,setWide:(wide:boolean)=>set({wide}),setFont:(font:string)=>set({font}),
    toggle:()=>save(special?undefined:defaults)}
}
