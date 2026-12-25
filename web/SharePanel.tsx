import { useEffect, useRef, useState } from 'react'
import SharePreview from './SharePreview'
import { api } from './data'
import { Icon } from './icons'
import { Discussion, FormSetup, Responses, message, type Access } from './Participation'

type Grant = { mode: Access; token?: string; live?: boolean }
const tabs = ['分享链接', '讨论', '表单', '收件箱']
const levels = {off: '未分享', read: '仅可阅读', write: '允许读写', form: '仅允许填表'}

export default function SharePanel({pageId, title, quote, blockId, discussion, onLocate, unsaved, liveDirty, onModeChange}: {
  pageId: string; title: string; quote?: string; blockId?: string; discussion?: boolean; unsaved: boolean
  onLocate: (id: string) => void
  liveDirty: boolean; onModeChange: (enabled:boolean) => void
}) {
  const path = 'pages/' + pageId + '/share'
  const [grant,setGrant] = useState<Grant>()
  const [choice,setChoice] = useState<'read'|'write'|'form'>('read')
  const [confirm,setConfirm] = useState<'replace'|'stop'>()
  const [preview,setPreview] = useState(false)
  const [pending,setPending] = useState(false)
  const [tab,setTab] = useState(tabs[discussion ? 1 : 0])
  const [error,setError] = useState('')
  const [status,setStatus] = useState('')
  const link = useRef<HTMLInputElement>(null)
  const url = grant?.token ? location.origin + '/share#' + grant.token : ''
  const live = grant && grant.mode !== 'off'
  useEffect(() => {
    let active = true
    api<Grant>(path).then(g => {
      if (!active) return
      setGrant(g)
      onModeChange(!!g.live)
      if (g.mode !== 'off') setChoice(g.mode)
    },e => { if (active) setError(message(e)) })
    return () => { active = false }
  },[path])

  async function update(stop = false) {
    setPending(true)
    setError('')
    setStatus('')
    try {
      const result = await api<Grant>(path,stop ? 'DELETE' : 'PUT',stop ? undefined :
        choice === 'form' ? {mode:'write',formOnly:true} : {mode:choice})
      setGrant(result)
      onModeChange(!!result.live)
      setConfirm(undefined)
      if (stop) { setChoice('read'); setStatus('已关闭分享，旧链接已失效。') }
    } catch (e) {
      setError(message(e) + ' 请重新打开面板核对当前权限。')
      setGrant(undefined)
    } finally { setPending(false) }
  }

  async function copy() {
    const field = link.current
    if (!field) return
    field.select()
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(url)
      else if (!document.execCommand('copy')) throw new Error()
      setStatus('链接已复制。')
    } catch { setStatus('已选中链接，请手动复制。') }
  }
  return <div className="share-panel">
    <div className="share-line share-heading"><Icon name="file"/><strong>{title}</strong>
      {grant && <span>{levels[grant.mode]}</span>}
    </div>
    <div className="share-tabs" role="group" aria-label="协作功能">
      {tabs.map(name => <button key={name} disabled={!grant || pending} aria-pressed={tab===name}
        onClick={() => {setTab(name);setConfirm(undefined)}}>{name}</button>)}
    </div>
    {error && <p role="alert">{error}</p>}
    {!grant && !error && <p role="status">正在检查分享权限…</p>}
    {grant && tab === tabs[0] && <div className="share-pane">
      <p>仅分享本页最新正文和其中的附件。子页面、引用来源、历史版本和工作区保持私密。</p>
      <fieldset disabled={pending || !!confirm}>
        <legend>获得链接的人无需登录</legend>
        {(['read','write'] as const).map(mode => <label key={mode} className="share-choice">
          <input type="radio" name="grant" aria-label={levels[mode]} checked={choice===mode || (mode==='write' && choice==='form')}
            onChange={() => {setChoice(mode);setStatus('')}}/>
          <span><strong>{levels[mode]}</strong>
            <small>{mode==='read' ? '查看正文和下载本页附件' : '默认可修改正文、勾选待办、评论和提交表单'}</small></span>
        </label>)}
        {choice!=='read' && <label className="share-form-only">
          <input type="checkbox" checked={choice==='form'} onChange={e => {
            setChoice(e.target.checked ? 'form' : 'write')
            setStatus('')
          }}/>
          仅允许提交表单
        </label>}
      </fieldset>
      <button disabled={pending || unsaved || !!confirm} onClick={() => setPreview(true)}>访客预览</button>
      {preview && <SharePreview mode={choice} pageId={pageId} close={() => setPreview(false)}
        configure={() => {setPreview(false);setTab('表单')}}/>}
      {choice==='form' && <p className="share-hint">访客可以阅读和填写表单，无法编辑正文、参与讨论或查看答卷。请在「表单」中设置问题。</p>}
      {choice==='write' && <p className="share-warning">链接可被转发，任何持有者都能修改本页。请只发给可信的人。</p>}
      {grant.live && choice === 'write' && <p className="share-hint">实时协作已开启。正文修改自动同步，编辑时可看到彼此的光标。</p>}
      {unsaved && <p className="share-warning">当前有未同步的修改，请先保存后再生成链接。</p>}
      {live && choice !== grant.mode && <p className="share-warning">尚未更换。原链接仍为「{levels[grant.mode]}」，确认更换后才失效。</p>}
      {url && choice === grant.mode && <div className="share-url">
        <input aria-label="分享链接" readOnly ref={link} value={url} onClick={e => e.currentTarget.select()}/>
        <button onClick={copy}>复制链接</button>
      </div>}
      {live && choice === grant.mode && <p className="share-hint">{url ? '链接仅在本次面板显示，请及时复制。' : '出于安全考虑，无法找回原链接。'}更换链接后旧链接立即失效。</p>}
      {status && <p role="status">{status}</p>}
      {confirm ? <>
        {confirm==='stop' && liveDirty && <p className="share-warning">还有未同步的输入，立即关闭可能使这些修改无法保存。</p>}
        <strong>{confirm==='stop' ? '确定停止所有访客访问本页？' : '更换为「'+levels[choice]+'」链接并使旧链接失效？'}</strong>
        <footer>
          <button disabled={pending} onClick={() => setConfirm(undefined)}>取消</button>
          <button className="ws-primary" disabled={pending || (unsaved && confirm==='replace')} onClick={() => update(confirm==='stop')}>
            {confirm==='stop' ? '确认关闭' : '确认更换'}
          </button>
        </footer>
      </> : <footer>
        {live && <button disabled={pending} onClick={() => setConfirm('stop')}>关闭分享</button>}
        <button className="ws-primary" disabled={pending || unsaved} onClick={() => live ? setConfirm('replace') : update()}>
          {live ? '更换链接' : '创建链接'}
        </button>
      </footer>}
    </div>}
    {grant && tab === tabs[1] && <Discussion role={{pageId}} quote={quote} blockId={blockId} filterBlock={discussion && !quote ? blockId : undefined} onLocate={onLocate} canPost={grant.mode==='write'}/>}
    {grant && tab === tabs[2] && <FormSetup pageId={pageId} enabled={grant.mode==='write' || grant.mode==='form'}/>}
    {grant && tab === tabs[3] && <Responses pageId={pageId}/>}
  </div>
}
