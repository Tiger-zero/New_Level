// Use a disposable workspace. Previewing a proposed grant must not enable it.
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { randomUUID } from 'node:crypto'
import { diagram } from './manual.mjs'

const { E2E_ORIGIN: baseURL, E2E_USER: username, E2E_PASSWORD: password } = process.env
assert(baseURL && username && password)
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', args:['--no-sandbox','--disable-dev-shm-usage'],
})
const owner = await browser.newPage({ baseURL, serviceWorkers:'block' })
owner.setDefaultTimeout(10000)
const button = (root, name) => root.getByRole('button',{name,exact:true})
const panel = owner.getByRole('dialog',{name:'分享与协作'})
const preview = owner.getByRole('dialog',{name:'访客预览'})
const api = async (path, data, method = data ? 'POST' : 'GET') => {
  const r = await owner.request.fetch('/api/'+path,{data,method})
  assert(r.ok(),path+' HTTP '+r.status())
  return r.json()
}
const errors = []
owner.on('pageerror', e => errors.push(e.message))
let id
try {
  await api('login',{username,password})
  const upload = await owner.request.post('/api/assets',{
    multipart:{file:{name:'公开图片.png',mimeType:'image/png',buffer:diagram(1)}},
  })
  assert(upload.ok())
  const {id:assetId}=await upload.json()
  const target = randomUUID()
  const page = await api('pages',{title:'分享预览 '+randomUUID().slice(0,6),doc:{type:'doc',content:[
    {type:'paragraph',content:[{type:'text',text:'可见的引用文字',marks:[{type:'link',attrs:{href:'/p/'+target}}]}]},
    {type:'image',attrs:{assetId,src:'/api/assets/'+assetId,alt:'本次图片'}},
    {type:'attachment',attrs:{assetId,name:'公开图片.png'}},
  ]}})
  id=page.id
  const path = 'pages/'+id
  await owner.goto('/p/'+id)
  await owner.locator('.ws-document .editor-prose').waitFor()
  await button(owner,'更多操作').click()
  await button(owner.locator('.ws-more'),'分享与协作').click()
  owner.on('request', request=>{
    const url = new URL(request.url())
    if (url.pathname.startsWith('/api/pages/'+target) || url.pathname.startsWith('/api/share')
        || url.pathname.endsWith('/responses') || (url.pathname.endsWith('/share') && request.method()!=='GET')) errors.push(url.pathname)
  })
  await button(panel,'访客预览').click()
  await preview.locator('.ws-preview .tiptap[contenteditable=false]').waitFor()
  await preview.getByText('可下载的图片与附件（1）').waitFor()
  await preview.getByText('可见的跨页引用文字（1）').waitFor()
  assert.equal(await preview.locator('form').count(),0)
  assert.equal(await preview.locator('[contenteditable=true]').count(),0)
  await owner.keyboard.press('Escape')
  await preview.waitFor({state:'hidden'})
  await panel.waitFor({timeout:2000})
  await panel.getByRole('radio',{name:'允许读写',exact:true}).check()
  await panel.getByLabel('仅允许提交表单').check()
  await button(panel,'访客预览').click()
  await button(preview,'先设置问题').click()
  await panel.getByLabel('表单问题').fill('拟报名的活动')
  const saved=owner.waitForResponse(r=>r.url().endsWith('/form') && r.request().method()==='PUT')
  await button(panel,'保存表单').click()
  assert((await saved).ok())
  await button(panel,'分享链接').click()
  await button(panel,'访客预览').click()
  await preview.getByText('拟报名的活动',{exact:true}).waitFor()
  await button(preview,'返回分享设置').click()
  assert(await panel.getByLabel('仅允许提交表单').isChecked())
  assert.equal((await api(path+'/share')).mode,'off')
  assert.equal((await api(path)).version,1)
  assert.deepEqual(errors,[])
  console.log('PASS 访客预览不创建链接、不发起跨页查询，列出共享附件、引用和表单题目')
} finally {
  if (id) await api('pages/'+id, undefined, 'DELETE')
  await browser.close()
}
