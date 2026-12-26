import { DOMParser } from '@tiptap/pm/model'
import { Plugin, TextSelection } from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'

// A Chromium native insert can otherwise relayout thousands of siblings before
// the input event. Only reserve the measured height during a short typing burst.
// No paragraph is clipped, removed from the DOM or given a second editing host.
const minBlocks = 2000
const idleMs = 350
const placementMs = 1200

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
  let frame: number | undefined
  let warmup: number | undefined

  // Parser creation needs only the immutable schema. Keep it out of the
  // caret measurement and never read layout or dispatch an edit from idle.
  function warmParser() {
    if (view.state.doc.childCount < minBlocks || !view.editable || view.composing ||
        warmup !== undefined || typeof requestIdleCallback !== 'function') return
    warmup = requestIdleCallback(() => {
      warmup = undefined
      if (view.hasFocus() && !view.composing && !view.isDestroyed) DOMParser.fromSchema(view.state.schema)
    })
  }

  function cancelPlacement() {
    if (frame !== undefined) cancelAnimationFrame(frame)
    frame = undefined
  }

  function release() {
    cancelPlacement()
    if (warmup !== undefined) cancelIdleCallback(warmup)
    warmup = undefined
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
    cancelPlacement()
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
  // A click or completed caret move gives us a clean layout to measure.
  // Run once after the native selection settles. Never move the selection
  // ourselves or dispatch a transaction just to prepare for the first edit.
  function place(event: Event) {
    if (!event.isTrusted || view.state.doc.childCount < minBlocks || !view.editable || view.composing ||
        (event instanceof KeyboardEvent && (event.isComposing || !/^(Arrow(Up|Down|Left|Right)|Home|End)$/.test(event.key)))) return
    cancelPlacement()
    // Chromium can deliver selectionchange after the first frame following
    // keyup. Let ProseMirror read it before checking the model's caret.
    frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        frame = undefined
        if (view.hasFocus() && !view.composing) reserve(true)
      })
    })
  }
  function input(event: Event) {
    if (!inserting(event)) return release()
    reserve(false)
  }
  function reserve(placing: boolean) {
    const {selection, doc: model} = view.state
    if (model.childCount < minBlocks || !view.editable ||
        !(selection instanceof TextSelection) || !selection.$cursor || selection.$cursor.depth !== 1) return release()
    const native = doc.getSelection(), focus = native?.focusNode
    const p = focus?.parentElement
    if (!native?.isCollapsed || focus?.nodeType !== Node.TEXT_NODE || !p || p.tagName !== 'P' ||
        p.parentElement !== root || p.childNodes.length !== 1 || !p.dataset.id ||
        p.dataset.id !== selection.$cursor.parent.attrs.id) return release()

    if (placing) {
      const {parent, parentOffset} = selection.$cursor
      if (parent.type.name !== 'paragraph' || parent.childCount !== 1 || !parent.firstChild?.isText ||
          parent.firstChild.marks.length || parent.firstChild.text !== focus.nodeValue ||
          native.focusOffset !== parentOffset) return release()
    }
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
    timer = window.setTimeout(release, placing ? placementMs : idleMs)
  }
  root.addEventListener('focus', warmParser)
  root.addEventListener('click', place)
  root.addEventListener('keyup', place)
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
      root.removeEventListener('focus', warmParser)
      root.removeEventListener('click', place)
      root.removeEventListener('keyup', place)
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
