// Use a disposable workspace and the same frontend as the deployed app.
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'

const { E2E_ORIGIN:baseURL, E2E_USER:username, E2E_PASSWORD:password }=process.env
assert(baseURL && username && password)
const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH||'/usr/bin/chromium',
  args:['--no-sandbox','--disable-dev-shm-usage']})
const page=await browser.newPage({baseURL,serviceWorkers:'block',viewport:{width:1260,height:800}})
page.setDefaultTimeout(10000)
const errors=[]
page.on('pageerror',e=>errors.push(e.message))
const api=async(path,data)=>{
  const res=await page.request.fetch('/api/'+path,{data,method:data?'POST':'GET'})
  assert(res.ok(),path+' HTTP '+res.status())
  return res.json()
}
const btn=(root,name)=>root.getByRole('button',{name,exact:true})
const dialog=page.getByRole('dialog',{name:'大纲思维导图'})
const level=dialog.getByRole('combobox',{name:'展开层级'})
async function exportSize() {
  const [download]=await Promise.all([page.waitForEvent('download'),btn(dialog,'导出 PNG').click()])
  if(process.env.MAP_CAPTURE) await download.saveAs(process.env.MAP_CAPTURE+'-sample.png')
  assert.match(download.suggestedFilename(),/-思维导图\.png$/)
  const chunks=[]
  for await (const chunk of await download.createReadStream()) chunks.push(chunk)
  const png=Buffer.concat(chunks)
  assert.equal(png.subarray(0,8).toString('hex'),'89504e470d0a1a0a')
  return {width:png.readUInt32BE(16),height:png.readUInt32BE(20)}
}
async function open() {
  await btn(page,'更多操作').click()
  await btn(page.locator('.ws-more'),'大纲思维导图').click()
  await dialog.waitFor()
}
let id
try {
  await api('login',{username,password})
  const heading=(level,text)=>({type:'heading',attrs:{level},content:[{type:'text',text}]})
  const body=Array.from({length:20},()=>({type:'paragraph',content:[{type:'text',text:'图文结构测试'}]}))
  id=(await api('pages',{title:'春日山行计划',doc:{type:'doc',content:[
    heading(1,'出行准备'),heading(2,'清单'),heading(3,'证件'),heading(2,'交通'),...body,
    heading(1,'景点'),heading(2,'清单'),heading(2,'路线'),heading(1,'返程'),...body,
  ]}})).id
  const before=await api('pages/'+id)
  const second=before.doc.content.filter(n=>n.type==='heading' && n.content[0].text==='清单')[1].attrs.id
  await page.goto('/p/'+id)
  await page.locator('.editor-prose').waitFor()
  await page.locator('.ws-document').evaluate(el=>el.scrollTop=265)
  await open()
  assert.equal(await dialog.locator('.map-jump').count(),8)
  await btn(dialog,'折叠「出行准备」').click()
  assert.equal(await dialog.locator('.map-jump').count(),5)
  assert.equal(await level.inputValue(),'')
  await level.selectOption('2')
  assert.equal(await dialog.locator('.map-jump').count(),7)
  await btn(dialog,'松青配色').click()
  assert.equal(await btn(dialog,'松青配色').getAttribute('aria-pressed'),'true')
  const folded=await exportSize()
  await btn(dialog,'全部展开').click()
  await btn(dialog,'放大').click()
  await btn(dialog,'110%').waitFor()
  const full=await exportSize()
  assert.ok(full.width>folded.width && full.width>page.viewportSize().width)
  if(process.env.MAP_CAPTURE) await dialog.screenshot({path:process.env.MAP_CAPTURE+'-desktop.png'})
  await page.keyboard.press('Escape')
  await dialog.waitFor({state:'hidden'})
  assert.equal(await page.locator('.ws-document').evaluate(el=>el.scrollTop),265)
  await open()
  await dialog.locator('[data-target="'+second+'"]').click()
  await page.waitForFunction(id=>location.hash==='#b-'+id,second)
  await page.setViewportSize({width:375,height:790})
  await open()
  await dialog.locator('.map-list').waitFor()
  assert.equal(await dialog.locator('.map-jump').count(),8)
  assert.deepEqual(await exportSize(),full)
  if(process.env.MAP_CAPTURE) await dialog.screenshot({path:process.env.MAP_CAPTURE+'-mobile.png'})
  await btn(dialog,'导图').click()
  assert.equal(await dialog.evaluate(el=>el.scrollWidth>el.clientWidth),false)
  await btn(dialog,'放大').click()
  await btn(dialog,'居中').click()
  const board=dialog.locator('.map-viewport')
  assert.ok(await board.evaluate(el=>el.scrollLeft>0 && Math.abs(el.scrollWidth-el.clientWidth-2*el.scrollLeft)<=1))
  await page.keyboard.press('0')
  await btn(dialog,'100%').waitFor()
  assert.equal(await board.evaluate(el=>el.scrollLeft),0)
  await btn(dialog,'关闭思维导图').click()
  const after=await api('pages/'+id)
  assert.deepEqual(after.doc,before.doc)
  assert.equal(after.version,before.version)
  assert.deepEqual(errors,[])
  console.log('PASS 导图层级、配色、高清 PNG、居中复位、定位同名章节、移动端文字大纲，阅读位置和正文版本保持不变')
} finally {
  if(id) await page.request.delete('/api/pages/'+id)
  await browser.close()
}
