import { DOMSerializer, type Node } from '@tiptap/pm/model'
import type { NodeView } from '@tiptap/pm/view'
import renderer from 'mermaid/dist/mermaid.min.js?url'
import { uuid } from '../uuid.js'

// This document runs without allow-same-origin. No note data is interpolated in
// HTML or JS, and the rendered SVG never crosses into the editor document.
function diagramFrame(source: string, output: HTMLElement) {
  if (!source.trim()) {
    output.textContent = '请在源码中输入 Mermaid，例如 flowchart LR 然后换行输入 A --> B。'
    return
  }
  if (source.length > 12000 || source.split('\n').length > 250) {
    output.textContent = '图表过大，请将源码拆分成每张不超过 12,000 字符、250 行的图表。'
    return
  }
  if (!/^\s*(?:flowchart|graph|sequenceDiagram)\b/.test(source) ||
      /%%\s*\{|<\/?[a-z!]|(?:^|[;\n])\s*(?:click|link |links |style |classDef |linkStyle )|(?:https?|data|javascript):|url\s*\(/i.test(source)) {
    output.textContent = '支持 flowchart、graph 和 sequenceDiagram。请移除外链、HTML、样式和配置指令。'
    return
  }
  const frame = document.createElement('iframe')
  frame.title = 'Mermaid 图表'
  frame.sandbox.add('allow-scripts')
  frame.referrerPolicy = 'no-referrer'
  const nonce = uuid()
  // An opaque sandbox cannot use the workspace service worker. Fetch the
  // fixed, fingerprinted script in the controlled page and hand its bytes to
  // the sandbox. Only the sandbox creates an executable URL or runs the code.
  frame.onload = async () => {
    try {
      const response = await fetch(renderer)
      if (!response.ok) throw new Error()
      const script = await response.blob()
      frame.contentWindow?.postMessage({source, script, dark: document.documentElement.dataset.theme === 'dark'}, '*')
    } catch {
      if (frame.parentElement === output) output.textContent = '图表加载失败，请检查网络后重试。'
    }
  }
  frame.srcdoc = `<!doctype html><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
    <style>body{margin:0;display:grid;place-items:center;min-height:100vh;font:14px system-ui;color:#777}
      svg{max-height:96vh;max-width:100%;pointer-events:none}a{pointer-events:none}</style>
    <body>正在加载图表…
    <script nonce="${nonce}">
      addEventListener('message', async function render(e) {
        if (e.source !== parent) return
        removeEventListener('message', render)
        const fail = () => document.body.textContent = '图表无法显示，请检查 Mermaid 语法或网络后重试。'
        try {
          const script = document.createElement('script')
          script.nonce = '${nonce}'
          script.src = URL.createObjectURL(e.data.script)
          try {
            await new Promise((resolve, reject) => {
              script.onload = resolve
              script.onerror = reject
              document.head.append(script)
            })
          } finally {
            URL.revokeObjectURL(script.src)
          }
          mermaid.initialize({startOnLoad:false, securityLevel:'strict', theme:e.data.dark?'dark':'default',
            htmlLabels:false, flowchart:{htmlLabels:false}, maxTextSize:12000, maxEdges:150, suppressErrorRendering:true})
          const {svg} = await mermaid.render('preview', e.data.source)
          const graphic = new DOMParser().parseFromString(svg,'image/svg+xml').documentElement
          if (graphic.localName !== 'svg') return fail()
          graphic.querySelectorAll('a,script,foreignObject,image,animate,animateMotion,animateTransform,set').forEach(el=>el.remove())
          document.body.replaceChildren(graphic)
        } catch { fail() }
      })
    </script>`
  output.replaceChildren(frame)
}

export function codeView(node: Node): NodeView {
  if (node.attrs.language !== 'mermaid') {
    const spec = node.type.spec.toDOM!(node)
    const {dom, contentDOM} = DOMSerializer.renderSpec(document, spec)
    return {dom: dom as HTMLElement, contentDOM}
  }
  const dom = document.createElement('div')
  dom.className = 'tf-diagram'
  if (node.attrs.id) dom.dataset.id = node.attrs.id
  const toolbar = document.createElement('div')
  toolbar.contentEditable = 'false'
  const button = document.createElement('button')
  button.type = 'button'
  button.textContent = '预览图表'
  button.setAttribute('aria-pressed','false')
  toolbar.append('Mermaid',button)
  const pre = document.createElement('pre')
  const code = document.createElement('code')
  code.className = 'language-mermaid'
  pre.append(code)
  const output = document.createElement('div')
  output.contentEditable = 'false'
  output.hidden = true
  output.setAttribute('role','status')
  dom.append(toolbar, pre, output)
  let timer: number | undefined
  const render = (delay: number) => {
    clearTimeout(timer)
    if (!output.hidden) timer = window.setTimeout(() => diagramFrame(node.textContent, output), delay)
  }
  button.onclick = () => {
    output.hidden = !output.hidden
    button.setAttribute('aria-pressed', String(!output.hidden))
    button.textContent = output.hidden ? '预览图表' : '收起图表'
    output.replaceChildren()
    render(0)
  }
  const observer = new MutationObserver(() => render(0))
  observer.observe(document.documentElement, {attributes:true, attributeFilter:['data-theme']})
  return {
    dom, contentDOM:code,
    stopEvent: e => toolbar.contains(e.target as HTMLElement) || output.contains(e.target as HTMLElement),
    ignoreMutation: change => change.type !== 'selection' && !code.contains(change.target),
    update(next) {
      if (!node.sameMarkup(next)) return false
      node = next
      render(450)
      return true
    },
    destroy() { clearTimeout(timer); observer.disconnect() },
  }
}
