import { useEffect, useState } from 'react'
import { api } from '../data'
import Dialog from '../Dialog'

type Picture = { id: string, name: string }
export default function RecentImages({ insert, close }: { insert: (item: Picture) => void, close: () => void }) {
  const [images, setImages] = useState<Picture[]>()
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    void api<Picture[]>('assets/images').then(setImages, () => setFailed(true))
  }, [])
  return <Dialog title="最近图片" close={close}>
    <p>点选图片即可复用。若页面已分享，持链接的访客也能看到插入的图片。</p>
    {failed ? <p role="alert">无法加载图片，请联网后重试。</p> :
      !images ? <p role="status">加载中…</p> : !images.length ? <p>上传过的图片会显示在这里。</p> :
      <div className="tf-gallery">{images.map(item =>
        <button key={item.id} onClick={() => insert(item)} title={item.name}>
          <img loading="lazy" decoding="async" src={'/api/assets/'+item.id+'?thumbnail=1'} alt="" />
          <span>{item.name}</span>
        </button>)}
      </div>}
  </Dialog>
}
