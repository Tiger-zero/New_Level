/// <reference types="vite/client" />
import { createRoot } from 'react-dom/client'
import App from './App'
import { feature } from './feature'
import './workspace.css'
import { startTheme } from './Theme'

startTheme()

// Take the fingerprint before Vite injects links for dynamically loaded features.
const release = Array.from(document.querySelectorAll('script[src], link[rel="stylesheet"], link[rel="modulepreload"]'))
  .map(el => el.getAttribute('src') || el.getAttribute('href') || '')
  .filter(path => path.startsWith('/assets/'))
  .map(path => path.slice('/assets/'.length))
  .sort().join('~')

function prepareOffline() {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return
  // Avoid competing with the first editor import and document request.
  // Empty workspaces and read-only pages also need an offline shell.
  const ready = () => {
    observer.disconnect()
    clearTimeout(fallback)
    const register = () => void navigator.serviceWorker
      .register('/sw.js?v=' + encodeURIComponent(release), { updateViaCache: 'none' })
      .catch((err) => console.warn('离线应用壳注册失败', err))
    if (window.requestIdleCallback) window.requestIdleCallback(register, { timeout: 1500 })
    else setTimeout(register, 100)
  }
  const check = () => {
    if (document.querySelector('.editor-prose[contenteditable="true"]')) ready()
  }
  const observer = new MutationObserver(check)
  const fallback = setTimeout(ready, 5000)
  observer.observe(document.getElementById('root')!, { childList: true, subtree: true })
  check()
}

const SharedPage = feature('分享页面', () => import('./SharedPage'))
const root = createRoot(document.getElementById('root')!)
if (location.pathname === '/share') {
  const visit = () => {
    const token = location.hash.slice(1)
    root.render(<SharedPage key={token} token={token}/>)
  }
  visit()
  window.addEventListener('hashchange', visit)
} else root.render(<App prepareOffline={prepareOffline} />)
