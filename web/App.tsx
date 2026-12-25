import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react'
import { api, HttpError, read, store, type User } from './data'
import { Brand, Tool } from './Controls'
import { feature } from './feature'
import writing from './writing.svg?inline'

const loading = (
  <main className="ws-loading">
    <Brand />
    <p role="status">正在打开工作区…</p>
  </main>
)
const Workspace = feature('工作区', () => import('./Workspace'), loading)

function Welcome({ children }: { children: ReactNode }) {
  return (
    <main className="ws-login">
      <Brand />
      <div className="ws-login-content">
        <img className="ws-writing" src={writing} alt="" />
        {children}
      </div>
    </main>
  )
}
function Login({ initialSetup, connected }: { initialSetup: boolean; connected: () => Promise<void> }) {
  const [error, setError] = useState(''),
    [setup, setSetup] = useState(initialSetup),
    [showPassword, setShowPassword] = useState(false),
    [busy, setBusy] = useState(false)
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const data = new FormData(e.currentTarget)
    const username = String(data.get('username')).trim()
    const password = String(data.get('password'))
    if (!username) return setError('请输入账号')
    if (setup && password !== data.get('confirmation')) return setError('两次输入的密码不一致')
    setBusy(true)
    setError('')
    let created = false
    try {
      if (setup) {
        await api('setup', 'POST', { username, password, token: String(data.get('token')).trim() })
        created = true
      }
      await api('login', 'POST', { username, password })
      await connected()
    } catch (e) {
      if (created || (setup && e instanceof HttpError && e.status === 409)) {
        setSetup(false)
        setShowPassword(false)
        setError('工作区已初始化，请使用管理员账号登录。')
      } else if (e instanceof HttpError) {
        setError(e.status === 401 ? '账号或密码有误，请重新输入' :
          e.status === 429 ? '请求过于频繁，请稍后重试。' : e.message)
      } else setError('连接中断，请刷新页面确认工作区状态。')
    } finally {
      setBusy(false)
    }
  }
  return (
    <Welcome>
      <h1>{setup ? '创建首个管理员' : '登录文档工作区'}</h1>
      {setup && (
        <p className="ws-setup-hint" id="setup-tip">
          从 Docker 的 <strong>app</strong> 容器日志中复制「Thinkflow 首次初始化码」。如已配置自定义初始化码，请使用该值。
        </p>
      )}
      <form key={setup ? 'setup' : 'login'} onSubmit={submit}>
        {setup && (
          <label>
            初始化码
            <input type="password" name="token" autoComplete="off" placeholder="粘贴一次性初始化码"
              required autoFocus aria-describedby="setup-tip" />
          </label>
        )}
        <label>
          账号
          <input name="username" autoComplete="username" placeholder="请输入账号" required autoFocus={!setup} maxLength={100} />
        </label>
        <div className="ws-password">
          <label htmlFor="password">密码</label>
          <input id="password" name="password" autoComplete={setup ? 'new-password' : 'current-password'}
            type={showPassword ? 'text' : 'password'} placeholder={setup ? '至少 12 个字符' : '请输入密码'}
            required minLength={setup ? 12 : undefined} maxLength={1024} />
          <Tool name={showPassword ? 'hidden' : 'eye'} label={showPassword ? '隐藏密码' : '显示密码'}
            click={() => setShowPassword((visible) => !visible)} />
        </div>
        {setup && (
          <label>
            确认密码
            <input type="password" name="confirmation" autoComplete="new-password" required
              placeholder="再次输入密码" maxLength={1024} />
          </label>
        )}
        {error && <p role="alert">{error}</p>}
        <button className="ws-primary" disabled={busy}>
          {setup ? (busy ? '正在创建…' : '创建管理员') : (busy ? '正在登录…' : '登录')}
        </button>
      </form>
    </Welcome>
  )
}
export default function App({ prepareOffline }: { prepareOffline: () => void }) {
  const [user, setUser] = useState<User | null | undefined>(),
    [setup, setSetup] = useState(false),
    [failure, setFailure] = useState('')
  const bootstrap = useCallback(async () => {
    setFailure('')
    try {
      const u = await api<User>('me')
      setSetup(false)
      setUser(u)
      prepareOffline()
      await store([['identity', u]]).catch(() => {})
    } catch (e) {
      if (e instanceof HttpError && e.status === 401) {
        await store([['identity', undefined]]).catch(() => {})
        try {
          const { required } = await api<{ required: boolean }>('setup')
          setSetup(required)
          setUser(null)
        } catch {
          setFailure('暂时无法确认工作区状态，请检查服务后重试。')
        }
        return
      }
      const cached = e instanceof TypeError && (await read<User>('identity').catch(() => undefined))
      if (cached) setUser(cached)
      else setFailure('无法连接工作区，请检查网络后重试。')
    }
  }, [prepareOffline])
  useEffect(() => {
    void bootstrap()
  }, [bootstrap])
  if (failure)
    return (
      <Welcome>
        <h1>暂时无法打开工作区</h1>
        <p role="alert">{failure}</p>
        <button className="ws-primary" onClick={bootstrap}>重试</button>
      </Welcome>
    )
  if (user === undefined) return loading
  if (!user) return <Login initialSetup={setup} connected={bootstrap} />
  return <Workspace key={user.id} user={user} signout={() => setUser(null)} />
}
