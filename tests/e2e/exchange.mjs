// Only use a disposable account. Created pages go to its recycle bin.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {chromium,request} from 'playwright-core'
import {unzipSync,strFromU8} from 'fflate'
import {diagram} from './manual.mjs'

const baseURL=process.env.E2E_ORIGIN
const username=process.env.E2E_USER,password=process.env.E2E_PASSWORD
if(!baseURL || !username || !password) throw Error('请配置 E2E_ORIGIN、E2E_USER、E2E_PASSWORD。')
const api=await request.newContext({baseURL,extraHTTPHeaders:{origin:baseURL}})
async function json(response){
  if(!response.ok()) throw Error('API '+response.status()+' '+response.url())
  return response.json()
}
const pages=[]
let browser,tab
try{
  await json(await api.post('/api/login',{data:{username,password}}))
  const title='交换验收-'+randomUUID().slice(0,6)
  const head=randomUUID()
  const origin=new URL(baseURL).origin
  const other=origin+'/p/'+randomUUID()+'#b-'+head
  const initial={type:'doc',content:[
    {type:'heading',attrs:{level:2,id:head},content:[{type:'text',text:'图片安装'}]},
    {type:'paragraph',attrs:{id:randomUUID()},content:[{type:'text',text:'定位标题'}]},
    {type:'paragraph',attrs:{id:randomUUID()},content:[{type:'text',text:'跨页',marks:[{type:'link',attrs:{href:other}}]}]},
  ]}
  const {id}=await json(await api.post('/api/pages',{data:{title,doc:initial}}))
  pages.push(id)
  browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH || '/usr/bin/chromium',args:['--no-sandbox']})
  const context=await browser.newContext({baseURL,storageState:await api.storageState(),locale:'zh-CN'})
  await context.grantPermissions(['clipboard-read','clipboard-write'],{origin})
  tab=await context.newPage()
  tab.setDefaultTimeout(12000)
  await tab.goto('/p/'+id)
  await tab.locator('.tiptap h2').waitFor()
  const editor=tab.locator('.tiptap[contenteditable=true]')
  await editor.locator('h2').hover()
  await tab.getByRole('button',{name:'块操作与拖动',exact:true}).click()
  await tab.getByRole('menuitem',{name:'复制块链接',exact:true}).click()
  await tab.getByText('已复制块链接。').waitFor()
  const copied=await tab.evaluate(()=>navigator.clipboard.readText())
  assert.equal(copied,origin+'/p/'+id+'#b-'+head)
  await editor.locator('p').first().click()
  await tab.keyboard.press('End')
  await tab.keyboard.press('Shift+Home')
  await tab.getByRole('button',{name:'插入链接',exact:true}).click()
  await tab.getByLabel('链接地址').fill(copied)
  await tab.getByRole('button',{name:'应用',exact:true}).click()
  // Keep copied same-site links portable across a NAS hostname change,
  // while still navigating to the exact page and paragraph from the clipboard.
  const linked = editor.locator('a[href="/p/'+id+'#b-'+head+'"]')
  await linked.waitFor()
  assert.equal(await linked.evaluate(a=>a.href),copied)
  await editor.locator('p').first().click()
  await tab.keyboard.press('End')
  const chooser=tab.waitForEvent('filechooser')
  await tab.getByRole('button',{name:'插入图片',exact:true}).click()
  const png=diagram(2)
  await (await chooser).setFiles({name:'插图.png',mimeType:'image/png',buffer:png})
  await editor.locator('img').waitFor()
  await editor.locator('img').evaluate(img=>img.decode())
  const openExchange=async()=>{
    await tab.getByRole('button',{name:'更多操作',exact:true}).click()
    await tab.getByRole('button',{name:'导入与导出',exact:true}).click()
  }
  await openExchange()
  async function exportFile(button){
    const download=tab.waitForEvent('download')
    await tab.getByRole('button',{name:button,exact:true}).click()
    const file=await download
    assert.equal(await file.failure(),null)
    return readFile(await file.path())
  }
  const markdown=await exportFile('下载 Markdown'),zip=await exportFile('下载图文 ZIP')
  assert.ok(markdown.toString().includes('图片安装'))
  assert.ok(markdown.toString().includes('[定位标题](#b-'+head+')'))
  assert.ok(markdown.toString().includes(other))
  const archive=unzipSync(zip)
  const manifest=JSON.parse(strFromU8(archive['manifest.json']))
  assert.equal(manifest.assets.length,1)
  assert.deepEqual(Buffer.from(archive[manifest.assets[0].path]),png)
  async function importFile(buffer,name,mimeType,preview){
    if(!await tab.locator('.exchange').isVisible()) await openExchange()
    await tab.getByLabel('选择导入文件').setInputFiles({buffer,name,mimeType})
    await tab.getByLabel('新文档标题').fill(title+'-'+name)
    if(preview) assert.match(await tab.locator('.exchange-preview blockquote').textContent(),preview)
    const created=tab.waitForResponse(r=>new URL(r.url()).pathname==='/api/pages' && r.request().method()==='POST')
    await tab.getByRole('button',{name:'确认导入',exact:true}).click()
    const page=await json(await created)
    pages.push(page.id)
    await tab.waitForURL('**/p/'+page.id)
    return json(await api.get('/api/pages/'+page.id))
  }
  const fromZip=await importFile(zip,'图文包.zip','application/zip')
  await editor.locator('img').evaluate(img=>img.decode())
  const restoredImage=fromZip.doc.content.find(n=>n.type==='image')
  assert.notEqual(restoredImage.attrs.assetId,manifest.assets[0].id)
  const download=await api.get(restoredImage.attrs.src)
  assert.ok(download.ok())
  assert.deepEqual(await download.body(),png)
  assert.equal(fromZip.doc.content.find(n=>n.type==='paragraph').content[0].marks[0].attrs.href,'#b-'+fromZip.doc.content[0].attrs.id)
  const foreign='https://example.org/p/'+id+'#b-'+head
  const extra=['[![Build](https://example.org/status.png)](https://example.org/build)',
    '> <script>omit()</script>', '[跨站]('+foreign+')'].join('\n\n')
  const fromMd=await importFile(Buffer.from(markdown.toString()+'\n\n'+extra),'正文.md','text/markdown')
  assert.ok(fromMd.doc.content.some(n=>n.type==='heading' && n.content[0].text==='图片安装'))
  assert.notEqual(fromMd.doc.content[0].attrs.id,head)
  const marks=label=>fromMd.doc.content.flatMap(n=>n.content || []).find(n=>n.text===label).marks
  assert.deepEqual(marks('Build'),[{type:'link',attrs:{href:'https://example.org/build'}}])
  assert.equal(fromMd.doc.content.find(n=>n.type==='blockquote').content[0].type,'paragraph')
  const anchor='#b-'+fromMd.doc.content[0].attrs.id
  assert.equal(marks('定位标题')[0].attrs.href,anchor)
  assert.equal(marks('跨页')[0].attrs.href,other)
  assert.equal(marks('跨站')[0].attrs.href,foreign)
  await editor.locator('a[href="'+anchor+'"]').click({modifiers:['Control']})
  await tab.waitForURL('/p/'+fromMd.id+anchor)
  console.log('PASS Markdown 徽章及过滤 HTML 后的空引用可建页，复制的块链接随新页重定位，跨页与跨站链接保留')
  console.log('PASS 页面内上传 PNG、下载 Markdown/图文 ZIP、核对下载内容、ZIP/Markdown 预览并创建新文档、读回像素文件及包内定位链接。')

  // Keep the note within the four-block preview. Reuse the uploaded asset
  // and distinguish a real line break from a formatting boundary.
  const suffix='说明'+randomUUID().slice(0,8)
  const term='安装'+suffix
  const sample=['正文[^a]。','','安装  ',suffix,'','['+term+'.png]('+restoredImage.attrs.src+')','',
    '[^a]: 安装**'+suffix+'** `29℃`','','    ```txt','    目标温度 26℃','    ```'].join('\n')
  const imported=await importFile(Buffer.from(sample),'脚注.md','text/markdown',/29℃\n目标温度 26℃/)
  const note=imported.doc.content.find(n=>n.type==='footnote')
  const file=imported.doc.content.find(n=>n.type==='attachment')
  const noteText=term+' 29℃\n目标温度 26℃'
  assert.equal(note.content.map(n=>n.type==='hardBreak'?'\n':n.text).join(''),noteText)
  const online=await json(await api.get('/api/search?q='+encodeURIComponent(term)))
  assert.deepEqual(online.map(hit=>hit.blockId),[file.attrs.id,note.attrs.id])
  await editor.locator('aside[data-footnote]').waitFor()
  await tab.route('**/api/search?*',route=>route.abort('internetdisconnected'))
  await tab.keyboard.press('Control+k')
  await tab.getByRole('searchbox',{name:'搜索页名或正文'}).fill(term)
  await tab.getByText('离线搜索仅包含本机已访问的页面').waitFor()
  const results=tab.locator('#ws-search-results[aria-busy=false]')
  await results.waitFor()
  assert.deepEqual(await results.locator('[role=option] > span').allTextContents(),online.map(hit=>hit.text))
  console.log('PASS 脚注代码在预览和保存后保留，离线与在线均命中加粗脚注和附件名，略过跨行文字')
} catch(err) {
  if(tab) console.error('页面提示',await tab.locator('[role=alert]').allTextContents().catch(()=>[]))
  throw err
} finally {
  await browser?.close()
  for(const id of pages.reverse()) {
    const result=await api.delete('/api/pages/'+id)
    if(!result.ok()) throw Error('验收页面回收失败：'+result.status())
  }
  await api.dispose()
}
