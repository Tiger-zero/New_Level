// Only fingerprinted application files and the public shell are cached here.
const prefix = 'thinkflow-shell-'
const release = new URL(self.location.href).searchParams.get('v')
const current = prefix + (release || 'standalone')
self.addEventListener('install', (event) =>
  event.waitUntil(
    (async () => {
      const root = await fetch('/', { cache: 'reload' })
      if (!root.ok) throw new Error('应用壳加载失败')
      const html = await root.clone().text()
      const assets = Array.from(html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g), (m) => m[1])
      if (!assets.length) throw new Error('静态资源清单为空')
      if (
        release &&
        assets
          .map((path) => path.slice('/assets/'.length))
          .sort()
          .join('~') !== release
      )
        throw new Error('静态资源版本已更改，等待页面刷新')

      // The authenticated workspace also needs chunks absent from index.html.
      // Cache their bytes here without evaluating any feature on the login page.
      const manifest = await fetch('/manifest.json', { cache: 'reload' })
      if (!manifest.ok) throw new Error('离线资源清单加载失败')
      const chunks = Object.values(await manifest.json())
      if (!chunks.some(chunk => chunk.isEntry && assets.includes('/' + chunk.file)))
        throw new Error('离线资源清单已更改，等待页面刷新')
      const files = new Set(assets)
      for (const chunk of chunks) {
        for (const file of [chunk.file, ...(chunk.css || []), ...(chunk.assets || [])]) {
          if (/^assets\/[\w.-]+$/.test(file)) files.add('/' + file)
        }
      }
      // Finish the small modules first. Keep both stages inside install so
      // an interrupted PDF or diagram download cannot replace a working shell.
      const large = [...files].filter(path => /^\/assets\/(?:mermaid\.min|pdf(?:\.worker\.min)?)-/.test(path))
      for (const path of large) files.delete(path)
      const cache = await caches.open(current)
      await cache.addAll([...files])
      await cache.addAll(large.map(path => new Request(path, { priority: 'low' })))
      await cache.put('/', root)
      await self.skipWaiting()
    })(),
  ),
)
self.addEventListener('activate', (event) =>
  event.waitUntil(
    (async () => {
      await Promise.all(
        (await caches.keys())
          .filter((key) => key.startsWith(prefix) && key !== current)
          .map((key) => caches.delete(key)),
      )
      await self.clients.claim()
    })(),
  ),
)
self.addEventListener('fetch', (event) => {
  const req = event.request
  const url = new URL(req.url)
  if (req.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/')) return
  if (req.mode === 'navigate')
    event.respondWith(
      (async () => {
        try {
          return await fetch(req)
        } catch (e) {
          const shell = await (await caches.open(current)).match('/')
          if (shell) return shell
          throw e
        }
      })(),
    )
  else if (url.pathname.startsWith('/assets/'))
    event.respondWith(
      (async () => {
        const cache = await caches.open(current)
        const cached = await cache.match(req)
        if (cached) return cached
        const result = await fetch(req)
        if (result.ok) await cache.put(req, result.clone())
        return result
      })(),
    )
})
