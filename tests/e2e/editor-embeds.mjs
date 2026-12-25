// Run against a disposable workspace with the production frontend.
import {chromium} from 'playwright-core'
import {randomUUID} from 'node:crypto'
import assert from 'node:assert/strict'

const {E2E_ORIGIN:baseURL,E2E_USER:username,E2E_PASSWORD:password}=process.env
assert(baseURL && username && password)
const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH||'/usr/bin/chromium',args:['--no-sandbox']})
const tab=await browser.newPage({baseURL,serviceWorkers:'block',viewport:{width:1360,height:860}})
const errors=[]
tab.on('pageerror',e=>errors.push(e.message))
tab.setDefaultTimeout(12000)
const btn=(name,root=tab)=>root.getByRole('button',{name,exact:true})
const editor=tab.locator('.ws-document .editor-paper .editor-prose')
const title='资料'+randomUUID().slice(0,8)
const api=async (path,data,method=data?'POST':'GET')=>{
  const res=await tab.request.fetch('/api/'+path,{method,data})
  assert(res.ok(),path+': '+res.status())
  return res.json()
}
const p=(text,id=randomUUID())=>({type:'paragraph',attrs:{id},content:text?[{type:'text',text}]:[]})
const ids=[]
const create=async (title,...content)=>{
  const page=await api('pages',{title,doc:{type:'doc',content}})
  ids.push(page.id)
  return page.id
}
const guest=await browser.newPage({baseURL,serviceWorkers:'block'})
guest.on('request',request=>{ if (request.url().endsWith('/excerpt')) errors.push('访客请求了原文') })
try {
  await api('login',{username,password})
  const query=randomUUID().slice(0,8)
  const block=randomUUID()
  const phrase=query+' 保密正文 <b>原样显示</b>'
  const source=await create(title,p(phrase,block))
  const target=await create('汇总',p('当前页面'+query),p())
  await tab.goto('/p/'+target)
  await editor.locator(':scope>p').last().click()
  await tab.keyboard.insertText('/embed')
  await tab.getByRole('option',{name:'嵌入原文'}).waitFor()
  await tab.keyboard.press('Enter')
  const menu=tab.getByRole('listbox',{name:'嵌入原文'})
  await menu.waitFor()
  await tab.keyboard.insertText(query)
  await menu.getByRole('option',{selected:true}).waitFor()
  assert.equal(await menu.getByRole('option').count(),1)
  await tab.keyboard.press('Enter')
  const excerpt=editor.getByRole('group',{name:'只读原文'})
  await excerpt.getByText(phrase).waitFor()
  assert.equal(await excerpt.locator('b').count(),0)
  await tab.keyboard.press('Control+z')
  await excerpt.waitFor({state:'detached'})
  await editor.locator(':scope>p').last().click()
  await tab.keyboard.press('End')
  await tab.keyboard.press('Shift+Home')
  await tab.keyboard.insertText('{{'+query)
  await menu.getByRole('option',{selected:true}).waitFor()
  await tab.keyboard.press('Enter')
  await excerpt.getByText(phrase).waitFor()
  for (let i=0;i<50;i++) {
    if (JSON.stringify((await api('pages/'+target)).doc).includes('#b-'+block)) break
    await tab.waitForTimeout(100)
  }
  const saved=JSON.stringify((await api('pages/'+target)).doc)
  assert(saved.includes('嵌入原文') && saved.includes('#b-'+block))
  assert(!saved.includes(title) && !saved.includes('保密正文'))
  const {token}=await api('pages/'+target+'/share',{mode:'read'},'PUT')
  await guest.goto('/share#'+token)
  await guest.locator('.editor-prose').getByText('嵌入原文').waitFor()
  assert.equal(await guest.getByText(/保密正文/).count(),0)
  assert.equal(await guest.getByRole('group',{name:'只读原文'}).count(),0)
  console.log('PASS 搜索排除当前页面、正文仅保存链接、访客不请求来源，原文作为纯文本显示')
  const snapshot=await api('pages/'+source)
  const text='更新内容'+query
  await api('pages/'+source+'/content',{key:randomUUID(),baseInstanceId:snapshot.instanceId,baseVersion:snapshot.version,
      doc:{type:'doc',content:[p(text,block)]}},'PUT')
  await btn('刷新原文',excerpt).click()
  await excerpt.getByText(text).waitFor()
  await tab.reload()
  await excerpt.getByText(text).waitFor()
  await btn('查看原文',excerpt).click()
  await tab.waitForURL('**/p/'+source+'#b-'+block)
  await tab.goto('/p/'+target)
  await excerpt.getByText(text).waitFor()
  await tab.request.delete('/api/pages/'+source)
  await btn('刷新原文',excerpt).click()
  await excerpt.getByText(/来源已移除/).waitFor()
  assert.equal(await excerpt.getByText(text).count(),0)
  assert.deepEqual(errors,[])
  console.log('PASS 重新打开或手动刷新可见更新，来源移除清除旧文字')
} finally {
  for (const id of ids) await tab.request.delete('/api/pages/'+id)
  await browser.close()
}
