import { useEffect, useState } from 'react'
import { api, HttpError } from './data'
import './retention.css'

type Policy = { enabled: boolean; fullHours: number; hourlyDays: number }
type Impact = { count: number; bytes: number }
type Preview = Impact & { usage?: Impact }

function checkImpact(result: Impact) {
  if (!Number.isSafeInteger(result?.count) || result.count < 0 || !Number.isFinite(result.bytes) || result.bytes < 0)
    throw new Error('清理结果不完整')
  return result
}

function describe({ count, bytes }: Impact) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let unit = 0
  while (bytes >= 1024 && unit < units.length - 1) {
    bytes /= 1024
    unit++
  }
  const size = bytes.toLocaleString('zh-CN', { maximumFractionDigits: 1 })
  return `${count.toLocaleString('zh-CN')} 个版本，约 ${size}\u00a0${units[unit]}`
}

export default function Retention() {
  const [saved, setSaved] = useState<Policy>()
  const [enabled, setEnabled] = useState(false)
  const [hours, setHours] = useState('')
  const [days, setDays] = useState('')
  const [preview, setPreview] = useState<Preview>()
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState('')
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')

  function resetPreview() {
    setPreview(undefined)
    setConfirming(false)
    setMessage('')
    setError('')
  }
  function edit(policy: Policy) {
    resetPreview()
    setEnabled(policy.enabled)
    setHours(String(policy.fullHours))
    setDays(String(policy.hourlyDays))
  }
  async function request(label: string, action: () => Promise<void>) {
    setBusy(label)
    setError('')
    setMessage('')
    try {
      await action()
    } catch (err) {
      resetPreview()
      if (err instanceof HttpError && err.status === 409) setSaved(undefined)
      setError(err instanceof HttpError ? err.message : '未收到完整结果，请检查连接后重试。')
    } finally {
      setBusy('')
    }
  }
  function load() {
    void request('正在读取保留规则…', async () => {
      const policy = await api<Policy>('retention')
      setSaved(policy)
      edit(policy)
    })
  }
  useEffect(load, [])

  if (!saved) return error ? (
    <div className="retention">
      <p role="alert">{error}</p>
      <footer><button onClick={load}>重新读取规则</button></footer>
    </div>
  ) : <p role="status">{busy}</p>

  const fullHours = Number(hours)
  const hourlyDays = Number(days)
  const changed = enabled !== saved.enabled || fullHours !== saved.fullHours || hourlyDays !== saved.hourlyDays
  const needsPreview = changed && enabled && !preview
  const invalid = !Number.isInteger(fullHours) || fullHours < 1 || fullHours > 720
    ? '完整保留时长须为 1 至 720 的整数。'
    : !Number.isInteger(hourlyDays) || hourlyDays < 1 || hourlyDays > 365
      ? '按小时保留的天数须为 1 至 365 的整数。'
      : hourlyDays * 24 < fullHours ? '按小时保留的期限不能短于完整保留时长。' : ''

  function save() {
    if (invalid || (enabled && !preview)) return
    void request('正在保存…', async () => {
      const policy = { enabled, fullHours, hourlyDays }
      const result = await api<Policy>('retention', 'PUT', policy)
      setSaved(result)
      edit(result)
      setMessage('规则已保存，自动清理已' + (enabled ? '开启。' : '关闭。'))
    })
  }
  function run() {
    if (changed || !confirming || !preview?.count) return
    void request('正在清理…', async () => {
      const result = checkImpact(await api<Impact>('retention/run', 'POST', { confirm: true, fullHours, hourlyDays }))
      resetPreview()
      setMessage(`已清理 ${describe(result)}。`)
    })
  }

  return (
    <div className="retention">
      <label className="retention-toggle">
        自动清理
        <input type="checkbox" checked={enabled} disabled={!!busy || confirming}
          onChange={e => { resetPreview(); setEnabled(e.target.checked) }} />
      </label>
      <p>开启后，每小时清理当前账号的历史版本。关闭后仍可手动清理。</p>
      <div className="retention-periods">
        <label>
          完整保留（小时）
          <input name="fullHours" aria-label="完整保留小时数" type="number" inputMode="numeric"
            min="1" max="720" required value={hours} disabled={!!busy || confirming}
            onChange={e => { resetPreview(); setHours(e.target.value) }} />
        </label>
        <label>
          按小时保留（天）
          <input name="hourlyDays" aria-label="按小时保留天数" type="number" inputMode="numeric"
            min="1" max="365" required value={days} disabled={!!busy || confirming}
            onChange={e => { resetPreview(); setDays(e.target.value) }} />
        </label>
      </div>
      {invalid ? <p role="alert">{invalid}</p> : (
        <p>最近 {fullHours} 小时保留所有版本。
          {hourlyDays * 24 > fullHours && <>此后至第 {hourlyDays} 天，每小时保留最新一份。</>}
          更早的版本按天保留最新一份。时间按 UTC 划分。</p>
      )}
      <p>始终保留当前版本、手动标记的版本和所有附件，跳过回收站。</p>
      {preview?.usage && <p>当前账号的正文快照共 {describe(preview.usage)}，含当前版本，不含回收站、附件和索引。</p>}
      <div className="retention-result" role="status">
        {busy || message || (preview && (preview.count
          ? `预计清理 ${describe(preview)}。`
          : '目前没有可清理的历史版本。'))}
      </div>
      {error && <p role="alert">{error}</p>}
      {needsPreview && !busy && <p>更改尚未保存，请先预览清理范围。</p>}
      {(confirming || (changed && enabled && preview)) && (
        <p>
          {confirming ? '立即按已保存规则清理所有页面的历史版本？' : '保存后可能立即开始自动清理。'}
          <strong className="retention-warning">删除不可撤销，请先备份。</strong>数量以执行时为准。
        </p>
      )}
      <footer>
        {changed && <button disabled={!!busy} onClick={() => edit(saved)}>放弃更改</button>}
        {confirming ? (
          <>
            <button autoFocus disabled={!!busy} onClick={() => setConfirming(false)}>取消</button>
            <button className="ws-primary ws-destructive" disabled={!!busy} onClick={run}>确认清理</button>
          </>
        ) : (
          <>
            {(!preview || !changed) && (
              <button className={needsPreview || (!changed && !preview) ? 'ws-primary' : ''} disabled={!!busy || !!invalid}
                onClick={() => request('正在计算清理范围…', async () => {
                  const result = await api<Preview>('retention/preview', 'POST', { fullHours, hourlyDays })
                  if (result?.usage) checkImpact(result.usage)
                  setPreview(checkImpact(result))
                })}>
                {preview ? '重新预览' : '预览清理'}
              </button>
            )}
            {changed && !needsPreview && (
              <button className="ws-primary" disabled={!!busy || !!invalid} onClick={save}>
                {!enabled ? '保存设置' : saved.enabled ? '确认更新规则' : '确认开启自动清理'}
              </button>
            )}
            {!changed && !!preview?.count && (
              <button className="ws-danger" disabled={!!busy} onClick={() => setConfirming(true)}>立即清理</button>
            )}
          </>
        )}
      </footer>
    </div>
  )
}
