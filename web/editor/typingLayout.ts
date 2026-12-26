import { Plugin, TextSelection } from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'

// A Chromium native insert can otherwise relayout thousands of siblings before
// the input event. Only reserve the measured height during a short typing burst.
// No paragraph is clipped, removed from the DOM or given a second editing host.
const minBlocks = 2000
const idleMs = 350

function trackTyping(view: EditorView) {
  const root = view.dom, doc = root.ownerDocument
  if (!/Chrome\//.test(navigator.userAgent) || /Android/.test(navigator.userAgent) ||
      typeof ResizeObserver === 'undefined' || !CSS.supports('contain-intrinsic-block-size', '1lh')) return {}

  // Keep style changes outside contenteditable. An inline style mutation on
  // the paragraph itself would be parsed as another edit by ProseMirror.
  const rule = doc.createElement('style')
  rule.media = 'screen'
  const range = doc.createRange()
  let active: {p: HTMLElement, id: string, text: string, width: number, height: number, ink: number} | undefined
  let timer: number | undefined

  function release() {
    if (!active) return
    active = undefined
    clearTimeout(timer)
    observer.disconnect()
    rule.remove()
  }
  const observer = new ResizeObserver(entries => {
    for (const {target, contentRect} of entries) {
      if (active && target === active.p &&
          (contentRect.width !== active.width || contentRect.height !== active.height)) release()
    }
  })

  function inserting(event: Event) {
    return event.isTrusted && event.target === root && event instanceof InputEvent &&
      event.inputType === 'insertText' && !event.isComposing && !view.composing && event.data?.length === 1 && !/[\r\n]/.test(event.data)
  }
  function before(event: Event) {
    if (active && !inserting(event)) release()
  }
  function inkHeight(p: HTMLElement) {
    range.selectNodeContents(p)
    return range.getBoundingClientRect().height
  }
  // ProseMirror's mutation observer can flush before the native input event.
  // Check a changed text run only once, whichever callback gets there first.
  // The range follows natural wrapping even while the outer box is contained.
  function checkText(p: HTMLElement) {
    if (!active) return
    const text = p.firstChild?.nodeValue
    if (p !== active.p || p.dataset.id !== active.id || p.childNodes.length !== 1 || !text) return release()
    if (text === active.text) return
    if (inkHeight(p) !== active.ink || p.scrollHeight > p.clientHeight + 1) return release()
    active.text = text
  }
  function input(event: Event) {
    const {selection, doc: model} = view.state
    if (model.childCount < minBlocks || !view.editable || !inserting(event) ||
        !(selection instanceof TextSelection) || !selection.$cursor || selection.$cursor.depth !== 1) return release()
    const native = doc.getSelection(), focus = native?.focusNode
    const p = focus?.parentElement
    if (!native?.isCollapsed || focus?.nodeType !== Node.TEXT_NODE || !p || p.tagName !== 'P' ||
        p.parentElement !== root || p.childNodes.length !== 1 || !p.dataset.id ||
        p.dataset.id !== selection.$cursor.parent.attrs.id) return release()

    if (active) {
      checkText(p)
      if (!active) return
    } else {
      const ink = inkHeight(p)
      const {width, height} = p.getBoundingClientRect()
      const line = parseFloat(getComputedStyle(p).lineHeight)
      const lines = height / line
      if (!ink || !width || !Number.isInteger(lines) || lines < 1 || lines > 12) return
      active = {p, id: p.dataset.id, text: focus.nodeValue!, width, height, ink}
      rule.textContent = '.editor-prose[contenteditable=true]:focus > p[data-id="' + CSS.escape(p.dataset.id) +
        '"] { contain: size layout; contain-intrinsic-block-size: ' + lines + 'lh }'
      doc.head.appendChild(rule)
      observer.observe(p)
    }
    clearTimeout(timer)
    timer = window.setTimeout(release, idleMs)
  }
  root.addEventListener('beforeinput', before, true)
  root.addEventListener('input', input, true)
  root.addEventListener('compositionstart', release, true)
  root.addEventListener('blur', release)
  doc.fonts.addEventListener('loadingdone', release)
  return {
    update() {
      if (!active) return
      // A remote edit, widget or command may have no native input event.
      const {p} = active
      const {selection} = view.state
      if (!view.editable || !(selection instanceof TextSelection) ||
          selection.$cursor?.parent.attrs.id !== p.dataset.id || p.parentElement !== root) return release()
      checkText(p)
    },
    destroy() {
      release()
      root.removeEventListener('beforeinput', before, true)
      root.removeEventListener('input', input, true)
      root.removeEventListener('compositionstart', release, true)
      root.removeEventListener('blur', release)
      doc.fonts.removeEventListener('loadingdone', release)
    },
  }
}

export function typingLayoutPlugin() {
  return new Plugin({view: trackTyping})
}
