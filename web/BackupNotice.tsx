import { useEffect, useState } from 'react'
import { api, HttpError } from './data'
import { Icon } from './icons'
import './backup-notice.css'

type Result = { ok: boolean; at: string; message: string; running?: boolean }
const receiptKey = 'jiance.lastBackupNotice'

export default function BackupNotice() {
  const [notice, setNotice] = useState<Result>()
  useEffect(() => {
    let stopped = false, request = 0, seen = ''
    try { seen = localStorage.getItem(receiptKey) || '' } catch { /* Session-only notifications. */ }
    async function check(alreadyShown = false) {
      if (stopped || document.hidden || !navigator.onLine) return
      const seq = ++request
      try {
        const { last } = await api<{last: Result | null}>('backups/status')
        if (stopped || seq !== request || !last || last.running || last.at === seen) return
        seen = last.at
        try { localStorage.setItem(receiptKey, seen) } catch { /* The timestamp stays in memory. */ }
        setNotice(alreadyShown ? undefined : last)
      } catch (error) {
        if (error instanceof HttpError && error.status === 403) stopped = true
      }
    }
    const refresh = () => void check()
    const acknowledged = () => void check(true)
    const timer = setInterval(refresh, 60_000)
    window.addEventListener('backup-finished', acknowledged)
    document.addEventListener('visibilitychange', refresh)
    refresh()
    return () => {
      stopped = true
      clearInterval(timer)
      window.removeEventListener('backup-finished', acknowledged)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [])
  useEffect(() => {
    if (!notice?.ok) return
    const timer = setTimeout(() => setNotice(undefined), 8000)
    return () => clearTimeout(timer)
  }, [notice])
  if (!notice) return null
  return (
    <aside className="ws-backup-notice" role={notice.ok ? 'status' : 'alert'}>
      <Icon name={notice.ok ? 'saved' : 'warning'} />
      <div>{notice.message}<small>{new Date(notice.at).toLocaleString('zh-CN')} · 设置 → 备份与恢复</small></div>
      <button className="ws-icon" aria-label="关闭备份通知" onClick={() => setNotice(undefined)}><Icon name="close" /></button>
    </aside>
  )
}
