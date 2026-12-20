// Two releases share identical service worker bytes. Only the linked CSS fingerprint changes.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { chromium } from 'playwright-core'

let release = 'a'
let signedIn = false
let setup = true
const requests = new Set()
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
const manifest = JSON.parse(await readFile(new URL('manifest.json', root), 'utf8'))
const moduleUrl = name => '/' + manifest['web/' + name + '.tsx'].file
const server = createServer(async (req, res) => {
  const path = new URL(req.url, 'http://localhost').pathname
  requests.add(path)
  if (path.startsWith('/api/')) {
    if (path === '/api/me' && !signedIn) {
      res.writeHead(401, { 'content-type': 'application/json' })
      return res.end('{}')
    }
    const payload = {
      '/api/setup': { required: setup },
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
      'content-type': path.endsWith('.js') ? 'text/javascript' : path.endsWith('.json') ? 'application/json' : 'text/css',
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
  await page.goto('/')
  await page.getByRole('heading', { name: '创建首个管理员' }).waitFor()
  setup = false
  await page.reload()
  await page.getByRole('heading', { name: '登录文档工作区' }).waitFor()
  assert.equal(requests.has('/sw.js'), false)
  for (const entry of Object.values(manifest)) {
    if (entry.isDynamicEntry || entry.name === 'schema') assert.equal(requests.has('/' + entry.file), false, entry.file)
  }
  console.log('PASS 首次初始化和登录页面不加载编辑器与工作区模块')
  signedIn = true

  // A missing chunk must not replace the editor or force a full page reload.
  const broken = await browser.newContext({ baseURL: origin, serviceWorkers: 'block' })
  const tab = await broken.newPage()
  await tab.route(moduleUrl('Exchange'), route => route.abort())
  await tab.goto('/')
  await tab.locator('.tiptap').getByText('已访问的段落').waitFor()
  await tab.getByRole('button', { name: '导入文件' }).click()
  await tab.getByRole('dialog').getByText(/导入与导出未能加载/).waitFor()
  await tab.getByRole('button', { name: '关闭', exact: true }).click()
  assert.equal(await tab.locator('.tiptap').textContent(), '已访问的段落')
  await broken.close()
  console.log('PASS 功能模块加载失败时可关闭弹窗继续编辑')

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
    await page.getByRole('button', { name: '导入文件' }).click()
    await page.getByRole('button', { name: '下载 Markdown' }).waitFor()
    await page.getByRole('button', { name: '关闭', exact: true }).click()
    if (rev === 'b') {
      await page.locator('.tiptap > p').click()
      await page.keyboard.press('End')
      await page.keyboard.insertText('离线编辑')
      await page.locator('.ws-status').getByText('草稿已存本机').waitFor()
      await page.reload()
      await page.locator('.tiptap').getByText('已访问的段落离线编辑').waitFor()
    }
    await context.setOffline(false)
  }
  console.log('PASS 仅 CSS 指纹改变时更新离线应用壳，离线可首次加载导入与导出、继续编辑和刷新草稿')
} finally {
  await browser.close()
  await new Promise((r) => server.close(r))
}
