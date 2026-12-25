import { lazy, useEffect, useState } from 'react'
import { api, copyDoc, type Doc, type Page, type Snapshot } from './data'

// The create-page endpoint assigns fresh block IDs to built-in templates.
function heading(text: string) {
  return { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text }] }
}
const paragraph = () => ({ type: 'paragraph' })
const tasks = () => ({
  type: 'taskList',
  content: [{ type: 'taskItem', attrs: { checked: false }, content: [paragraph()] }],
})
export function dailyDoc(): Doc {
  return { type: 'doc', content: [heading('今日重点'), paragraph(), heading('待办清单'), tasks(), heading('今日回顾'), paragraph()] }
}
const templates = [
  {
    id: 'daily', name: '每日计划', preview: '今日重点、待办清单和今日回顾',
    blocks: () => dailyDoc().content,
  },
  {
    id: 'reading', name: '读书笔记', preview: '书目信息、原文摘录、我的思考和延伸阅读',
    blocks: () => [
      heading('书目信息'), paragraph(), heading('原文摘录'), { type: 'blockquote', content: [paragraph()] },
      heading('我的思考'), paragraph(), heading('延伸阅读'), paragraph(),
    ],
  },
  {
    id: 'manual', name: '操作手册', preview: '实时页面目录、准备工作、操作步骤、结果检查和常见问题',
    blocks: () => [
      { type: 'tableOfContents' }, heading('准备工作'), paragraph(), heading('操作步骤'),
      { type: 'orderedList', content: [{ type: 'listItem', content: [paragraph()] }] },
      heading('结果检查'), tasks(), heading('常见问题'), paragraph(),
    ],
  },
]

export function TemplatePicker({ pages, ancestors }: { pages: Page[], ancestors: (page: Page) => Page[] }) {
  const [choice, setChoice] = useState('')
  return <>
    <label>
      页面模板
      <select name="template" value={choice} onChange={e => setChoice(e.target.value)}>
        <option value="">空白页面</option>
        {templates.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
        {pages.length > 0 && <option value="page">使用已有页面</option>}
      </select>
    </label>
    {choice === 'page' && <label>
      来源页面
      <select required name="sourcePage" defaultValue="">
        <option value="" disabled>选择页面</option>
        {pages.map(page => <option key={page.id} value={page.id}>
          {[...ancestors(page), page].map(p => p.title).join(' / ')}
        </option>)}
      </select>
    </label>}
    {choice && <small className="ws-template-note">
      {choice === 'page'
        ? '复制已保存的正文，沿用原附件。子页面、历史版本和本机草稿不会复制。'
        : templates.find(t => t.id === choice)?.preview}
    </small>}
  </>
}

export async function templateDoc(form: FormData): Promise<Doc | undefined> {
  const choice = form.get('template')
  if (!choice) return
  if (choice === 'page') {
    const id = String(form.get('sourcePage') || '')
    if (!id) throw new Error('请选择来源页面')
    const source = await api<Snapshot>('pages/' + encodeURIComponent(id))
    if (source.deletedAt) throw new Error('来源页面已移入回收站')
    return copyDoc(source.doc, source.id)
  }
  const template = templates.find(t => t.id === choice)
  if (!template) throw new Error('请选择可用的页面模板')
  return { type: 'doc', content: template.blocks() }
}

const Preview = lazy(() => import('./VersionPreview'))
type Daily = { parentId: string | null; templateId: string | null }
export function DailySettings({ pages, ancestors, close }: {
  pages: Page[], ancestors: (page: Page) => Page[], close: () => void,
}) {
  const [value, setValue] = useState<Daily>()
  const [source, setSource] = useState<Snapshot>()
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    let active = true
    api<Daily>('daily-settings').then(settings => {
      if (active) setValue(settings)
    }, () => { if (active) setError('速记设置暂时无法读取，请重新打开。') })
    return () => { active = false }
  }, [])
  const template = value?.templateId
  useEffect(() => {
    if (!template) return
    let active = true
    api<Snapshot>('pages/' + template).then(page => {
      if (active) setSource(page)
    }, () => { if (active) setError('无法读取模板，请重新选择。') })
    return () => { active = false }
  }, [template])
  if (!value) return error ? <p role="alert">{error}</p> : <p role="status">正在读取设置…</p>
  const options = pages.map(page => <option key={page.id} value={page.id}>
    {[...ancestors(page), page].map(p => p.title).join(' / ')}
  </option>)
  const preview = !template ? dailyDoc() : source?.id === template ? source.doc : undefined
  return <form className="daily-settings" onSubmit={async e => {
    e.preventDefault()
    setSaving(true)
    try {
      await api('daily-settings', 'PUT', value)
      close()
    } catch (e) {
      setError(e instanceof Error ? e.message : '无法保存速记设置。')
      setSaving(false)
    }
  }}>
    <label>保存到
      <select value={value.parentId || ''} onChange={e => setValue({...value, parentId: e.target.value || null})}>
        <option value="">工作区根目录</option>{options}
      </select>
    </label>
    <label>速记模板
      <select value={template || ''} onChange={e => {
        setError('')
        setSource(undefined)
        setValue({...value, templateId: e.target.value || null})
      }}>
        <option value="">每日计划（默认）</option>{options}
      </select>
    </label>
    <small className="ws-template-note">每天首次打开时复制模板已保存的正文。修改设置不会覆盖已有速记。目录或模板移入回收站后，改用根目录或每日计划。</small>
    {error && <p role="alert">{error}</p>}
    {preview && <div className="daily-preview" aria-label="速记模板预览">
      <b>模板预览</b>
      <Preview key={template || 'default'} doc={preview} />
    </div>}
    <footer>
      <button type="button" onClick={close}>取消</button>
      <button className="ws-primary" disabled={saving || !preview}>保存设置</button>
    </footer>
  </form>
}
