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
const dialog=tab.getByRole('dialog')
const editor=tab.locator('.ws-document .editor-paper .editor-prose')
const key=randomUUID().slice(0,8), title='巡检'+key
const api=async (path,data)=>{
  const res=await tab.request.fetch('/api/'+path,{method:data?'POST':'GET',data})
  assert(res.ok(),path+': '+res.status())
  return res.json()
}
const p=(text,marks=[])=>({type:'paragraph',content:text?[{type:'text',text,marks}]:[]})
const select=async block=>{
  await block.click()
  await tab.keyboard.press('End')
  await tab.keyboard.press('Shift+Home')
}
const grip=btn('块操作与拖动')
const lines=editor.locator(':scope > p')
const [first,a,b,end]=[randomUUID(),randomUUID(),randomUUID(),randomUUID()]
const para=(id,text,marks=[])=>({...p(text,marks),attrs:{id}})
const range=async (start,stop)=>{
  await lines.nth(start).hover()
  await grip.click()
  await tab.keyboard.down('Shift')
  try {
    await lines.nth(stop).hover()
    await grip.click()
  } finally {
    await tab.keyboard.up('Shift')
  }
  await tab.getByRole('menuitem',{name:'复制 2 块'}).waitFor()
  assert.equal(await editor.locator('.editor-marked-block').count(),2)
}
const ids=()=>lines.evaluateAll(all=>all.map(n=>n.dataset.id))
let id
try {
  await api('login',{username,password})
  id=(await api('pages',{title,doc:{type:'doc',content:[
    para(first,'起点'), para(a,'检查链接',[{type:'link',attrs:{href:'#b-'+b}},{type:'bold'}]), para(b,'磁盘'), para(end,'终点'),
  ]}})).id
  await tab.goto('/p/'+id)
  await lines.nth(3).waitFor()
  await range(1,2)
  await tab.getByRole('menuitem',{name:'复制 2 块'}).click()
  const after=await ids()
  assert.equal(new Set(after).size,6)
  assert.equal(await lines.nth(3).locator('a').getAttribute('href'),'#b-'+after[4])
  assert.equal(await lines.nth(1).locator('a').getAttribute('href'),'#b-'+b)
  await tab.keyboard.press('Control+z')
  assert.deepEqual(await ids(),[first,a,b,end])
  await range(2,1)
  await tab.getByRole('menuitem',{name:'下移 2 块'}).click()
  assert.deepEqual(await ids(),[first,end,a,b])
  await tab.keyboard.press('Control+z')
  assert.deepEqual(await ids(),[first,a,b,end])
  await range(1,2)
  await grip.dragTo(lines.first(),{targetPosition:{x:12,y:2}})
  assert.deepEqual(await ids(),[a,b,first,end])
  await tab.keyboard.press('Control+z')
  assert.deepEqual(await ids(),[first,a,b,end])
  console.log('PASS 连选和反向多选，批量复制重建内部链接，上下移动与拖动均可一次撤销')
  const link=lines.nth(1)
  await select(link)
  await btn('选择高亮颜色').click()
  await btn('高亮 · 蓝色').click()
  await link.locator('mark[data-ink=blue]').waitFor()
  await btn('清除高亮').click()
  assert.equal(await link.locator('mark').count(),0)
  assert.equal(await link.locator('strong').innerText(),'检查链接')
  assert.equal(await link.locator('a').getAttribute('href'),'#b-'+b)
  await select(lines.nth(2))
  await btn('选区高亮').click()
  await lines.nth(2).locator('mark[data-ink=blue]').waitFor()
  for(let attempt=0;attempt<40;attempt++){
    if ((await api('pages/'+id)).doc.content[2].content[0].marks?.some(m=>m.type==='highlight')) break
    await tab.waitForTimeout(150)
  }
  assert.ok((await api('pages/'+id)).doc.content[2].content[0].marks.some(m=>m.type==='highlight'))
  await tab.reload()
  await lines.nth(2).locator('mark[data-ink=blue]').waitFor()
  await select(lines.first())
  await btn('选区高亮').click()
  await lines.first().locator('mark[data-ink=blue]').waitFor()
  assert.deepEqual(errors,[])
  console.log('PASS 高亮持久化、按账号记住最近用色、清除时保留链接和粗体')
} finally {
  if(id) await tab.request.delete('/api/pages/'+id)
  await browser.close()
}
