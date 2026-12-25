// Run on a disposable account in Chromium with Noto Sans CJK SC installed.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {randomUUID} from 'node:crypto'
import {chromium} from 'playwright-core'

const {E2E_ORIGIN:baseURL,E2E_USER:username,E2E_PASSWORD:password}=process.env
assert(baseURL && username && password)
const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH||'/usr/bin/chromium',
  args:['--no-sandbox','--disable-dev-shm-usage']})
const context=await browser.newContext({baseURL})
const page=await context.newPage()
page.setDefaultTimeout(12000)
const errors=[], assets=[], saves=[]
page.on('pageerror',e=>errors.push(e.message))
context.on('request',req=>{
  const url=new URL(req.url())
  if (url.origin!==new URL(baseURL).origin) errors.push(url.origin)
  if (url.pathname.includes('/assets/ocr/')) assets.push(url.pathname)
  if (req.method()==='PUT' && url.pathname.endsWith('/text')) saves.push(req.postDataJSON().text)
})
const api=async(path,data)=>{
  const r=await context.request.fetch('/api/'+path,{method:data?'POST':'GET',data})
  assert(r.ok(),path+' HTTP '+r.status())
  return r.json()
}
const dialog=page.getByRole('dialog',{name:'图片预览'})
const panel=dialog.getByRole('region',{name:'图片文字'})
const btn=name=>dialog.getByRole('button',{name,exact:true})
const field=panel.getByRole('textbox')
let id,sampler
try {
  await api('login',{username,password})
  const image=await page.evaluate(()=>{
    const canvas=document.createElement('canvas')
    canvas.width=1200
    canvas.height=300
    const ctx=canvas.getContext('2d')
    ctx.fillStyle='white'
    ctx.fillRect(0,0,1200,300)
    ctx.fillStyle='black'
    ctx.font='62px "Noto Sans CJK SC", sans-serif'
    ctx.fillText('系统错误',50,105)
    ctx.font='62px Arial, sans-serif'
    ctx.fillText('NAS ERROR 87235',50,215)
    return canvas.toDataURL().split(',')[1]
  })
  const file=await context.request.post('/api/assets',{multipart:{file:{
    name:'截图.png',mimeType:'image/png',buffer:Buffer.from(image,'base64'),
  }}})
  assert(file.ok())
  const {id:assetId}=await file.json()
  const path='assets/'+assetId+'/text'
  id=(await api('pages',{title:'截图 '+randomUUID().slice(0,6),doc:{type:'doc',content:[
    {type:'image',attrs:{src:'/api/assets/'+assetId,assetId,alt:'错误截图'}},
    {type:'paragraph'},
  ]}})).id
  const before=await api('pages/'+id)
  const indexed=async()=> (await api('search?q=872350')).some(hit=>
    hit.pageId===id && hit.blockId===before.doc.content[0].attrs.id && hit.text.includes('图片文字'))
  await page.goto('/p/'+id)
  await page.locator('.editor-prose').getByAltText('错误截图').dblclick()
  await dialog.waitFor()
  assert.deepEqual(assets,[],'查看图片时不预下载 OCR 模型')
  await btn('识别文字').click()
  await btn('取消识别').click()
  await panel.getByText(/已取消识别/).waitFor()
  assert.deepEqual(saves,[])
  if(process.env.OCR_PROFILE && process.platform==='linux') {
    const cdp=await browser.newBrowserCDPSession()
    const {processInfo}=await cdp.send('SystemInfo.getProcessInfo')
    const rss=()=>processInfo.reduce((sum,{id,type})=>{
      if(type!=='renderer') return sum
      try {return sum+Number(readFileSync('/proc/'+id+'/status','utf8').match(/VmRSS:\s*(\d+)/)[1])}
      catch {return sum}
    },0)
    const baseline=rss()
    let peak=baseline
    sampler=setInterval(()=>{peak=Math.max(peak,rss())},25)
    sampler.report=()=>console.log('Chromium renderer RSS increase ≈ '+Math.round((peak-baseline)/1024)+' MiB')
  }
  await btn('重新识别').click()
  await panel.getByText(/识别完成|识别失败|未识别/).waitFor({timeout:60000})
  sampler?.report()
  clearInterval(sampler)
  const result=(await field.inputValue()).replace(/\s/g,'')
  // OCR may substitute a similar glyph. Require both languages and the complete numeric error code.
  assert.match(result,/系统.+误/)
  assert.match(result,/NASERROR87235/i)
  assert.deepEqual(saves,[])
  assert.equal((await api(path)).text,'')
  assert(assets.some(s=>s.includes('chi_sim.')) && assets.some(s=>s.includes('eng.')))
  if(process.env.OCR_CAPTURE) await page.screenshot({path:process.env.OCR_CAPTURE+'-desktop.png'})
  await field.fill('系统 87235 + 0 = 87235')
  await field.press('End')
  await field.press('0')
  await btn('保存文字').click()
  await panel.getByText(/已保存，可以在工作区搜索/).waitFor()
  assert.deepEqual(saves,['系统 87235 + 0 = 872350'])
  assert.equal((await api(path)).text,saves[0])
  assert.equal(await indexed(),true)
  await page.keyboard.press('Escape')
  await panel.waitFor({state:'hidden'})
  await page.setViewportSize({width:375,height:790})
  await btn('识别文字').click()
  await panel.getByText(/已读取保存的文字/).waitFor()
  assert.equal(await field.inputValue(),saves[0])
  if(process.env.OCR_CAPTURE) await page.screenshot({path:process.env.OCR_CAPTURE+'-mobile.png'})
  assert.equal(await panel.evaluate(el=>el.scrollWidth>el.clientWidth),false)
  await field.fill('')
  await btn('清除文字').click()
  await panel.getByText(/已清除/).waitFor()
  assert.equal((await api(path)).text,'')
  assert.equal(await indexed(),false)
  const after=await api('pages/'+id)
  assert.deepEqual(after.doc,before.doc)
  assert.equal(after.version,before.version)
  assert.deepEqual(errors,[])
  console.log('PASS 本地按需识别简体中文、英文和数字，支持取消、校对、保存、读取与清除，正文不变')
} finally {
  clearInterval(sampler)
  if(id) await context.request.delete('/api/pages/'+id)
  await browser.close()
}
