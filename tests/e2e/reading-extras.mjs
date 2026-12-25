// Requires a disposable workspace with a fully built frontend.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { chromium } from 'playwright-core'
import { unzipSync, strFromU8 } from 'fflate'
import { diagram } from './manual.mjs'

const {E2E_ORIGIN:baseURL,E2E_USER:username,E2E_PASSWORD:password}=process.env
assert(baseURL && username && password)
const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH || '/usr/bin/chromium',args:['--no-sandbox']})
const tab=await browser.newPage({baseURL, serviceWorkers:'block',colorScheme:'light'})
const errors=[]
tab.setDefaultTimeout(10000)
tab.on('pageerror',err=>errors.push(err.message))
if (process.env.DEBUG_UI) tab.on('console',e=>console.log(e.type(),e.text().slice(0,120)))
const button=name=>tab.getByRole('button',{name,exact:true})
const menu=async name=>{
  await button('更多操作').click()
  await tab.locator('.ws-menu').getByRole('button',{name,exact:true}).click()
}
const api=async (path,data)=>{
  const res=await tab.request.fetch('/api/'+path,{method:data?'POST':'GET',data})
  assert(res.ok(),path+' '+res.status())
  return res.json()
}
const p=text=>({type:'paragraph',content:text?[{type:'text',text}]:[]})
const code=text=>({type:'codeBlock',attrs:{language:'mermaid'},content:[{type:'text',text}]})
const rule={type:'horizontalRule'}
const title='导出演示 '+randomUUID().slice(0,6)
const imgName=title+'.png'
let root
try {
  await api('login',{username,password})
  const res=await tab.request.post('/api/assets',{multipart:{file:{name:imgName,mimeType:'image/png',buffer:diagram(6)}}})
  const {id:assetId}=await res.json()
  const image={type:'image',attrs:{assetId,src:'/api/assets/'+assetId,alt:imgName}}
  root=(await api('pages',{title,doc:{type:'doc',content:[
    p('演示开场'),code('flowchart LR\nA[输入] --> B[保存]'),rule,rule,
    p('演示结尾'),code('flowchart LR\nA[<img src=https://invalid.test>]'),p(),
  ]}})).id
  const child=await api('pages',{title:title+' 子页',parentId:root,doc:{type:'doc',content:[p('子页配图'),image]}})
  await tab.goto('/p/'+root)
  const editor=tab.locator('.editor-paper .editor-prose')
  await editor.waitFor()
  await menu('工作区设置')
  const picker=tab.getByLabel('外观主题')
  await tab.emulateMedia({colorScheme:'dark'})
  await tab.locator('html[data-theme=dark]').waitFor()
  await picker.selectOption('light')
  await tab.locator('html[data-theme=light]').waitFor()
  await picker.selectOption('dark')
  await tab.keyboard.press('Escape')
  await tab.reload()
  await tab.locator('html[data-theme=dark]').waitFor()
  await menu('演示模式')
  const slides=tab.getByRole('dialog',{name:'演示模式'})
  await slides.getByText('演示开场').click()
  await tab.keyboard.press('t')
  const overview=tab.getByRole('dialog',{name:'演示缩略页'})
  await overview.getByRole('button',{name:/演示结尾/}).click()
  await slides.getByText('演示结尾').waitFor()
  await tab.keyboard.press('?')
  await tab.getByRole('dialog',{name:'演示快捷键'}).waitFor()
  await tab.keyboard.press('Escape')
  await slides.getByText('演示结尾').waitFor()
  await tab.keyboard.press('Home')
  await slides.getByText('演示开场').waitFor()
  await tab.keyboard.press('ArrowRight')
  await slides.getByText('演示结尾').waitFor()
  await slides.getByText('2 / 2').waitFor()
  await tab.keyboard.press('ArrowLeft')
  await slides.getByText('演示开场').waitFor()
  await slides.getByRole('button',{name:/下一页/}).click()
  await slides.getByText('演示结尾').waitFor()
  await tab.keyboard.press('ArrowLeft')
  await slides.getByText('演示开场').waitFor()
  await tab.keyboard.press('Escape')
  await slides.waitFor({state:'hidden'})
  const previews=editor.locator('.tf-diagram')
  await previews.first().getByText('预览图表').click()
  const frame=previews.first().frameLocator('iframe')
  await frame.locator('svg').waitFor()
  assert.match(await frame.locator('svg').textContent(),/输入/)
  await previews.last().getByText('预览图表').click()
  await previews.last().getByText(/请移除外链/).waitFor()
  assert.equal(await previews.last().locator('iframe').count(),0)
  assert.equal((await api('pages/'+root)).version,1)
  await editor.locator(':scope > p').last().click()
  await tab.keyboard.insertText('/recent')
  await tab.getByRole('option',{name:/最近图片/}).waitFor()
  await tab.keyboard.press('Enter')
  await button(imgName).click()
  await editor.locator('img').waitFor()
  assert.equal(await editor.locator('img').getAttribute('src'),image.attrs.src)
  await menu('导入与导出')
  await tab.getByText('按页面树导出资料包').click()
  await button('全选子页').click()
  const download=tab.waitForEvent('download')
  await button('下载资料包 ZIP（2 页）').click()
  const files=unzipSync(await readFile(await (await download).path()))
  assert.equal(Object.keys(files).length,4)
  assert.match(strFromU8(files['pages/'+child.id+'.html']),/子页配图/)
  assert.match(strFromU8(files['pages/'+root+'.html']),/flowchart LR/)
  assert.deepEqual(errors,[])
  console.log('PASS 主题切换、只读演示、Mermaid 隔离、最近图片、离线资料包')
} finally {
  if(root) await tab.request.delete('/api/pages/'+root)
  await browser.close()
}
