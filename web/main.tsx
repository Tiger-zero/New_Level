/// <reference types="vite/client" />
import { createRoot } from 'react-dom/client'
import App from './App'
import './workspace.css'

// Take the fingerprint before Vite injects links for dynamically loaded features.
const release = Array.from(document.querySelectorAll('script[src], link[rel="stylesheet"], link[rel="modulepreload"]'))
  .map(el => el.getAttribute('src') || el.getAttribute('href') || '')
  .filter(path => path.startsWith('/assets/'))
  .map(path => path.slice('/assets/'.length))
  .sort().join('~')

function prepareOffline() {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return
  void navigator.serviceWorker
    .register('/sw.js?v=' + encodeURIComponent(release), { updateViaCache: 'none' })
    .catch((err) => console.warn('离线应用壳注册失败', err))
}

createRoot(document.getElementById('root')!).render(<App prepareOffline={prepareOffline} />)
