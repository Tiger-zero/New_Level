// Run once per cache state against the same test Compose project, with the app kept running.
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium, request } from 'playwright-core'
import assert from 'node:assert/strict'

const phase=process.argv[2]
if (!['default','enabled','stopped','reconnected'].includes(phase)) throw Error('Expected cache phase')
const baseURL=process.env.E2E_ORIGIN || 'http://127.0.0.1:8080'
const api=await request.newContext({baseURL,extraHTTPHeaders:{origin:baseURL}})
async function json(res){assert(res.ok(),res.status()+' '+(await res.text()).slice(0,120));return res.json()}
await json(await api.post('/api/login',{data:{username:process.env.E2E_USER,password:process.env.E2E_PASSWORD}}))
const heading=randomUUID(), marker='缓存模式 '+phase
const doc={type:'doc',content:[
  {type:'heading',attrs:{id:randomUUID(),level:2},content:[{type:'text',text:'准备工作'}]},
  {type:'paragraph',attrs:{id:randomUUID()},content:[{type:'text',text:'检查清单。'.repeat(50)}]},
  {type:'heading',attrs:{id:heading,level:2},content:[{type:'text',text:'电控盒安装'}]},
  {type:'paragraph',attrs:{id:randomUUID()},content:[{type:'text',text:'章节正文'}]}]}
const {id}=await json(await api.post('/api/pages',{data:{title:marker,doc}}))
const browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_PATH||'/usr/bin/chromium',args:['--no-sandbox','--disable-dev-shm-usage']})
try {
  const tab=await browser.newPage({baseURL,storageState:await api.storageState()})
  await tab.goto('/p/'+id)
  const chapter=tab.locator('.tiptap [data-id="'+heading+'"]')
  await chapter.waitFor()
  await tab.locator('[data-outline-id="'+heading+'"] .editor-outline-link').click()
  assert(await chapter.evaluate(el=>{const r=el.getBoundingClientRect();return r.top>=0&&r.top<innerHeight}))
  await tab.locator('.tiptap > p').last().click()
  await tab.keyboard.press('End');await tab.keyboard.insertText(marker)
  let updated=false
  for(let i=0;i<75;i++) {
    const v=await json(await api.get('/api/pages/'+id))
    if(v.version>1 && JSON.stringify(v.doc).includes(marker)){updated=true;break}
    await new Promise(resolve=>setTimeout(resolve,200))
  }
  assert(updated,'Server did not commit changed text')
  await tab.reload();await tab.locator('.tiptap').getByText(marker,{exact:false}).waitFor()
  const page=await json(await api.get('/api/pages/'+id))
  assert(page.outline.some(h=>h.id===heading));assert.equal(page.version,2)
  const output=process.env.E2E_OUTPUT || '/tmp/longdoc-e2e'
  await mkdir(output,{recursive:true})
  const report={phase,id,version:page.version,outline:heading,cacheKey:'outline:v1:'+id+':'+page.version}
  console.log(report);await writeFile(join(output,'cache-'+phase+'.json'),JSON.stringify(report,null,2))
} finally {await api.dispose();await browser.close()}
