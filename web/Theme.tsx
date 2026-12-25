import { useSyncExternalStore } from 'react'

const preferences = { system: '跟随系统', light: '浅色', dark: '深色' }
type Theme = keyof typeof preferences
const key = 'thinkflow-theme'
const system = matchMedia('(prefers-color-scheme: dark)')
const listeners = new Set<() => void>()
function read(): Theme {
  try {
    const stored = localStorage.getItem(key)
    if (stored === 'light' || stored === 'dark') return stored
  } catch { /* A shared page may run without persistent storage. */ }
  return 'system'
}
let preference = read()
function apply() {
  const dark = preference === 'system' ? system.matches : preference === 'dark'
  document.documentElement.dataset.theme = dark ? 'dark' : 'light'
  document.querySelector('meta[name=theme-color]')?.setAttribute('content', dark ? '#1c1e21' : '#ffffff')
  listeners.forEach(notify => notify())
}
export function startTheme() {
  apply()
  system.addEventListener('change', apply)
  window.addEventListener('storage', event => {
    if (!event.key || event.key === key) { preference = read(); apply() }
  })
}
function subscribe(notify: () => void) {
  listeners.add(notify)
  return () => { listeners.delete(notify) }
}
export function ThemePicker() {
  const value = useSyncExternalStore(subscribe, () => preference)
  return <select aria-label="外观主题" value={value} onChange={e => {
    preference = e.target.value as Theme
    try { localStorage.setItem(key, preference) } catch { /* Session only. */ }
    apply()
  }}>
    {Object.entries(preferences).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
  </select>
}
