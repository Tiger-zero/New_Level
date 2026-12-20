// Run from the checkout root. All volumes belong to two fresh, random projects.
import { chromium } from 'playwright-core'
import { createManual } from './manual.mjs'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { downCompose, runCompose, writeTestCompose } from './compose-helper.mjs'

const prefix = 'longdoc-drill-' + randomUUID()
const dir = await mkdtemp(join(tmpdir(), prefix + '-'))
const source = prefix + '-a'
const target = prefix + '-b'
const password = randomBytes(18).toString('hex')
const image = process.env.JIANCE_IMAGE
function compose(project, args, input) {
  return runCompose(join(dir, project), project, args, input)
}
function checkPostgres(project) {
  const version = compose(project, ['exec','-T','postgres','psql','-U','longdoc','-d','longdoc','-Atc','SHOW server_version_num'])
  assert.equal(version, '170006', '恢复演练需使用 PostgreSQL 17.6')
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
  for (const project of [source, target]) {
    await writeTestCompose(join(dir, project), { build: !image })
  }
  compose(source, ['up',...(image ? ['--pull','never'] : ['--build']),'-d','--wait'])
  checkPostgres(source)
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
  await api('/pages/'+page.id+'/content','PUT',{baseVersion:1,baseInstanceId:page.instanceId,key:randomUUID(),doc})
  await api('/pages/'+removed.id,'DELETE')
  await api('/pages/'+page.id+'/history/1','PATCH',{pinned:true})
  const policy = await api('/retention','PUT',{enabled:false, fullHours:48, hourlyDays:60})
  const originalHistory = await api('/pages/'+page.id+'/history')
  const originalAccount = await api('/me')
  const first = await api('/pages/'+page.id+'/history/1')
  const head = await api('/pages/'+page.id)
  const backupId = compose(source, ['exec','-T','app','node','server/backup.mjs','backup'])
  assert.match(backupId,/^[0-9TZa-f-]+$/)
  if (!image) {
    for (const service of ['app', 'postgres']) {
      execFileSync('docker', ['tag', source + '-' + service, target + '-' + service])
    }
  }
  compose(target,['up','-d','--wait','--no-build','--pull','never','postgres'])
  checkPostgres(target)
  compose(target,['run','--rm','--no-deps','--pull','never','-v',source+'_backups:/backups:ro',
    'app','node','server/backup.mjs','restore',backupId])
  compose(target,['up','-d','--wait','--no-build','--pull','never'])
  const restored = await login(target)
  assert.deepEqual(await restored('/setup'), {required:false})
  assert.deepEqual(await restored('/retention'), policy)
  assert.deepEqual(await restored('/me'), originalAccount)
  const snapshot = await restored('/pages/'+page.id)
  assert.notEqual(snapshot.instanceId, head.instanceId)
  assert.deepEqual(snapshot, { ...head, instanceId: snapshot.instanceId })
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
  console.log('通过：空卷恢复后可登录，正文、历史版本、重要标记、保留策略、回收站、原锚点浏览器跳转、三类中文搜索和 30 张图片哈希一致。')
} finally {
  try {
    for (const project of [target,source]) downCompose(join(dir, project), project, { build: !image })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
