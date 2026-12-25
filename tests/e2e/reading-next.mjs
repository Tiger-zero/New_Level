// Run against the production application on a disposable owner account.
import assert from 'node:assert/strict'
import {chromium} from 'playwright-core'
import {randomUUID} from 'node:crypto'
function pdf(){
  const drawing='0 0 1 rg 20 30 60 40 re f\n'
  const objects=[
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Resources <<>> /Contents 4 0 R >>',
    '<< /Length '+drawing.length+' >>\nstream\n'+drawing+'endstream',
  ]
  let body='%PDF-1.4\n',xref='xref\n0 5\n0000000000 65535 f \n'
  for(const [i,text] of objects.entries()){
    xref+=String(body.length).padStart(10,'0')+' 00000 n \n'
    body+=(i+1)+' 0 obj\n'+text+'\nendobj\n'
  }
  return Buffer.from(body+xref+'trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n'+body.length+'\n%%EOF\n')
}
const {E2E_ORIGIN:baseURL,E2E_USER:username,E2E_PASSWORD:password}=process.env
const b=await chromium.launch({executablePath:process.env.CHROMIUM_PATH||'/usr/bin/chromium',args:['--no-sandbox']})
const page=await b.newPage({baseURL,viewport:{width:1510,height:910},serviceWorkers:'block'})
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
  const third=await api('pages',{title:'手册'+suffix,doc:doc(p('参考页第二步'))})
  const other=await api('pages',{title:'方案'+suffix,doc:doc(p('下一步','/p/'+third.id))})
  const txt=await upload('笔记.txt','text/plain',Buffer.from('纯文字<script>throw 1</script>'))
  const file=await upload('测试.pdf','application/pdf',pdf())
  const main=await api('pages',{title:'报告'+suffix,doc:doc(p('旧命令'),txt,file)})
  await api('pages/'+main.id+'/content',{baseVersion:1,baseInstanceId:main.instanceId,key:randomUUID(),doc:doc(p('新命令'),txt,file)},'PUT')
  await page.goto('/p/'+main.id)
  await editor.waitFor()
  await button('更多操作').click()
  await button('工作区设置').click()
  await page.getByLabel('仅本页设置宽度和字号').check()
  await page.getByLabel('正文字号').selectOption('large')
  await page.keyboard.press('Escape')
  await page.locator('.ws-page-link').filter({hasText:'方案'+suffix}).click({modifiers:['Alt']})
  await side.getByText('下一步').click()
  await side.getByText('参考页第二步').waitFor()
  await button('← 后退').click()
  await side.getByText('下一步').waitFor()
  await button('关闭参考页').click()
  await button('更多操作').click()
  await button('重开参考页').click()
  await button('左右互换').click()
  await editor.getByText('下一步').waitFor()
  await side.getByText('新命令').waitFor()
  assert.equal(await page.locator('.ws-app').getAttribute('data-type-size'),'normal')
  await button('左右互换').click()
  await editor.getByText('新命令').waitFor()
  assert.equal(await page.locator('.ws-app').getAttribute('data-type-size'),'large')
  await button('关闭参考页').click()
  console.log('PASS 右侧参考后退、重开、互换保留本页布局')
  await editor.getByText('笔记.txt').click()
  await side.getByText('纯文字<script>throw 1</script>').waitFor()
  await button('关闭参考页').click()
  await editor.getByText('测试.pdf').click()
  await side.locator('canvas').waitFor()
  await page.waitForFunction(()=>document.querySelector('.tf-file canvas')?.getContext('2d').getImageData(100,100,1,1).data[2]===255)
  await button('关闭参考页').click()
  console.log('PASS 文件预览按纯文字和本地 PDF 画布渲染')
  await editor.getByText('新命令').click()
  await button('版本历史').click()
  await page.getByRole('button',{name:/^v1 /}).click()
  await page.getByText('找回单个内容块').click()
  await button('在当前块后插入副本').click()
  await editor.getByText('旧命令').waitFor()
  await editor.getByText('新命令').waitFor()
  await page.keyboard.press('Control+z')
  await editor.getByText('旧命令').waitFor({state:'hidden'})
  await editor.getByText('新命令').waitFor()
  assert.deepEqual(errors,[])
  console.log('PASS 旧段落可单独插回、撤销，新内容保留')
}finally{await b.close()}
