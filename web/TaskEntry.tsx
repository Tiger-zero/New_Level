import {useEffect, useState} from 'react'
import {api} from './data'
import {Icon} from './icons'

// Read the private count only, never fetch the workspace's task text
// until the owner explicitly opens the task dialog.
export function TaskEntry({open}:{open:()=>void}) {
  const [count,setCount]=useState(0)
  useEffect(()=>{
    let serial=0
    const update=async()=>{
      if (document.hidden || !navigator.onLine) return
      const ticket=++serial
      try {
        const data=await api<{count:number}>('tasks/reminders')
        if (ticket===serial) setCount(data.count)
      } catch { /* The next visible poll retries. */ }
    }
    void update()
    const timer=window.setInterval(update,30000)
    window.addEventListener('thinkflow:reminders',update)
    document.addEventListener('visibilitychange',update)
    return ()=>{
      serial++
      clearInterval(timer)
      window.removeEventListener('thinkflow:reminders',update)
      document.removeEventListener('visibilitychange',update)
    }
  },[])
  return <button type="button" className="ws-icon" style={{position:'relative'}} aria-label="我的待办" onClick={open}
    title={count ? '我的待办 · '+count+' 条到时提醒' : '我的待办'}>
    <Icon name="tasks"/>
    {count>0 && <span aria-hidden style={{position:'absolute',top:-1,right:0,background:'var(--ws-button)',
      color:'white',borderRadius:8,minWidth:15,paddingInline:3,fontSize:10,lineHeight:'15px'}}>{count>99?'99+':count}</span>}
  </button>
}
