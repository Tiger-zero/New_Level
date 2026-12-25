import {useEffect, useState} from 'react'
import {api, type Page} from './data'
import {Icon} from './icons'

type Entry = {pageId:string, blockId:string, title:string, text:string}
type Response = {hits:Entry[], more:boolean}
type Props = {
  id: string
  pages: Page[]
  onOpen: (id:string, block?:string) => void
  onReference: (id:string, block?:string) => void
  onGraph: () => void
}

export default function Backlinks({id,pages,onOpen,onReference,onGraph}:Props) {
  const [data, setData] = useState<Response>()
  const [error, setError] = useState(false)
  const [retry, setRetry] = useState(0)
  const [offset, setOffset] = useState(0)
  useEffect(() => {
    let current = true
    setError(false)
    setData(undefined)
    api<Response>(`pages/${id}/backlinks?offset=${offset}`).then(result => {
      if (current) setData(result)
    }).catch(() => { if (current) setError(true) })
    return () => { current = false }
  }, [id,pages,retry,offset])
  return <section className="ws-backlinks" aria-label="反向引用">
    <header>
      <strong>反向引用</strong>
      <button onClick={() => {setRetry(n => n+1); setOffset(0)}}>刷新</button>
      <button onClick={onGraph}><Icon name="branches" size={16}/>页面关系图</button>
    </header>
    {data?.hits.map(entry => <div key={entry.blockId}>
      <button onClick={() => onOpen(entry.pageId,entry.blockId)}>
        <strong>{entry.title}</strong>
        <span>{entry.text || '定位段落'}</span>
      </button>
      <button onClick={() => onReference(entry.pageId,entry.blockId)}>在右侧打开</button>
    </div>)}
    {error ? <p>暂时无法读取引用，请联网后刷新。</p> : data && !data.hits.length && <p>暂无其他页面引用本页</p>}
    {(offset > 0 || data?.more) && <footer>
      <button disabled={!offset} onClick={() => setOffset(n => n-50)}>上一页</button>
      <button disabled={!data?.more} onClick={() => setOffset(n => n+50)}>下一页</button>
    </footer>}
  </section>
}
