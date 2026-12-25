import { useEffect, useLayoutEffect, type RefObject } from 'react'

// Reuse the existing tree and outline so expansion, filters and scroll offsets
// survive opening and closing the drawer, including at a breakpoint.
export function useReadingDrawer(selector: '.ws-sidebar' | '.editor-outline' | null) {
  useLayoutEffect(() => {
    if (!selector) return
    const panel = document.querySelector<HTMLElement>(selector)
    if (!panel) return
    const previous = document.activeElement
    const background: HTMLElement[] = []
    const controls = () => [...panel.querySelectorAll<HTMLElement>(
      'button:enabled, input:enabled, select:enabled, a[href], [tabindex="0"]',
    )].filter(el => el.tabIndex >= 0 && el.getClientRects().length)
    const trap = (e: KeyboardEvent) => {
      if (e.key !== 'Tab' || document.querySelector('dialog[open], .editor-shade')) return
      const buttons = controls()
      const first = buttons[0], last = buttons.at(-1)
      if (document.activeElement === (e.shiftKey ? first : last) || !panel.contains(document.activeElement)) {
        e.preventDefault()
        const next = e.shiftKey ? last : first
        next?.focus()
      }
    }
    controls()[0]?.focus({preventScroll: true})
    // The backdrop remains clickable. Native dialogs opened from the tree
    // have their own focus management and are not part of the background.
    for (let el = panel; el.parentElement && !el.classList.contains('ws-app'); el = el.parentElement) {
      for (const sibling of el.parentElement.children) {
        if (sibling instanceof HTMLElement && sibling !== el && !sibling.inert &&
            !sibling.matches('.ws-scrim,.editor-outline-backdrop,dialog,.editor-shade')) {
          sibling.inert = true
          background.push(sibling)
        }
      }
    }
    document.addEventListener('keydown', trap)
    return () => {
      document.removeEventListener('keydown', trap)
      for (const sibling of background) sibling.inert = false
      if (previous instanceof HTMLElement && previous.isConnected && !document.querySelector('dialog[open]')) {
        previous.focus({preventScroll: true})
      }
    }
  }, [selector])
}

export function useQuietTools(root: RefObject<HTMLElement | null>, enabled: boolean) {
  useEffect(() => {
    const el = root.current
    if (!enabled || !el) return
    let timer: number
    const wake = () => {
      el.removeAttribute('data-idle')
      clearTimeout(timer)
      timer = window.setTimeout(() => el.setAttribute('data-idle', ''), 2500)
    }
    const events = ['pointermove', 'pointerdown', 'keydown', 'focusin']
    for (const type of events) el.addEventListener(type, wake, {passive:true})
    wake()
    return () => {
      clearTimeout(timer)
      el.removeAttribute('data-idle')
      for (const type of events) el.removeEventListener(type, wake)
    }
  }, [root, enabled])
}
