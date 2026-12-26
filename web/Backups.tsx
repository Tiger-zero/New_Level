import { useEffect, useState } from 'react'
import { api, HttpError } from './data'
import { Icon } from './icons'
import './retention.css'
import './backups.css'

type Policy = { enabled: boolean; time: string; timeZone: string; keepDays: number }
type Receipt = { id: string; assets: number; bytes: number }
type Backup = Receipt & { createdAt: string; automatic: boolean }
type Overview = {
  policy: Policy
  items: Backup[]
  last: { ok: boolean; at: string; message: string; id?: string; running?: boolean } | null
}

const zones = new Set(['Asia/Shanghai', 'UTC', ...(Intl.supportedValuesOf?.('timeZone') ?? [])])
const date = (value: string) => new Date(value).toLocaleString('zh-CN', { hour12: false })
// Only CLI-compatible directory names may be interpolated into shell commands.
const validId = (id: unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id)
const validReceipt = (item: Receipt) => validId(item?.id) && Number.isFinite(item.bytes) && item.bytes >= 0 &&
  Number.isSafeInteger(item.assets) && item.assets >= 0

function validate(policy: Policy, savedZone?: string) {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(policy.time)) return '请填写每日备份时间。'
  if (!Number.isInteger(policy.keepDays) || policy.keepDays < 1 || policy.keepDays > 365)
    return '保留天数须为 1 至 365 的整数。'
  // An older browser may not know a valid time zone already accepted by the server.
  const zone = policy.timeZone.trim()
  if (zone && zone === savedZone) return ''
  try {
    new Intl.DateTimeFormat('zh-CN', { timeZone: zone })
  } catch {
    return '请填写有效时区，例如 Asia/Shanghai。'
  }
  return ''
}

async function readBackups() {
  const result = await api<Overview>('backups')
  if (typeof result?.policy?.enabled !== 'boolean' || validate(result.policy, result.policy.timeZone) ||
      !Array.isArray(result.items) || !result.items.every(item => validReceipt(item) &&
        typeof item.automatic === 'boolean' && Number.isFinite(Date.parse(item.createdAt))) ||
      (result.last !== null && (typeof result.last?.ok !== 'boolean' || typeof result.last.message !== 'string' ||
        !Number.isFinite(Date.parse(result.last.at)))))
    throw new Error('Invalid backup list')
  return result
}

function summary({ bytes, assets }: Receipt) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let i = 0
  while (bytes >= 1024 && i < units.length - 1) { bytes /= 1024; i++ }
  return `${bytes.toLocaleString('zh-CN', { maximumFractionDigits: 1 })} ${units[i]} · ${assets} 个附件`
}

function Command({ label, text }: { label: string; text: string }) {
  const [notice, setNotice] = useState('')
  async function copy() {
    try {
      await navigator.clipboard.writeText(text)
      setNotice('已复制')
    } catch {
      setNotice('请选中上方命令手动复制。')
    }
  }
  return (
    <div>
      <pre><code>{text}</code></pre>
      <footer><span role="status">{notice}</span><button onClick={copy}>{label}</button></footer>
    </div>
  )
}

function Guide({ id, close }: { id: string; close: () => void }) {
  const copy = `(
  set -e
  umask 077
  mkdir -p ./backup-export
  test ! -e ./backup-export/${id}
  docker compose cp app:/backups/${id} ./backup-export/
)`
  const project = 'thinkflow-restore-' + id.toLowerCase()
  const restore = `(
  set -e
  test -r ./backup-export/${id}/manifest.json
  docker compose -p ${project} up -d --wait postgres
  docker compose -p ${project} run --rm --no-deps -v "$PWD/backup-export:/backups:ro" app thinkflow restore ${id}
  docker compose -p ${project} up -d --wait
)`
  return (
    <div className="backups backup-guide">
      <button autoFocus onClick={close}>返回备份列表</button>
      <h3>1. 导出整份备份</h3>
      <p>校验通过后，在原 Compose 项目目录运行，沿用原项目名。请将导出的完整目录另存到安全的独立磁盘。</p>
      <Command label="复制导出命令" text={copy} />
      <h3>2. 在新项目恢复</h3>
      <p><strong>禁止覆盖原库。</strong>在独立空目录中放入同版本的默认 Compose 文件和 backup-export。
        确认项目 <code>{project}</code> 从未使用。目录版使用全新的空数据目录，命名卷版使用全新的卷。不要挂载原站目录。</p>
      <p>先在目标项目设置 DB_NAME、DB_USER、DB_PASSWORD 和 POSTGRES_PASSWORD。两组密码须不同，备份不包含这些设置。</p>
      <p>目标主机默认使用 8923 端口。若在同一主机演练，先将新文件的端口映射改为 <code>127.0.0.1:18923:8080</code>。</p>
      <p>仅使用可信备份，确保应用账号（默认 UID 1000）可读取。先启动数据库，导入成功后再启动应用。</p>
      <Command label="复制恢复命令" text={restore} />
      <p>在目标主机通过所选端口用原账号登录，核对正文、历史和附件。验证完成前保留原站和原卷。
        恢复后自动备份已关闭，请按新实例的存储情况重新开启。</p>
    </div>
  )
}

export default function Backups() {
  const [data, setData] = useState<Overview>()
  const [draft, setDraft] = useState<Policy>()
  const [confirming, setConfirming] = useState(false)
  const [guide, setGuide] = useState('')
  const [busy, setBusy] = useState('')
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')

  async function perform(label: string, operation?: () => Promise<string>) {
    if (busy) return
    setBusy(label)
    setError('')
    setNotice('')
    setConfirming(false)
    let completed = ''
    try {
      if (operation) completed = await operation()
      setData(await readBackups())
      setNotice(completed)
    } catch (err) {
      const reason = err instanceof HttpError ? err.message : '未收到完整结果，请刷新列表核对。'
      setError(completed ? completed + ' 刷新列表失败。' + reason : reason)
    } finally {
      setBusy('')
    }
  }
  const refresh = () => void perform('正在读取备份记录…')
  useEffect(refresh, [])
  useEffect(() => {
    if (!data?.last?.running || busy || error) return
    const started = data.last.at
    const controller = new AbortController()
    const { signal } = controller
    let pending = false, timer: number | undefined
    const schedule = () => {
      if (!signal.aborted && !document.hidden && navigator.onLine)
        timer = window.setTimeout(check, 5000)
    }
    async function check() {
      if (pending || signal.aborted) return
      clearTimeout(timer)
      if (document.hidden || !navigator.onLine) return
      pending = true
      try {
        const { last } = await api<Pick<Overview, 'last'>>('backups/status', 'GET', undefined, signal)
        if (signal.aborted) return
        if (!last?.running || last.at !== started) {
          refresh()
          return
        }
      } catch (err) {
        if (signal.aborted) return
        if (err instanceof HttpError && (err.status === 403 || err.status === 401)) {
          setError(err.message)
          return
        }
        // Retry a transient status failure without rescanning the directory.
      }
      pending = false
      schedule()
    }
    schedule()
    document.addEventListener('visibilitychange', check)
    window.addEventListener('online', check)
    return () => {
      controller.abort()
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', check)
      window.removeEventListener('online', check)
    }
  }, [data, busy, error])

  function create() {
    void perform('正在备份数据库和附件，请等待完成…', async () => {
      const result = await api<{ id: string }>('backups', 'POST').catch(async err => {
        await readBackups().then(setData).catch(() => {})
        throw err
      })
      if (!validId(result?.id)) throw new Error('Invalid backup ID')
      return '备份已创建 · ' + result.id
    }).finally(() => window.dispatchEvent(new Event('backup-finished')))
  }
  function verify(id: string) {
    void perform('正在校验数据库和附件，请稍候…', async () => {
      const result = await api<Receipt>(`backups/${id}/verify`, 'POST')
      if (!validReceipt(result) || result.id !== id) throw new Error('Invalid verification result')
      return `校验通过 · ${summary(result)} · ${id}`
    })
  }
  if (guide) return <Guide id={guide} close={() => setGuide('')} />
  if (!data) return error ? (
    <div className="backups"><p role="alert">{error}</p><footer><button onClick={refresh}>刷新列表</button></footer></div>
  ) : <p role="status">{busy}</p>

  const { policy, last, items } = data
  const plan = draft ?? policy
  const disabled = !!busy || !!last?.running
  const changed = plan.enabled !== policy.enabled || plan.time !== policy.time ||
    plan.timeZone !== policy.timeZone || plan.keepDays !== policy.keepDays
  const invalid = validate(plan, policy.timeZone)
  function edit(patch?: Partial<Policy>) {
    setDraft(patch && { ...plan, ...patch })
    setError('')
    setNotice('')
    setConfirming(false)
  }
  function save() {
    if (!confirming && plan.enabled && (!policy.enabled || plan.keepDays < policy.keepDays)
      && items.some(item => item.automatic)) {
      setConfirming(true)
      return
    }
    void perform('正在保存备份计划…', async () => {
      const result = await api<Policy>('backups', 'PUT', { ...plan, timeZone: plan.timeZone.trim() })
      if (result.enabled !== plan.enabled || result.keepDays !== plan.keepDays ||
        result.time !== plan.time || result.timeZone !== plan.timeZone.trim())
        throw new Error('Invalid backup policy')
      setData(old => old && { ...old, policy: result })
      setDraft(undefined)
      return result.enabled ? '备份计划已保存。' : '已保存计划，自动备份已关闭。'
    })
  }

  return (
    <div className="backups">
      <div className="backup-row">
        <h3>整站备份</h3>
        <button disabled={disabled} className="ws-primary" onClick={create}>立即备份</button>
      </div>
      <p>备份包含数据库和全部附件。请先同步本机草稿，备份期间保存可能延迟。</p>
      {last?.running ? (
        <p role="status"><strong>备份进行中</strong> · 开始于 {date(last.at)}</p>
      ) : last ? (
        <p className={last.ok ? '' : 'ws-danger'}>
          <strong>上次备份{last.ok ? '成功' : '失败'}</strong> · {date(last.at)}
          {last.message !== '备份成功' && <> · {last.message}</>}
        </p>
      ) : <p>暂无备份执行记录。</p>}
      <div className="backup-feedback" role={error ? 'alert' : 'status'}>{busy || error || notice}</div>
      <div className="backup-section retention">
        <label className="retention-toggle">
          自动备份
          <input type="checkbox" checked={plan.enabled} disabled={disabled}
            onChange={e => edit({ enabled: e.target.checked })} />
        </label>
        <div className="backup-periods">
          <label>每日时间
            <input type="time" name="time" value={plan.time} disabled={disabled}
              onChange={e => edit({ time: e.target.value })} />
          </label>
          <label>时区
            <input list="backup-zones" name="timeZone" value={plan.timeZone} disabled={disabled}
              onChange={e => edit({ timeZone: e.target.value })} />
            <datalist id="backup-zones">{Array.from(zones, zone => <option key={zone} value={zone} />)}</datalist>
          </label>
          <label>保留天数
            <input type="number" name="keepDays" inputMode="numeric" min="1" max="365"
              value={plan.keepDays || ''} disabled={disabled}
              onChange={e => edit({ keepDays: Number(e.target.value) })} />
          </label>
        </div>
        <p>自动备份成功后，仅清理本实例已过期的自动备份。手动备份永久保留。</p>
        {invalid && <p role="alert">{invalid}</p>}
        {confirming && <p className="ws-danger">超过 {plan.keepDays} 天的自动备份可能被永久删除，请先导出需要保留的备份。</p>}
        <footer>
          {changed && <button disabled={disabled} onClick={() => edit()}>放弃更改</button>}
          <button disabled={disabled || !changed || !!invalid} onClick={save}>
            {confirming ? '确认保存' : '保存计划'}
          </button>
        </footer>
      </div>
      <div className="backup-section">
        <div className="backup-row">
          <h3>备份记录 <small>本地时间</small></h3>
          <button disabled={!!busy} onClick={refresh}>刷新列表</button>
        </div>
        {!items.length ? <p>暂无备份，点击「立即备份」创建第一份。</p> : (
          <ul className="backup-list">
            {items.map(item => (
              <li key={item.id} data-backup-id={item.id}>
                <div>
                  <strong>{date(item.createdAt)}</strong> · {item.automatic ? '自动' : '手动'}
                  <small>{summary(item)}</small>
                  <code>{item.id}</code>
                </div>
                <div className="backup-actions">
                  <button disabled={disabled} aria-label={'校验备份 ' + item.id} onClick={() => verify(item.id)}>校验</button>
                  <button disabled={disabled} aria-label={'恢复指引 ' + item.id} onClick={() => setGuide(item.id)}>
                    恢复指引<Icon name="chev" size={14} />
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}
