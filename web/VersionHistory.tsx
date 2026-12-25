import { HistoryExtract } from './HistoryExtract'
import type {Editor} from '@tiptap/core'
import { useEffect, useState } from 'react'
import { api, uuid, type Doc } from './data'
import { Icon } from './icons'
import VersionPreview from './VersionPreview'

type Entry = { version: number; createdAt: string; pinned: boolean; guest?: boolean }
type Props = {
  editor:Editor|null; close:()=>void
  pageId: string
  version: number
  unsaved: boolean
  live?: boolean
  busy: boolean
  onSettings: () => void
  onRestore: (version: number, key: string) => Promise<void>
}

const batch = 50
const errorText = (e: unknown) => e instanceof TypeError ? '无法连接服务器，请检查网络后重试。' : String(e)

export default function VersionHistory({ editor,close,pageId, version, unsaved, live, busy, onSettings, onRestore }: Props) {
  const [entries, setEntries] = useState<Entry[]>([])
  const [more, setMore] = useState(false)
  const [pending, setPending] = useState(true)
  const [error, setError] = useState('')
  const [preview, setPreview] = useState<{ version: number; doc: Doc; key: string }>()
  const path = 'pages/' + pageId + '/history'
  const disabled = busy || pending

  useEffect(() => {
    let live = true
    void api<Entry[]>(path + '?limit=' + (batch + 1))
      .then(rows => {
        if (!live) return
        setEntries(rows.slice(0, batch))
        setMore(rows.length > batch)
      })
      .catch(e => { if (live) setError(errorText(e)) })
      .finally(() => { if (live) setPending(false) })
    return () => { live = false }
  }, [path])

  async function perform(action: () => Promise<void>) {
    if (disabled) return
    setError('')
    setPending(true)
    try {
      await action()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setPending(false)
    }
  }

  function loadMore() {
    void perform(async () => {
      const rows = await api<Entry[]>(path + '?limit=' + (batch + 1) + '&before=' + entries.at(-1)!.version)
      setEntries(old => old.concat(rows.slice(0, batch)))
      setMore(rows.length > batch)
    })
  }

  function togglePin(entry: Entry) {
    void perform(async () => {
      const pinned = !entry.pinned
      await api(path + '/' + entry.version, 'PATCH', { pinned })
      setEntries(old => old.map(v => v.version === entry.version ? { ...v, pinned } : v))
    })
  }

  function select(entry: Entry) {
    void perform(async () => {
      const { doc } = await api<{ doc: Doc }>(path + '/' + entry.version)
      // A retry after a lost response must refer to the same restore operation.
      setPreview({ version: entry.version, doc, key: uuid() })
    })
  }

  return (
    <div className="ws-history">
      <div className="ws-history-intro">
        <span>标记为重要的版本将永久保留。</span>
        <button disabled={disabled} onClick={onSettings}>保留设置</button>
      </div>
      {error && <p className="ws-notice" role="alert">{error}</p>}
      {pending && !entries.length && <p role="status">正在读取历史版本…</p>}
      <div className="ws-list" aria-busy={pending}>
        {entries.map(v => {
          const pinLabel = v.pinned ? '取消 v' + v.version + ' 的重要标记' : '标记 v' + v.version + ' 为重要版本'
          return (
            <div key={v.version} className="ws-history-row">
              <button disabled={disabled} aria-pressed={preview?.version === v.version} onClick={() => select(v)}>
                v{v.version} · {new Date(v.createdAt).toLocaleString('zh-CN')}
                {v.guest && <small>匿名访客</small>}
                {v.version === version && <small>当前</small>}
              </button>
              <button className="ws-icon" aria-label={pinLabel} title={pinLabel} disabled={disabled}
                aria-pressed={v.pinned} onClick={() => togglePin(v)}>
                <Icon name="pin" />
              </button>
            </div>
          )
        })}
        {more && <button disabled={disabled} onClick={loadMore}>加载更早版本</button>}
      </div>
      {preview && (
        <>
          <VersionPreview key={preview.version} doc={preview.doc} />
          <HistoryExtract key={preview.version} doc={preview.doc} editor={editor} close={close}/>
          <footer>
            {unsaved && <small>{live ? '请等待实时同步完成。' : '请先处理未同步草稿。'}</small>}
            <button disabled={disabled || unsaved} onClick={() => {
              if (!live || window.confirm('恢复将替换所有协作者正在编辑的正文，未同步的修改可能丢失。确认恢复为新版？'))
                void onRestore(preview.version, preview.key)
            }}>
              将 v{preview.version} 恢复为新版
            </button>
          </footer>
        </>
      )}
    </div>
  )
}
