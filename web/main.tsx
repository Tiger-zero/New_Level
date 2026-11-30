/// <reference types="vite/client" />
import { createRoot } from 'react-dom/client'
import App from './App'
import './workspace.css'
createRoot(document.getElementById('root')!).render(<App />)
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  const assets = [
    ...document.querySelectorAll('script[src], link[rel="stylesheet"], link[rel="modulepreload"]'),
  ]
    .map((el) => el.getAttribute('src') || el.getAttribute('href') || '')
    .filter((path) => path.startsWith('/assets/'))
    .sort()
  const release = assets.map((path) => path.slice('/assets/'.length)).join('~')
  void navigator.serviceWorker
    .register('/sw.js?v=' + encodeURIComponent(release), { updateViaCache: 'none' })
    .catch((err) => console.warn('离线应用壳注册失败', err))
}
