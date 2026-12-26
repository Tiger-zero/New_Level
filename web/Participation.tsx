import { useEffect, useState, type FormEvent } from 'react'
import { api, HttpError, uuid } from './data'
import { labels, reorderQuestions, QuestionFields, QuestionSetup, QuestionStats,
  type Question, type FieldStats, type FormDefinition } from './QuestionFields'
import './sharing.css'

export type Access = 'off' | 'read' | 'write' | 'form'
type Comment = { id: string; body: string; quote: string; blockId?: string; located: boolean; createdAt: string; resolved: boolean; current: boolean; guest: boolean }
type Feedback = FormDefinition & { generation?: string; revision: string; comments: Comment[]; more: boolean }
type ResponseRow = { id: string; createdAt: string; fields: string[]; answers: string[] }
type Group = FormDefinition & { latest: string; count: number; stats?: FieldStats[] }
type Inbox = { responses: ResponseRow[]; more: boolean; groups?: Group[] }

export function message(e: unknown) {
  return e instanceof HttpError ? e.message : '无法连接服务器，请检查网络后重试。'
}

// Carry the capability only in same-origin request headers. Visiting one's
// own link must confer exactly the same rights as a signed-out browser.
export async function visitorFetch(token: string, suffix: string, method = 'GET', data?: unknown, signal?: AbortSignal) {
  const headers = new Headers({ Authorization: 'Bearer ' + token })
  if (data !== undefined) headers.set('Content-Type', 'application/json')
  const result = await fetch('/api/share' + suffix, {
    method, headers, signal, credentials: 'omit', cache: 'no-store', redirect: 'error',
    referrerPolicy: 'no-referrer', body: data === undefined ? undefined : JSON.stringify(data),
  })
  if (!result.ok) throw new HttpError(result.status, await result.json().catch(() => ({})))
  return result
}

export async function visitor<T>(token: string, suffix = '', method = 'GET', data?: unknown): Promise<T> {
  return (await visitorFetch(token, suffix, method, data)).json()
}

export type Role = { token: string } | { pageId: string }
function call<T>(role: Role, path: string, method = 'GET', data?: unknown) {
  return 'token' in role ? visitor<T>(role.token, '/' + path, method, data)
    : api<T>('pages/' + role.pageId + '/' + path, method, data)
}

function date(value: string) {
  return new Date(value).toLocaleString('zh-CN', {year:'numeric',month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})
}

export function Discussion({role, quote = '', blockId, canPost, onLocate, onPost, filterBlock}: {
  filterBlock?: string
  role: Role; quote?: string; blockId?: string; canPost: boolean
  onLocate: (id: string) => void; onPost?: () => void
}) {
  const [state, setState] = useState<Feedback>()
  const [pending, setPending] = useState(false)
  const [text, setText] = useState('')
  const [selection, setSelection] = useState(() => {
    if (!filterBlock) return quote
    const scope = 'token' in role ? '.guest-sheet' : '.ws-document'
    const block = document.querySelector(scope + ' .editor-prose [data-id="' + CSS.escape(filterBlock) + '"]')
    return Array.from(block?.textContent?.trim() || '').slice(0,160).join('')
  })
  const [key, setKey] = useState(uuid)
  const [error, setError] = useState('')
  const [openOnly, setOpenOnly] = useState(!!filterBlock)
  const [scoped,setScoped] = useState(filterBlock)
  const guest = 'token' in role
  async function load(earlier = false, all = false) {
    const query = new URLSearchParams()
    const before = earlier && state?.comments.at(-1)?.id
    if (before) query.set('before',before)
    if (scoped && !all) query.set('block',scoped)
    const result = await call<Feedback>(role, 'feedback' + (query.size ? '?' + query : ''))
    if (state && state.generation !== result.generation) {
      setError('分享链接已更换，请重新打开面板核对讨论对象。')
      return
    }
    if (all) { setScoped(undefined); setOpenOnly(false) }
    setState(before && state ? {...result, comments: [...state.comments, ...result.comments]} : result)
  }
  async function perform(action: () => Promise<void>) {
    setError('')
    setPending(true)
    try { await action() } catch (e) { setError(message(e)) } finally { setPending(false) }
  }
  useEffect(() => { void perform(load) }, [])
  function post(e: FormEvent) {
    e.preventDefault()
    void perform(async () => {
      await call(role, 'comments', 'POST', {body: text, quote: selection, blockId: selection ? blockId : undefined, key, generation: state?.generation})
      setText('')
      setKey(uuid())
      if (!scoped) setSelection('')
      onPost?.()
      await load(false,!!scoped && !selection)
    })
  }
  function resolve(row: Comment) {
    void perform(async () => {
      await call(role, 'comments/' + row.id, 'PATCH', {resolved: !row.resolved})
      setState(old => old && {...old, comments: old.comments.map(c => c === row ? {...c, resolved: !c.resolved} : c)})
    })
  }
  const comments = state?.comments.filter(c => !openOnly || !c.resolved)
  return <div className="share-pane">
    {scoped && <div className="share-line"><strong>本段讨论</strong>
      <button disabled={pending} onClick={() => void perform(() => load(false,true))}>查看全部讨论</button></div>}
    {canPost ? <form onSubmit={post}>
      <label>评论内容
        <textarea rows={3} placeholder="写下问题或建议，持本次读写链接的人可见" maxLength={1000} required
          disabled={pending} value={text} onChange={e => {setText(e.target.value);setKey(uuid())}}/>
      </label>
      {selection && <blockquote>{selection} <button type="button" disabled={pending} onClick={() => {setSelection(''); setKey(uuid())}}>移除引用</button></blockquote>}
      <footer><button className="ws-primary" disabled={!state || pending || !text.trim()}>发表评论</button></footer>
    </form> : <p>开启「允许读写」并允许编辑正文后可与访客讨论。历史评论仅你可见。</p>}
    <div className="share-line">
      <label><input type="checkbox" checked={openOnly} onChange={e => setOpenOnly(e.target.checked)}/>仅看未解决</label>
      <button disabled={pending} onClick={() => void perform(load)}>刷新讨论</button>
    </div>
    {error && <p role="alert">{error}</p>}
    {comments?.length === 0 && <p className="share-hint">{openOnly ? '本组没有未解决的评论。' : '暂无评论。'}</p>}
    {comments?.map(c => <article key={c.id}>
      <div className="share-line">
        <strong>{c.guest ? '匿名访客' : '页面所有者'}</strong>
        <span>{!c.current && '历史链接 · '}{date(c.createdAt)}</span>
      </div>
      {c.quote && <blockquote>{c.blockId && c.located
        ? <button className="share-quote" title="定位原段" onClick={() => onLocate(c.blockId!)}>
            {c.quote}<small>定位原段 ↗</small>
          </button>
        : <>{c.quote}{c.blockId && <small>原段已移除</small>}</>}</blockquote>}
      <p>{c.body}</p>
      {!guest ? <footer><button disabled={pending} onClick={() => resolve(c)}>{c.resolved ? '重新打开' : '标为已解决'}</button></footer>
        : c.resolved && <small>已解决</small>}
    </article>)}
    {state?.more && <button disabled={pending} onClick={() => void perform(() => load(true))}>更早的评论</button>}
  </div>
}

export function FormSetup({pageId, enabled}: {pageId: string; enabled: boolean}) {
  const [fields, setFields] = useState('')
  const [questions,setQuestions] = useState<Question[]>([])
  const [revision, setRevision] = useState<string>()
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')
  const [pending, setPending] = useState(false)
  async function load() {
    const current = await call<Feedback>({pageId}, 'feedback?form=1')
    setQuestions(current.questions ?? [])
    setFields(current.fields.join('\n'))
    setRevision(current.revision)
  }
  useEffect(() => { void load().catch(e => setError(message(e))) }, [pageId])
  async function save(stop: boolean) {
    setError('')
    setStatus('')
    setPending(true)
    try {
      const names = labels(fields)
      await call({pageId}, 'form', 'PUT', {revision, fields: stop ? [] : names,
        questions: stop ? [] : names.map((_,i)=> {
          const q = questions[i] ?? {type:'text'}
          return {...q,options:q.options?.filter(option=>option.trim())}
        })})
      await load()
      setStatus(stop ? '已停止收集，历史答卷保留在收件箱。' : '表单已保存。')
    } catch (e) { setError(message(e)) } finally { setPending(false) }
  }
  return <div className="share-pane">
    <p>每行一个问题，最多 12 个，每题最多 80 字。默认为必填文字题。答卷只进入你的收件箱，不写入正文。</p>
    {!enabled && <p className="share-hint">可先设置问题。开启「允许读写」后可限制访客仅提交表单，禁止修改正文。</p>}
    <label>表单问题
      <textarea rows={5} value={fields} disabled={pending || revision === undefined}
        onChange={e => {
          setQuestions(reorderQuestions(labels(fields),labels(e.target.value),questions))
          setFields(e.target.value)
          setStatus('')
        }} placeholder={'姓名\n可参加的时间\n希望讨论的话题'}/>
    </label>
    <QuestionSetup fields={labels(fields)} questions={questions} disabled={pending || revision===undefined}
      onChange={values=>{setQuestions(values); setStatus('')}}/>
    {status && <p role="status">{status}</p>}{error && <p role="alert">{error}</p>}
    <footer>
      {revision && <button disabled={pending} onClick={() => save(true)}>停止收集</button>}
      <button className="ws-primary" disabled={pending || !fields.trim()} onClick={() => save(false)}>保存表单</button>
    </footer>
  </div>
}

export function Responses({pageId}: {pageId: string}) {
  const [inbox, setInbox] = useState<Inbox>()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  async function load(earlier = false) {
    setPending(true)
    setError('')
    try {
      const before = earlier && inbox?.responses.at(-1)?.id
      const data = await call<Inbox>({pageId}, 'responses' + (before ? '?before=' + before : ''))
      setInbox(before && inbox ? {...data, groups: inbox.groups, responses: [...inbox.responses,...data.responses]} : data)
    } catch (e) { setError(message(e)) } finally { setPending(false) }
  }
  useEffect(() => { void load() }, [pageId])
  return <div className="share-pane">
    <div className="share-line">
      <strong>共 {inbox?.groups?.reduce((n, group) => n + group.count, 0) ?? 0} 份答卷 · 仅你可见</strong>
      <button disabled={pending} onClick={() => load()}>刷新收件箱</button>
    </div>
    {inbox?.groups?.length ? <div className="share-summary">
      <p className="share-hint">按提交时的问题、题型和选项分组，导出该组全部答卷。</p>
      {inbox.groups.map(group => <div key={group.latest}>
        <div className="share-line">
        <div><strong>{group.count} 份</strong> · {group.fields.join(' / ')}</div>
        <a download href={'/api/pages/' + pageId + '/responses/' + group.latest + '/csv'}>导出 CSV</a>
        </div>
        <QuestionStats group={group}/>
      </div>)}
    </div> : null}
    {error && <p role="alert">{error}</p>}
    {!inbox?.responses.length && <p className="share-hint">{pending ? '正在读取…' : '暂无答卷。'}</p>}
    {inbox?.responses.map(row => <article key={row.id}>
      <strong>匿名填写 · {date(row.createdAt)}</strong>
      <dl>{row.fields.map((field,i) => <div key={field}><dt>{field}</dt><dd>{row.answers[i]}</dd></div>)}</dl>
    </article>)}
    {inbox?.more && <button disabled={pending} onClick={() => load(true)}>更早的答卷</button>}
  </div>
}

export function GuestForm({token}: {token: string}) {
  const [form, setForm] = useState<Feedback>()
  const [pending, setPending] = useState(false)
  const [sent, setSent] = useState(false)
  const [error, setError] = useState('')
  const [key, setKey] = useState(uuid)
  useEffect(() => { void visitor<Feedback>(token,'/feedback?form=1').then(setForm,e => setError(message(e))) }, [token])
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    setPending(true)
    setError('')
    const answers = new FormData(e.currentTarget).getAll('answer')
    try {
      await visitor(token,'/responses','POST',{key, revision: form?.revision, answers})
      setSent(true)
    } catch (e) { setError(message(e)) } finally { setPending(false) }
  }
  if (sent) return <p role="status">已提交，只有页面所有者能查看你的答卷。</p>
  return <div className="share-pane">
    {form && (form.fields.length ? <form onSubmit={submit} onChange={() => setKey(uuid())}>
      <p>除选填项外均需填写。答卷仅页面所有者可见，提交后不会修改正文。</p>
      <QuestionFields form={form} disabled={pending}/>
      <footer><button disabled={pending} className="ws-primary">提交表单</button></footer>
    </form> : <p>页面所有者尚未开放表单。</p>)}
    {error && <p role="alert">{error}</p>}
  </div>
}
