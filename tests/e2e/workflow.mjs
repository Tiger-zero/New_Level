// Run only against a disposable test account; creates one manual and 30 uploaded assets per run.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'
import { unzipSync } from 'fflate'
import { performance } from 'node:perf_hooks'
import { chromium, request } from 'playwright-core'
import { createManual } from './manual.mjs'

const baseURL = process.env.E2E_ORIGIN || 'http://127.0.0.1:8923'
const username = process.env.E2E_USER, password = process.env.E2E_PASSWORD
if (!username || !password) throw Error('Set E2E_USER and E2E_PASSWORD to a disposable test account')
const output = process.env.E2E_OUTPUT || '/tmp/longdoc-e2e'
const pictures = process.env.E2E_SCREENSHOTS || join(output, 'screenshots')
await Promise.all([mkdir(output, {recursive:true}), mkdir(pictures, {recursive:true})])
const api = await request.newContext({baseURL, extraHTTPHeaders:{origin:baseURL}})
const runId = randomUUID(), results = []
const only = new Set((process.env.E2E_ONLY || '').split(',').filter(Boolean))
let failures = 0
async function test(name, action) {
  if (only.size && !only.has(name)) return
  try { const detail = await action(); results.push({name, passed:true, detail}); console.log('PASS', name, detail ?? '') }
  catch (error) { failures++; results.push({name, passed:false, error:String(error)}); console.error('FAIL', name, String(error))
    await context.setOffline(false).catch(()=>{})
    await page.goto(url).catch(()=>{})
    await ready(page).catch(()=>{})
  }
}
async function json(response) {
  assert(response.ok(), response.status() + ' ' + (await response.text()).slice(0,240))
  return response.json()
}
async function save(api, pageId, {version:baseVersion, instanceId:baseInstanceId}, doc, key = randomUUID()) {
  return api.put('/api/pages/' + pageId + '/content', {data:{baseVersion, baseInstanceId, key, doc}})
}
function stats(values) {
  const sorted = [...values].sort((a,b)=>a-b)
  const q = f => +sorted[Math.ceil(sorted.length * f)-1].toFixed(1)
  return {n:sorted.length,medianMs:q(.5),p95Ms:q(.95),maxMs:q(1)}
}
await json(await api.post('/api/login',{data:{username,password}}))
const manual = await createManual(runId, async (buffer, name) =>
  json(await api.post('/api/assets', {multipart:{file:{name,mimeType:'image/png',buffer}}})))
assert.equal(manual.characters, 50000)
assert.equal(manual.headings.length, 100)
assert.equal(new Set(manual.images.map(image=>image.hash)).size, 30)
const folder=await json(await api.post('/api/pages',{data:{title:'装配技术资料'}}))
const {id} = await json(await api.post('/api/pages',{data:{title:'风管机组装手册',parentId:folder.id,doc:manual.doc}}))
await json(await api.post('/api/pages',{data:{title:'零件清单',parentId:folder.id}}))
const current = () => api.get('/api/pages/' + id).then(json)
let saved = await current()
if (saved.doc.content.length < manual.doc.content.length) {
  await json(await save(api, id, saved, manual.doc))
  saved = await current()
}
const url = '/p/' + id, target = manual.headings[10].id
const browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH || '/usr/bin/chromium',
  headless:true,args:['--no-sandbox','--disable-dev-shm-usage']})
const storageState = await api.storageState()
const desktop = {viewport:{width:1440,height:900}, deviceScaleFactor:1, baseURL, storageState,locale:'zh-CN'}
const context = await browser.newContext(desktop)
const page = await context.newPage()
page.setDefaultTimeout(7000)
const editor = page.locator('.tiptap[contenteditable=true]')
const outline = h => page.locator('[data-outline-id="' + h + '"]')
const block = (tab, h) => tab.locator('.tiptap [data-id="' + h + '"]')
const ready = async tab => tab.locator('.tiptap h2').first().waitFor()
const shot = async (tab, name) => tab.screenshot({path:join(pictures,name+'.png'),animations:'disabled'})
async function pollPage(predicate, timeout = 12_000) {
  const end = Date.now() + timeout
  do { const value = await current(); if (predicate(value)) return value; await new Promise(r=>setTimeout(r,160)) }
  while (Date.now() < end)
  throw Error('Timed out waiting for expected committed page version')
}
async function endOfParagraph(tab = page, nth = 2) {
  const para = tab.locator('.tiptap > p').nth(nth)
  await para.click(); await tab.keyboard.press('End')
}
try {
  await page.goto(url); await ready(page)
  await test('desktop-screenshot', async () => { await editor.locator('img').first().evaluate(img=>img.decode()); await shot(page,'01-desktop'); return {headingCount:await editor.locator('h2,h3').count()} })
  await test('mobile-outline-screenshot', async () => {
    const mobile = await browser.newContext({...desktop, viewport:{width:390,height:844},isMobile:true,hasTouch:true})
    try {
      const tab = await mobile.newPage(); await tab.goto(url); await ready(tab)
      await tab.getByRole('button',{name:'显示大纲',exact:true}).click()
      await tab.locator('.editor-outline.is-open').waitFor()
      await shot(tab,'04-mobile-outline')
      await tab.getByRole('button',{name:'电控盒安装',exact:true}).last().click()
      await block(tab,target).waitFor({state:'visible'})
      const visible = await block(tab,target).evaluate(el=>{const r=el.getBoundingClientRect();return r.top>=0 && r.top<innerHeight})
      assert(visible)
      const toggle = tab.getByRole('button',{name:'显示大纲',exact:true})
      const bounds = await toggle.boundingBox()
      assert(bounds && bounds.y >= 0 && bounds.y + bounds.height <= (await tab.locator('.ws-document').boundingBox()).y,
        '手机大纲入口应在正文滚动区域上方')
      await toggle.tap()
      await tab.getByRole('button',{name:'收起大纲',exact:true}).tap()
    } finally { await mobile.close() }
  })
  await test('open-cold-warm', async () => {
    const cold=[],warm=[]
    for (let n=0;n<10;n++) {
      const fresh = await browser.newContext(desktop)
      try {
        const tab = await fresh.newPage()
        for (const samples of [cold,warm]) {
          const start=performance.now()
          await tab.goto(url,{waitUntil:'domcontentloaded'}); await ready(tab)
          await tab.locator('.tiptap img').first().evaluate(img=>img.decode())
          await tab.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
          samples.push(performance.now()-start)
        }
      } finally {await fresh.close()}
    }
    return {cold:stats(cold),warm:stats(warm)}
  })
  await test('outline-follows-document', async () => {
    // Scroll only the writing surface. Clicking the outline would put the
    // requested row in view automatically and could mask a missing follow.
    for (const index of [77, 3]) {
      const heading = manual.headings[index].id
      await block(page, heading).evaluate(el => el.scrollIntoView({block:'start', behavior:'instant'}))
      await page.waitForFunction(id => {
        const row = document.querySelector('.editor-outline-row.active')
        if (row?.dataset.outlineId !== id) return false
        const title = document.querySelector('.editor-outline-title').getBoundingClientRect()
        const list = row.parentElement.getBoundingClientRect()
        const rect = row.getBoundingClientRect()
        return title.top >= 0 && rect.top >= Math.max(list.top, title.bottom) - 1 &&
          rect.bottom <= Math.min(innerHeight, list.bottom) + 1
      }, heading)
      assert(await block(page, heading).evaluate(el => {
        const rect = el.getBoundingClientRect()
        return rect.top >= 0 && rect.bottom <= innerHeight
      }), '大纲跟随时不应把正文标题移出视口')
    }
  })
  await test('chapter-jumps',async()=>{
    const times=[]
    for(let n=0;n<100;n++) {
      const h=manual.headings[(n*37)%100].id
      // Skip Playwright's pointer-travel and trace an actual DOM click through the app handler.
      const elapsed=await page.evaluate(async id=>{
        const button=document.querySelector('[data-outline-id="'+id+'"] .editor-outline-link')
        if(!button) throw Error('Outline entry missing')
        const start=performance.now();button.click()
        for(let frame=0;frame<180;frame++){
          await new Promise(resolve=>requestAnimationFrame(resolve))
          const r=document.querySelector('.tiptap [data-id="'+id+'"]').getBoundingClientRect()
          if(r.top>=0 && r.top<innerHeight && r.bottom>0) return performance.now()-start
        }
        throw Error('Heading failed to enter the viewport '+id)
      },h)
      times.push(elapsed)
    }
    return stats(times)
  })
  const beforeMove = () => current().then(v=>v.doc.content.map(n=>({type:n.type,id:n.attrs?.id,src:n.attrs?.src})))
  await test('chapter-move-and-undo',async()=>{
    const old = await beforeMove(), start=old.findIndex(n=>n.id===target)
    const end=old.findIndex(n=>n.id===manual.headings[20].id)
    assert(start>=0 && end>start)
    const group=old.slice(start,end), images=group.filter(n=>n.type==='image').map(n=>n.src)
    assert(images.length>0 && group.some(n=>n.type==='table'))
    await outline(target).hover()
    await outline(target).getByRole('button',{name:'移动整章',exact:true}).click()
    const dialog=page.getByRole('dialog',{name:'移动整章'})
    const select=dialog.getByLabel('目标章节')
    await select.selectOption(manual.headings[20].id)
    const positions = await dialog.getByLabel('放置位置').locator('option').allTextContents()
    const after=positions.find(s=>s.includes('后'))
    assert(after);await dialog.getByLabel('放置位置').selectOption({label:after})
    await shot(page,'03-chapter-move')
    await dialog.getByRole('button',{name:'确认移动'}).click()
    await pollPage(v=>v.doc.content.findIndex(n=>n.attrs?.id===target)>start)
    const moved=await beforeMove(); const pos=moved.findIndex(n=>n.id===target)
    assert.deepEqual(moved.slice(pos,pos+group.length),group)
    assert.deepEqual(moved.filter(n=>!group.some(g=>g.id===n.id)),old.filter(n=>!group.some(g=>g.id===n.id)))
    const bookmark=await context.newPage();await bookmark.goto(url+'#b-'+target);await ready(bookmark)
    await bookmark.waitForFunction(id=>{const r=document.querySelector('.tiptap [data-id="'+id+'"]')?.getBoundingClientRect();return r&&r.top>=0&&r.top<innerHeight},target)
    await bookmark.close()
    await page.getByRole('button',{name:'撤销',exact:true}).click()
    await pollPage(v=>v.doc.content.findIndex(n=>n.attrs?.id===target)===start)
    assert.deepEqual(await beforeMove(),old)
    return {chapterId:target,nodes:group.length,images,before:start,after:pos,orderedBlockIds:group.map(n=>n.id)}
  })
  await test('slash-menu-screenshot-and-composition',async()=>{
    await page.locator('.tiptap > p').first().click()
    await page.evaluate(()=>{const p=document.querySelector('.tiptap > p');const r=new Range();r.selectNodeContents(p);r.collapse(false);const s=getSelection();s.removeAllRanges();s.addRange(r);document.dispatchEvent(new Event('selectionchange'))})
    await page.keyboard.press('Enter');await page.keyboard.insertText('/')
    await page.getByRole('listbox',{name:'插入内容块'}).waitFor(); await shot(page,'02-slash-menu')
    await page.keyboard.press('Escape'); await page.keyboard.press('Backspace')
    const cdp=await context.newCDPSession(page)
    await cdp.send('Input.imeSetComposition',{text:'zhong',selectionStart:5,selectionEnd:5})
    await page.keyboard.press('ArrowDown')
    await cdp.send('Input.insertText',{text:'中文组合测试'})
    assert.equal(await editor.getByText('中文组合测试',{exact:true}).count(),1)
    assert.equal(await page.getByRole('listbox',{name:'插入内容块'}).count(),0)
    await cdp.detach()
  })
  await test('focus-and-input-after-jump',async()=>{
    const toggle=page.getByRole('button',{name:'切换页面树'})
    await toggle.click()
    await outline(target).locator('.editor-outline-link').click()
    const focused=await page.evaluate(()=>!!document.activeElement?.closest('.tiptap'))
    assert(focused,'Jump did not focus writing surface')
    await page.keyboard.press('End');await page.keyboard.insertText('续写验证')
    assert((await block(page,target).textContent()).endsWith('续写验证'), '续写应落在跳转到的章节标题')
    await page.getByRole('button',{name:'收起大纲',exact:true}).click()
    await page.getByRole('button',{name:'显示大纲',exact:true}).click()
    assert(await editor.evaluate(el => el === document.activeElement), '开关大纲后应保留写作焦点')
    assert(await block(page,target).evaluate(el => el.getBoundingClientRect().bottom > 0 && el.getBoundingClientRect().top < innerHeight),
      '开关大纲后应保留阅读位置')
    await page.getByRole('button',{name:'收起大纲',exact:true}).click()
    await endOfParagraph(page)
    await page.keyboard.insertText('双栏收起继续写')
    await pollPage(v=>JSON.stringify(v.doc).includes('双栏收起继续写'))
    const snapshot = await pollPage(v=>JSON.stringify(v.doc).includes('续写验证'))
    assert(snapshot.outline.some(h=>h.id===target && h.text.endsWith('续写验证')))
    await toggle.click()
  })
  await test('input-latency',async()=>{
    await endOfParagraph(page,130)
    const samples=[]
    for(let i=0;i<80;i++) {
      await page.evaluate(()=>{
        window.__frameLatency=new Promise(resolve=>document.querySelector('.tiptap').addEventListener('input',()=>{
          const t=performance.now()
          requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(performance.now()-t)))
        },{once:true,capture:true}))
      })
      await page.keyboard.insertText('文')
      samples.push(await page.evaluate(()=>window.__frameLatency))
    }
    await pollPage(v=>JSON.stringify(v.doc).includes('文'.repeat(80)))
    return stats(samples)
  })
  await test('short-chinese-search',async()=>{
    for(const q of ['盒','电控','电控盒']){
      const hits=await json(await api.get('/api/search',{params:{q}}))
      assert(hits.some(h=>h.pageId===id && h.blockId===target))
    }
  })
  await test('cross-block-copy-and-paste',async()=>{
    const sample={type:'doc',content:['配图编号','检验状态','复核说明','粘贴处'].map(text=>({
      type:'paragraph',attrs:{id:randomUUID()},content:[{type:'text',text}]}))}
    const {id:clipboardPage}=await json(await api.post('/api/pages',{data:{title:'跨段复制验收',doc:sample}}))
    const tab=await context.newPage()
    try {
      await context.grantPermissions(['clipboard-read','clipboard-write'],{origin:baseURL})
      await tab.goto('/p/'+clipboardPage)
      const paragraphs=tab.locator('.tiptap > p');await paragraphs.first().waitFor()
      await paragraphs.first().click()
      await tab.evaluate(()=>{
        const nodes=document.querySelectorAll('.tiptap > p'),range=new Range()
        range.setStart(nodes[0].firstChild,0);range.setEnd(nodes[2].firstChild,nodes[2].textContent.length)
        const selection=getSelection();selection.removeAllRanges();selection.addRange(range)
        document.dispatchEvent(new Event('selectionchange'))
      })
      await tab.keyboard.press('Control+c')
      const copied=await tab.evaluate(()=>navigator.clipboard.readText())
      assert(copied.includes('配图编号')&&copied.includes('检验状态')&&copied.includes('复核说明'))
      await paragraphs.last().click();await tab.keyboard.press('End');await tab.keyboard.press('Enter')
      await tab.keyboard.press('Control+v')
      await tab.waitForFunction(()=>Array.from(document.querySelectorAll('.tiptap > p')).filter(p=>p.textContent==='检验状态').length===2)
      const all=await paragraphs.evaluateAll(items=>items.map(n=>n.dataset.id))
      assert(all.every(Boolean));assert.equal(all.length,new Set(all).size)
      const originals=sample.content.map(n=>n.attrs.id)
      assert.deepEqual(all.slice(0,4),originals)
      return {copiedParagraphs:3,distinctIds:all.length}
    } finally {await tab.close()}
  })
  await test('portable-offline-zip',async()=>{
    await page.getByRole('button',{name:'更多操作'}).click()
    await page.getByRole('button',{name:'导入与导出',exact:true}).click()
    const downloading=page.waitForEvent('download')
    await page.getByRole('button',{name:'下载图文 ZIP'}).click()
    const download=await downloading
    const zipPath=join(output,'manual.zip')
    await download.saveAs(zipPath)
    const packed=unzipSync(await readFile(zipPath)), folder=resolve(output,'unpacked-'+runId)
    for(const [name,bytes] of Object.entries(packed)){
      const path=resolve(folder,name)
      assert(path.startsWith(folder+sep))
      if(!name.endsWith('/')) {await mkdir(dirname(path),{recursive:true}); await writeFile(path,bytes)}
    }
    const manifest=JSON.parse(new TextDecoder().decode(packed['manifest.json']))
    assert.deepEqual(manifest.assets.map(a=>a.sha256).sort(),manual.images.map(i=>i.hash).sort())
    for (const a of manifest.assets) assert.equal(createHash('sha256').update(packed[a.path]).digest('hex'),a.sha256)
    const bare=await browser.newContext({offline:true})
    let localServer, mode='file'
    try {
      const file=await bare.newPage()
      try {await file.goto(pathToFileURL(join(folder,'index.html')).href)} catch(error){
        if (!String(error).includes('ERR_BLOCKED_BY_ADMINISTRATOR')) throw error
        mode='extracted-files-over-loopback'
        localServer=createServer(async(req,res)=>{
          const relative=new URL(req.url,'http://localhost').pathname.slice(1)
          const path=resolve(folder,relative)
          if(!path.startsWith(folder+sep)) {res.writeHead(404).end();return}
          try {const bytes=await readFile(path);res.writeHead(200,{'content-type':path.endsWith('.html')?'text/html; charset=utf-8':'image/png'}).end(bytes)}
          catch {res.writeHead(404).end()}
        })
        await new Promise(resolve=>localServer.listen(0,'127.0.0.1',resolve))
        const origin='http://127.0.0.1:'+localServer.address().port
        await bare.setOffline(false)
        await bare.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort())
        await file.goto(origin+'/index.html')
      }
      const imgs=await file.locator('img').evaluateAll(async images=>Promise.all(images.map(async img=>{img.loading='eager';await img.decode();return img.naturalWidth})))
      assert.equal(imgs.length,30);assert(imgs.every(w=>w===640))
      return {file:download.suggestedFilename(),decodedImages:imgs.length,mode}
    } finally {await bare.close();if(localServer)await new Promise(resolve=>localServer.close(resolve));await page.keyboard.press('Escape')}
  })
  await test('offline-refresh-and-tabs',async()=>{
    await endOfParagraph()
    const connected=await browser.newContext(desktop)
    const other=await connected.newPage();await other.goto(url);await ready(other)
    await context.setOffline(true)
    await page.keyboard.insertText('离线刷新草稿')
    await page.getByText('草稿已存本机',{exact:false}).first().waitFor()
    await page.reload({waitUntil:'domcontentloaded'}); await ready(page)
    assert((await editor.textContent()).includes('离线刷新草稿'))
    await endOfParagraph(other);await other.keyboard.insertText('另一端提交')
    await pollPage(v=>JSON.stringify(v.doc).includes('另一端提交'))
    await context.setOffline(false)
    await page.getByText('保存版本冲突',{exact:false}).first().waitFor()
    assert((await editor.textContent()).includes('离线刷新草稿'))
    assert(JSON.stringify((await current()).doc).includes('另一端提交'))
    await page.getByRole('button',{name:'查看两个版本'}).click()
    await page.getByText('另一端提交',{exact:false}).first().waitFor()
    await page.getByRole('dialog').getByRole('button',{name:'将草稿另存为新页'}).click()
    await page.waitForURL(u=>u.pathname.startsWith('/p/') && u.pathname!==url)
    const copy=await json(await api.get('/api/pages/'+new URL(page.url()).pathname.split('/').pop()))
    assert(JSON.stringify(copy.doc).includes('离线刷新草稿'))
    assert(!JSON.stringify(copy.doc).includes('另一端提交'))
    await connected.close()
  })
} finally {
  await context.setOffline(false).catch(()=>{})
  const result={runId,pageId:id,url:baseURL,createdAt:new Date().toISOString(),chromium:browser.version(),sample:{
    type:'synthetic',characters:manual.characters,headings:manual.headings.length,images:manual.images.length,
    imageBytes:manual.images.reduce((s,i)=>s+i.bytes,0)},results}
  await writeFile(join(output,'run.json'),JSON.stringify(result,null,2))
  await browser.close(); await api.dispose()
}
if(failures) process.exitCode=1
