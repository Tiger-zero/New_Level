// Run against the production application on a disposable owner account.
import assert from 'node:assert/strict'
import {chromium} from 'playwright-core'
import {randomUUID} from 'node:crypto'
const {E2E_ORIGIN:baseURL,E2E_USER:username,E2E_PASSWORD:password}=process.env
const b=await chromium.launch({executablePath:process.env.CHROMIUM_PATH||'/usr/bin/chromium',args:['--no-sandbox']})
const page=await b.newPage({baseURL,viewport:{width:1510,height:910}})
const button=(name,root=page)=>root.getByRole('button',{name,exact:true})
const api=async(path,data,method=data?'POST':'GET')=>{
  const r=await page.request.fetch('/api/'+path,{data,method})
  assert(r.ok(),path+' '+r.status())
  return r.json()
}
const p=(text,href)=>({type:'paragraph',content:[{type:'text',text,...(href?{marks:[{type:'link',attrs:{href}}]}:{})}]})
const doc=(...content)=>({type:'doc',content})
const upload=async(name,mimeType,buffer)=>{
  const r=await page.request.post('/api/assets',{multipart:{file:{name,mimeType,buffer}}})
  assert(r.ok())
  return {type:'attachment',attrs:{name,assetId:(await r.json()).id}}
}
const errors=[]
page.on('pageerror',e=>errors.push(e.message))
page.setDefaultTimeout(12000)
const suffix=randomUUID().slice(0,7)
const side=page.locator('aside.ws-reference')
const editor=page.locator('.ws-document .editor-prose')
try{
  await api('login',{username,password})
  const name='手册'+suffix
  const main=await api('pages',{title:name,doc:doc(p('随身使用'))})
  const txt=await upload('笔记.txt','text/plain',Buffer.from('只下载到本机'))
  const child=await api('pages',{title:'离线子页',parentId:main.id,doc:doc(p('从未在编辑器打开'),txt)})
  const shared=await api('pages',{title:'不下载',parentId:main.id})
  await api('pages/'+shared.id+'/share',{mode:'write'},'PUT')
  assert.equal((await page.request.get('/api/pages/'+shared.id+'?private')).status(),404)
  await page.goto('/p/'+main.id)
  await editor.waitFor()
  await page.waitForFunction(()=>navigator.serviceWorker?.controller)
  async function openLibrary(){
    await button('更多操作').click()
    await button('离线阅读').click()
  }
  await openLibrary()
  assert(await page.getByLabel(/不下载（已分享/).isDisabled())
  await page.getByRole('checkbox',{name:'离线子页'}).check()
  await button('检查大小与附件').click()
  await button('下载到本机').click()
  await page.getByText('已下载 2 页。').waitFor()
  await page.context().setOffline(true)
  await page.reload()
  await openLibrary()
  const row=page.locator('.tf-local-row').filter({hasText:'离线子页'})
  await button('阅读',row).click()
  await page.getByText('从未在编辑器打开').waitFor()
  const file=page.waitForEvent('download')
  await page.locator('.tf-local-reader a').click()
  const {readFile}=await import('node:fs/promises')
  assert.equal(await readFile(await (await file).path(),'utf8'),'只下载到本机')
  await button('返回离线列表').click()
  await button('清除',row).click()
  await button('确认清除',row).click()
  await row.waitFor({state:'detached'})
  await page.context().setOffline(false)
  assert.equal((await api('pages/'+child.id)).version,1)
  assert.deepEqual(errors,[])
  console.log('PASS 私页与附件离线冷启动、分享排除、清除只读副本')
}finally{await b.close()}
