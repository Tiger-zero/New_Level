import { useEffect, useState } from 'react'
import type { JSONContent } from '@tiptap/core'
import { api, type Snapshot } from './data'
import Dialog from './Dialog'
import { QuestionFields, type FormDefinition } from './QuestionFields'
import VersionPreview from './VersionPreview'
import { message, type Access } from './Participation'

// Summarize only the labels already in this document. Never resolve a link to
// another page or ask the server for its title when showing the guest view.
function disclosures(page: Snapshot) {
  const files = new Map<string, string>(), references = new Set<string>()
  function visit(node: JSONContent) {
    if (node.type === 'image' || node.type === 'attachment') {
      const attrs = node.attrs ?? {}
      files.set(attrs.assetId || attrs.src || attrs.href, attrs.name || attrs.alt || attrs.title || (node.type === 'image' ? '图片' : '文件'))
    }
    for (const mark of node.marks ?? []) {
      if (mark.type !== 'link') continue
      const href = String(mark.attrs?.href ?? '')
      if (href.startsWith('/api/assets/')) files.set(href.slice(12), node.text || '文件链接')
      if (!href || href.startsWith('#')) continue
      try {
        const url = new URL(href, location.origin)
        if (url.origin === location.origin && url.pathname.startsWith('/p/') && url.pathname !== '/p/' + page.id)
          references.add(node.text || '页面引用')
      } catch { /* Ignore a malformed URL in an older document. */ }
    }
    node.content?.forEach(visit)
  }
  visit(page.doc)
  return {files: [...files.values()], references: [...references]}
}

type Preview = ReturnType<typeof disclosures> & FormDefinition & { page: Snapshot }
export default function SharePreview({pageId, mode, close, configure}: {
  pageId: string; mode: Exclude<Access, 'off'>; close: () => void; configure: () => void
}) {
  const [preview, setPreview] = useState<Preview>()
  const [error, setError] = useState('')
  useEffect(() => {
    let active = true
    const path = 'pages/' + pageId
    // Owner reads only. No grant, live room or visitor cookie is created.
    void Promise.all([
      api<Snapshot>(path),
      mode === 'read' ? {fields: []} : api<FormDefinition>(path + '/feedback?form=1'),
    ]).then(([page, form]) => {
      if (active) setPreview({page, ...form, ...disclosures(page)})
    }, err => { if (active) setError(message(err)) })
    return () => { active = false }
  }, [pageId, mode])
  return <Dialog title="访客预览" close={close}>
    <div className="share-inspect">
      <p>模拟新链接 · 仅预览服务器上的本页内容，不会创建或更换链接。</p>
      <strong>{mode === 'write' ? '允许读写 · 访客可编辑正文、评论和填写已开放的表单' :
        mode === 'form' ? '仅允许填表 · 访客可阅读和提交表单，不能修改正文或评论' : '仅可阅读 · 访客无法编辑、评论或填表'}</strong>
      {error && <p role="alert">{error}</p>}
      {!error && !preview && <p role="status">正在检查分享范围…</p>}
      {preview && <>
        <div className="share-summary">
          <div><strong>可下载的图片与附件（{preview.files.length}）</strong>{preview.files.join('、')}</div>
          <div><strong>可见的跨页引用文字（{preview.references.length}）</strong>{preview.references.join('、')}</div>
          <small>子页和引用来源没有一同开放。其他页面的链接文字会保留，旧链接的讨论及收件箱中的答卷不会显示。</small>
        </div>
        <div className="share-sample">
          <h2>{preview.page.title}</h2>
          <div inert><VersionPreview doc={preview.page.doc}/></div>
        </div>
        {mode !== 'read' && (preview.fields.length ?
          <section><strong>访客可填写的表单</strong><QuestionFields form={preview} disabled/></section>
          : <div className="share-line"><span>还没有开放的表单。</span><button onClick={configure}>先设置问题</button></div>)}
      </>}
      <footer><button onClick={close}>返回分享设置</button></footer>
    </div>
  </Dialog>
}
