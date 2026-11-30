// Two releases share identical service worker bytes. Only the linked CSS fingerprint changes.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { chromium } from 'playwright-core'

let release = 'a'
const fixture = {
  id: 'c177f539-6c08-4f89-804c-a5faed80788c',
  title: '离线阅读',
  parentId: null,
  position: 1,
  deletedAt: null,
  version: 1,
}
const doc = {
  type: 'doc',
  content: [
    {
      type: 'paragraph',
      attrs: { id: '0f19e423-e13e-48a6-8881-5d969d4f7fa0' },
      content: [{ type: 'text', text: '已访问的段落' }],
    },
  ],
}
const root = new URL('../../dist/', import.meta.url)
const server = createServer(async (req, res) => {
  const path = new URL(req.url, 'http://localhost').pathname
  if (path.startsWith('/api/')) {
    const payload = {
      '/api/me': { id: 'shell-test', username: 'shell-test' },
      '/api/pages': [fixture],
      ['/api/pages/' + fixture.id]: { ...fixture, doc, outline: [] },
    }[path]
    res.writeHead(payload ? 200 : 404, { 'content-type': 'application/json' })
    return res.end(JSON.stringify(payload || {}))
  }
  if (path.startsWith('/assets/release-')) {
    res.writeHead(200, { 'content-type': 'text/css' })
    return res.end('body {--build:' + release + '}')
  }
  try {
    if (path === '/' || path.startsWith('/p/')) {
      const html = (await readFile(new URL('index.html', root), 'utf8')).replace(
        '</head>',
        '<link rel="stylesheet" href="/assets/release-' + release + '.css"></head>',
      )
      res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' })
      return res.end(html)
    }
    const data = await readFile(new URL('.' + path, root))
    res.writeHead(200, {
      'content-type': path.endsWith('.js') ? 'text/javascript' : 'text/css',
      'cache-control': 'no-store',
    })
    res.end(data)
  } catch {
    res.writeHead(404)
    res.end()
  }
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const origin = 'http://127.0.0.1:' + server.address().port
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
})
try {
  const context = await browser.newContext({ baseURL: origin })
  const page = await context.newPage()
  for (const rev of ['a', 'b']) {
    release = rev
    await page.goto('/p/' + fixture.id)
    await page.locator('.tiptap').getByText('已访问的段落').waitFor()
    await page.waitForFunction(
      (rev) => navigator.serviceWorker.controller?.scriptURL.includes('release-' + rev + '.css'),
      rev,
    )
    await context.setOffline(true)
    await page.reload()
    assert.equal(
      await page.locator('body').evaluate((el) => getComputedStyle(el).getPropertyValue('--build').trim()),
      rev,
    )
    await page.locator('.tiptap').getByText('已访问的段落').waitFor()
    await context.setOffline(false)
  }
  console.log('PASS 仅 CSS 指纹改变后同一浏览器获取新版离线应用壳，两个版本均可在原路径离线刷新')
} finally {
  await browser.close()
  await new Promise((r) => server.close(r))
}
