// Generate the same synthetic manual as the editor check, then open the extracted
// portable document with a separate Chromium profile and networking disabled.
import assert from 'node:assert/strict'
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises'
import {join,dirname} from 'node:path'
import {tmpdir} from 'node:os'
import {pathToFileURL} from 'node:url'
import {chromium} from 'playwright-core'
import {createServer} from 'vite'
import {createServer as staticServer} from 'node:http'
import {readFile} from 'node:fs/promises'
import {createManual} from './manual.mjs'

const server=await createServer({configFile:false,logLevel:'silent',server:{middlewareMode:true,hmr:false},appType:'custom',optimizeDeps:{noDiscovery:true,include:[]}})
const folder=await mkdtemp(join(tmpdir(),'new-level-portable-'))
const loopback=process.argv.includes('--loopback')
let browser,host
try {
  const {makePackage,openPackage}=await server.ssrLoadModule('/web/portable.ts')
  const assets=new Map()
  const fixture=await createManual('portable-e2e',async(data,name)=>{
    const id=crypto.randomUUID()
    assets.set(id,{data:new Uint8Array(data),mime:'image/png',name})
    return {id}
  })
  const {zip}=await makePackage(fixture.doc,'风管机组装手册',crypto.randomUUID(),async id=>assets.get(id),'https://manual.example')
  const packed=await openPackage(zip)
  assert.equal(fixture.characters,50000)
  assert.deepEqual(packed.manifest.assets.map(a=>a.sha256),fixture.images.map(a=>a.hash))
  for(const [name,data] of Object.entries(packed.files)){
    const target=join(folder,name)
    await mkdir(dirname(target),{recursive:true})
    await writeFile(target,data)
  }
  browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH || '/usr/bin/chromium',args:['--no-sandbox']})
  let entry=pathToFileURL(join(folder,'index.html')).href
  let allowedOrigin
  if(loopback) {
    host=staticServer(async(req,res)=>{
      const name=req.url.slice(1)
      if(!Object.hasOwn(packed.files,name)) {res.writeHead(404).end();return}
      res.writeHead(200,{'Content-Type':name.endsWith('.html')?'text/html; charset=utf-8':name.endsWith('.png')?'image/png':'application/octet-stream'})
      res.end(await readFile(join(folder,name)))
    })
    await new Promise(resolve=>host.listen(0,'127.0.0.1',resolve))
    allowedOrigin='http://127.0.0.1:'+host.address().port
    entry=allowedOrigin+'/index.html'
  }
  const context=await browser.newContext({offline:!loopback})
  if(loopback) await context.route('**/*',route=>new URL(route.request().url()).origin===allowedOrigin ? route.continue() : route.abort())
  const page=await context.newPage()
  const remote=[]
  page.on('request',r=>{if(/^https?:/.test(r.url()) && new URL(r.url()).origin!==allowedOrigin) remote.push(r.url())})
  await page.goto(entry)
  assert.equal(await page.locator('main h2, main h3').count(),100)
  const imgs=page.locator('img')
  assert.equal(await imgs.count(),30)
  for(const img of await imgs.all()){
    await img.scrollIntoViewIfNeeded()
    await img.evaluate(async el=>{await el.decode()})
    assert.equal(await img.evaluate(el=>el.naturalWidth),640)
  }
  assert.equal(await page.title(),'风管机组装手册')
  assert.deepEqual(remote,[])
  console.log(JSON.stringify({fixture:'合成风管机组装手册',transport:loopback?'loopback':'file',characters:fixture.characters,headings:100,imagesDecoded:30,externalRequests:remote.length,zipBytes:zip.length,browser:browser.version()}))
} finally {
  await browser?.close()
  host?.closeAllConnections()
  if(host) await new Promise(resolve=>host.close(resolve))
  await server.close()
  await rm(folder,{recursive:true,force:true})
}
