// Run on a disposable installation with the live service enabled.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chromium } from 'playwright-core'

const { E2E_ORIGIN: baseURL, E2E_USER: username, E2E_PASSWORD: password } = process.env
assert(baseURL && username && password)
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
  args: ['--no-sandbox','--disable-dev-shm-usage'],
})
const options = { baseURL, viewport:{width:1400,height:950}, serviceWorkers:'block' }
const page = await browser.newPage(options), guest = await browser.newPage(options)
const errors = []
for (const tab of [page,guest]) {
  tab.setDefaultTimeout(12000)
  tab.on('pageerror',error => { errors.push(error.message); console.error(error.message) })
}
const api = async (path, data, method = data ? 'POST' : 'GET') => {
  const res = await page.request.fetch('/api/' + path, { method,data })
  assert(res.ok(), path + ' HTTP ' + res.status())
  return res.json()
}
const button = (name, root = page) => root.getByRole('button',{name, exact:true})
const body = tab => tab.locator('.editor-prose[contenteditable=true]').first()
const p = text => ({type:'paragraph',content:text ? [{type:'text',text}] : []})
const name = randomUUID().slice(0,8)
const create = async (title,...content) => (await api('pages',{title:title + name, doc:{type:'doc',content}})).id
const modal=page.getByRole('dialog',{name:'插入脚注'})
const add=async (index,text)=>{
  const root=body(page)
  const before=await root.locator('.tf-note-ref').count()
  await root.locator(':scope > p').nth(index).click()
  await page.keyboard.press('End')
  await page.keyboard.insertText(' /footnote')
  await page.keyboard.press('Enter')
  await modal.waitFor()
  if (text) await modal.getByLabel('脚注内容').fill(text)
  else await modal.getByLabel('复用脚注').selectOption({index:1})
  await button('插入引用',modal).click()
  await root.locator('.tf-note-ref').nth(before).waitFor()
}
try {
  await api('login',{username,password})
  const main=await create('引用',p('甲'),p('乙'),p('丙'))
  const {token}=await api('pages/'+main+'/share',{mode:'write'},'PUT')
  await page.goto('/p/'+main)
  await guest.goto('/share#'+token)
  await body(page).waitFor()
  await body(guest).waitFor()
  await add(1,'第一本书')
  await add(2)
  await add(0,'第二本书')
  for (const tab of [page,guest]) {
    const root=body(tab)
    await root.locator('aside[data-footnote]').filter({hasText:'第二本书'}).waitFor()
    const refs=root.locator('.tf-note-ref')
    assert.deepEqual(await refs.allTextContents(),['[1]','[2]','[2]'])
    await refs.last().click()
    const back=button('返回引用 2',root)
    assert.equal(await back.evaluate(el=>el===document.activeElement),true)
    await back.click()
    assert.equal(await refs.last().evaluate(el=>el===document.activeElement),true)
  }
  assert(guest.url().endsWith('#'+token))
  await body(guest).locator('aside[data-footnote]').first().click()
  await guest.keyboard.press('End')
  await guest.keyboard.insertText('，第九章')
  await body(page).locator('aside[data-footnote]').filter({hasText:'第九章'}).waitFor()
  await page.reload()
  await body(page).locator('aside[data-footnote]').filter({hasText:'第九章'}).waitFor()
  assert.deepEqual(await body(page).locator('.tf-note-ref').allTextContents(),['[1]','[2]','[2]'])
  const paragraph=body(page).locator(':scope > p').first()
  await paragraph.click()
  await page.keyboard.press('End')
  await page.keyboard.insertText('续')
  assert.deepEqual(await paragraph.locator('a').allTextContents(),['※'])
  await page.keyboard.press('Backspace')
  await page.keyboard.press('Backspace')
  assert.deepEqual(await body(page).locator('.tf-note-ref').allTextContents(),['[1]','[1]'])
  await body(guest).locator('.tf-note-back:disabled').waitFor()
  assert.deepEqual(errors,[])
  console.log('PASS 新增、复用、前插重排、访客回到最后引用、实时修改与刷新')
} finally {
  await browser.close()
}
