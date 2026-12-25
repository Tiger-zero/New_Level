import assert from 'node:assert/strict'
import {chromium} from 'playwright-core'
import {randomUUID} from 'node:crypto'
const {E2E_ORIGIN:baseURL,E2E_USER:username,E2E_PASSWORD:password}=process.env
const b=await chromium.launch({executablePath:process.env.CHROMIUM_PATH||'/usr/bin/chromium',args:['--no-sandbox']})
const page=await b.newPage({baseURL,viewport:{width:390,height:815},isMobile:true,hasTouch:true,serviceWorkers:'block'})
const button=name=>page.getByRole('button',{name,exact:true})
page.setDefaultTimeout(9500)
const text='离线待办 '+randomUUID()
try{
  assert((await page.request.post('/api/login',{data:{username,password}})).ok())
  await page.goto('/')
  await button('＋ 记一笔').click()
  await button('待办').click()
  await page.context().setOffline(true)
  await page.getByLabel('速记内容').fill(text)
  await page.getByText(/仅存本机/).waitFor()
  await page.keyboard.press('Escape')
  await page.context().setOffline(false)
  await button('＋ 记一笔').click()
  assert.equal(await page.getByLabel('速记内容').inputValue(),text)
  await button('保存速记').click()
  await page.getByText(/已记入/).waitFor()
  const tasks=await (await page.request.get('/api/tasks')).json()
  assert.equal(tasks.filter(t=>t.text===text).length,1)
  await button('完成').click()
  console.log('PASS 手机速记断网保留草稿，恢复联网后仅追加一条真实待办')
}finally{await b.close()}
