// Run from the checkout root. All volumes belong to two fresh, random projects.
import { chromium } from 'playwright-core'
import { createManual } from './manual.mjs'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'

const prefix = 'longdoc-drill-' + randomUUID().slice(0, 8)
const source = prefix + '-a'
const target = prefix + '-b'
const password = randomBytes(18).toString('hex')
function compose(project, args, input) {
  return execFileSync('docker', ['compose','-p',project,...args], {
    env: { ...process.env, HOST_PORT: '0', BIND_IP: '127.0.0.1', APP_ORIGIN: '',
      ASSET_VOLUME: 'assets', PG_VOLUME: 'pgdata', BACKUP_VOLUME: 'backups' },
    encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, input
  }).trim()
}
async function login(project) {
  const origin = 'http://' + compose(project, ['port','app','8080'])
  const response = await fetch(origin + '/api/login', {
    method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({username:'writer',password})
  })
  assert.equal(response.status, 200, await response.text())
  const cookie = response.headers.getSetCookie()[0].split(';')[0]
  return async (route, method = 'GET', data) => {
    const headers = {cookie}
    let body = data
    if (data && !(data instanceof FormData)) {
      body = JSON.stringify(data)
      headers['content-type'] = 'application/json'
    }
    const response = await fetch(origin + '/api' + route, {method,headers,body})
    if (!response.ok) throw new Error(`${method} ${route}: ${response.status} ${await response.text()}`)
    if (response.headers.get('content-type').includes('json')) return response.json()
    return Buffer.from(await response.arrayBuffer())
  }
}
const sha = bytes => createHash('sha256').update(bytes).digest('hex')

try {
  compose(source, ['up','--build','-d','--wait'])
  compose(source, ['exec','-T','app','node','server/cli.mjs','init','writer'], password + '\n')
  const api = await login(source)
  const manual = await createManual(prefix, async (buffer, fileName) => {
    const form = new FormData()
    form.append('file',new Blob([buffer],{type:'image/png'}),fileName)
    return api('/assets','POST',form)
  })
  assert.equal(manual.characters, 50000)
  assert.equal(manual.headings.length,100)
  assert.equal(manual.images.length,30)
  const page = await api('/pages','POST',{title:'风管机组装手册'})
  const removed = await api('/pages','POST',{title:'旧手册'})
  const heading = manual.headings[10]
  const bookmark = `/p/${page.id}#b-${heading.id}`
  const doc = manual.doc
  const link = doc.content.find(n=>n.type==='paragraph')
  link.content[0].marks = [{type:'link',attrs:{href:bookmark}}]
  await api('/pages/'+page.id+'/content','PUT',{baseVersion:1,key:randomUUID(),doc})
  await api('/pages/'+removed.id,'DELETE')
  const originalHistory = await api('/pages/'+page.id+'/history')
  const originalAccount = await api('/me')
  const first = await api('/pages/'+page.id+'/history/1')
  const head = await api('/pages/'+page.id)
  const backupId = compose(source, ['exec','-T','app','node','server/backup.mjs','backup'])
  assert.match(backupId,/^[0-9TZa-f-]+$/)
  execFileSync('docker',['tag',source+'-app',target+'-app'])
  compose(target,['up','-d','--wait','postgres'])
  compose(target,['run','--rm','--no-deps','-v',source+'_backups:/import:ro','-e','BACKUP_DIR=/import',
    'app','node','server/backup.mjs','restore',backupId])
  compose(target,['up','-d','--wait'])
  const restored = await login(target)
  assert.deepEqual(await restored('/me'), originalAccount)
  assert.deepEqual(await restored('/pages/'+page.id), head)
  assert.deepEqual(await restored('/pages/'+page.id+'/history'), originalHistory)
  assert.deepEqual(await restored('/pages/'+page.id+'/history/1'), first)
  assert((await restored('/pages')).find(p => p.id === removed.id).deletedAt)
  for (const image of manual.images) assert.equal(sha(await restored('/assets/'+image.assetId)),image.hash)
  for (const query of ['盒','电控','电控盒']) {
    assert((await restored('/search?q='+encodeURIComponent(query))).some(hit => hit.blockId === heading.id))
  }
  assert.equal(head.doc.content[1].content[0].marks[0].attrs.href,bookmark)
  await restored('/pages/'+removed.id+'/restore','POST')
  assert.equal((await restored('/pages/'+removed.id)).title,'旧手册')
  const origin = 'http://' + compose(target,['port','app','8080'])
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH || '/usr/bin/chromium',
    args:['--no-sandbox','--disable-dev-shm-usage']})
  try {
    const context = await browser.newContext({baseURL:origin})
    const r = await context.request.post('/api/login',{data:{username:'writer',password}})
    assert(r.ok())
    const tab = await context.newPage()
    await tab.goto(bookmark)
    await tab.waitForFunction((id) => {
      const title = document.querySelector('.tiptap [data-id="'+id+'"]')
      if (!title || title.textContent !== '电控盒安装') return false
      const y = title.getBoundingClientRect().top
      return y >= 0 && y < innerHeight
    },heading.id,{timeout:12000})
  } finally { await browser.close() }
  console.log('通过：全新数据库、凭据卷与附件卷恢复后可登录，正文、两个历史版本、回收站、原锚点浏览器跳转、三类中文搜索和 30 张图片哈希一致。')
} finally {
  for (const project of [target,source]) compose(project,['down','--remove-orphans','-v'])
}
