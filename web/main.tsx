/// <reference types="vite/client" />
import { createRoot } from 'react-dom/client'
import App from './App'
import './workspace.css'
createRoot(document.getElementById('root')!).render(<App />)
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  void navigator.serviceWorker.register('/sw.js').catch((err) => console.warn('离线应用壳注册失败', err))
}
