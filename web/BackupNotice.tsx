import { useEffect, useState } from 'react'
import { api, HttpError } from './data'
import { Icon } from './icons'
import './backup-notice.css'

type Result = { ok: boolean; at: string; message: string; running?: boolean }
// Older clients recorded every result on display. Only reuse that receipt
// for successes, since it cannot prove that a failure was dismissed.
const successKey = 'jiance.lastBackupNotice'
const dismissedKey = 'jiance.dismissedBackupFailure'

function remember(key: string, at: string) {
  try { localStorage.setItem(key, at) } catch { /* Keep the receipt in this tab only. */ }
}

export default function BackupNotice() {
  const [notice, setNotice] = useState<Result>()
  useEffect(() => {
    let stopped = false, request = 0, seen: Result | undefined
    async function check(fromPanel = false) {
      if (stopped || document.hidden || !navigator.onLine) return
      const seq = ++request
      try {
        const { last } = await api<{last: Result | null}>('backups/status')
        if (stopped || seq !== request || !last || last.running) return
        if (last.at === seen?.at && last.ok === seen.ok) return
        seen = last
        // A different tab may have dismissed this result during the request.
        let acknowledged = false
        try { acknowledged = localStorage.getItem(last.ok ? successKey : dismissedKey) === last.at }
        catch { /* Notifications still work without shared storage. */ }
        if (last.ok && !acknowledged) remember(successKey, last.at)
        setNotice(acknowledged || (fromPanel && last.ok) ? undefined : last)
      } catch (error) {
        if (error instanceof HttpError && error.status === 403) stopped = true
      }
    }
    const refresh = () => void check()
    const finished = () => void check(true)
    const dismissed = (event: StorageEvent) => {
      if (event.key !== dismissedKey) return
      setNotice(current => current && !current.ok && current.at === event.newValue ? undefined : current)
    }
    const timer = setInterval(refresh, 60_000)
    window.addEventListener('backup-finished', finished)
    window.addEventListener('storage', dismissed)
    document.addEventListener('visibilitychange', refresh)
    refresh()
    return () => {
      stopped = true
      clearInterval(timer)
      window.removeEventListener('backup-finished', finished)
      window.removeEventListener('storage', dismissed)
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
      <button className="ws-icon" aria-label="关闭备份通知" onClick={() => {
        if (!notice.ok) remember(dismissedKey, notice.at)
        setNotice(undefined)
      }}><Icon name="close" /></button>
    </aside>
  )
}
