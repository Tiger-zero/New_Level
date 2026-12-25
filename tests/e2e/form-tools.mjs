// Disposable site. Exercises paragraph counts, grant-scoped discussion,
// typed form validation and private owner statistics on the real UI.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chromium } from 'playwright-core'

const { E2E_ORIGIN: baseURL, E2E_USER: username, E2E_PASSWORD: password } = process.env
assert(baseURL && username && password)
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', args:['--no-sandbox','--disable-dev-shm-usage'],
})
const owner = await browser.newPage({baseURL,serviceWorkers:'block'})
const phone = await browser.newPage({baseURL,serviceWorkers:'block',isMobile:true,hasTouch:true,viewport:{width:390,height:844}})
const errors=[]
for (const p of [owner,phone]) {
  p.setDefaultTimeout(10000)
  p.on('pageerror',e=>errors.push(e.message))
}
const api = async (path,data,method=data?'POST':'GET')=>{
  const r=await owner.request.fetch('/api/'+path,{method,data})
  assert(r.ok(),path+' HTTP '+r.status())
  return r.json()
}
const button=(p,name)=>p.getByRole('button',{name,exact:true})
const panel=owner.getByRole('dialog',{name:'分享与协作'})
const tab=name=>button(panel.getByRole('group',{name:'协作功能'}),name).click()
const bubble=p=>p.getByRole('button',{name:/本段有 1 条未解决评论 · 同一段/})
const paragraph=text=>({type:'paragraph',content:[{type:'text',text}]})
let path
try {
  await api('login',{username,password})
  const {id}=await api('pages',{title:'春游 '+randomUUID().slice(0,6),doc:{type:'doc',content:[paragraph('同一段'),paragraph('另一段')]}})
  path='pages/'+id
  const {token}=await api(path+'/share',{mode:'write'},'PUT')
  const {doc}=await api(path)
  for (const [i,block] of doc.content.entries()) {
    const result=await phone.request.post('/api/share/comments',{
      headers:{Authorization:'Bearer '+token},
      data:{key:randomUUID(),body:i?'另一条讨论':'还有余票吗？',quote:block.content[0].text,blockId:block.attrs.id},
    })
    assert(result.ok())
  }
  await owner.goto('/p/'+id)
  await bubble(owner).click()
  await panel.getByText('还有余票吗？',{exact:true}).waitFor()
  assert.equal(await panel.getByText('另一条讨论').count(),0)
  await button(panel,'查看全部讨论').click()
  await panel.getByText('另一条讨论',{exact:true}).waitFor()
  await tab('表单')
  await panel.getByLabel('表单问题').fill('场次\n人数\n参加日期\n备注')
  await panel.getByText('设置题型和选填').click()
  await panel.getByLabel('场次的题型').selectOption('single')
  await panel.getByLabel('场次的选项').fill('上午场\n下午场')
  await panel.getByLabel('人数的题型').selectOption('number')
  await panel.getByLabel('参加日期的题型').selectOption('date')
  await panel.getByLabel('备注设为选填').check()
  await button(panel,'保存表单').click()
  await panel.getByText('表单已保存。').waitFor()
  await tab('分享链接')
  await button(panel,'访客预览').click()
  const preview=owner.getByRole('dialog',{name:'访客预览'})
  await preview.getByLabel('场次',{exact:true}).waitFor()
  assert(await preview.getByLabel('场次',{exact:true}).isDisabled())
  await button(preview,'返回分享设置').click()
  phone.on('request',r=>{
    const path=new URL(r.url()).pathname
    if(path.startsWith('/api/') && !path.startsWith('/api/share')) errors.push('guest used owner route '+path)
  })
  await phone.goto('/share#'+token)
  await bubble(phone).click()
  const discussion=phone.getByRole('dialog',{name:'讨论'})
  await discussion.getByText('还有余票吗？',{exact:true}).waitFor()
  assert.equal(await discussion.getByText('另一条讨论').count(),0)
  await button(discussion,'关闭').click()
  await button(phone,'填写表单').click()
  await phone.getByLabel('场次',{exact:true}).selectOption('下午场')
  await phone.getByLabel('人数',{exact:true}).fill('5')
  await phone.getByLabel('参加日期',{exact:true}).fill('2028-03-01')
  assert.equal(await phone.getByLabel('备注',{exact:true}).getAttribute('required'),null)
  await button(phone,'提交表单').click()
  await phone.getByText(/已提交，只有页面所有者/).waitFor()
  assert.equal(await phone.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false)
  await tab('收件箱')
  await panel.getByText('逐题统计').click()
  await panel.getByText('下午场 · 1 份',{exact:true}).waitFor()
  await panel.getByText('上午场 · 0 份',{exact:true}).waitFor()
  await panel.getByText(/合计 5/).waitFor()
  await panel.getByText('0 份有效填写',{exact:true}).waitFor()
  assert.deepEqual(errors,[])
  assert.equal((await api(path)).version,1)
  console.log('PASS 段落气泡按原段过滤，手机访客可提交单选、数字、日期和选填题，作者查看逐题结果')
} catch (e) {
  throw new Error(String(e.stack || e).replace(/[A-Za-z0-9_-]{43,}/g,'[redacted]'))
} finally {
  if(path) await api(path,undefined,'DELETE')
  await browser.close()
}
