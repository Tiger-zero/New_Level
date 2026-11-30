// Keeps all original downloads intact. Extract to a unique directory registered in the evidence.
import { chromium } from 'playwright-core'
import {unzipSync} from 'fflate'
import {mkdtemp,mkdir,writeFile,readFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {createServer} from 'node:http'
import {join,dirname} from 'node:path'
import {execFileSync} from 'node:child_process'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {createHash} from 'node:crypto'
const dir=dirname(fileURLToPath(import.meta.url)), root=await mkdtemp(join(tmpdir(),'newlevel-qa-render-'))
const body={ref:'253a16e',extractedTo:root,pandoc:execFileSync('pandoc',['--version'],{encoding:'utf8'}).split('\n')[0],results:[]}
for(const pack of ['manual','rich']){
  const files=unzipSync(await readFile(join(dir,pack+'.zip')))
  const base=join(root,pack)
  for(const [p,data] of Object.entries(files)){const path=join(base,p);await mkdir(dirname(path),{recursive:true});await writeFile(path,data)}
  for(const format of ['gfm','commonmark-raw_html']){
    execFileSync('pandoc',['-f',format,'-t','html5','--standalone','--metadata','title=阅读验证','document.md','-o',format+'.html'],{cwd:base})
  }
}
const host=createServer(async(req,res)=>{
  const name=new URL(req.url,'http://localhost').pathname
  if(!/^\/(?:manual|rich)\/(?:[\w.-]+|assets\/[\w.-]+)$/.test(name))return res.writeHead(404).end()
  try{
    const data=await readFile(join(root,name))
    res.setHeader('Content-Type',name.endsWith('.png')?'image/png':name.endsWith('.html')?'text/html; charset=utf-8':'application/octet-stream')
    res.end(data)
  }catch{res.writeHead(404).end()}
})
await new Promise(r=>host.listen(0,'127.0.0.1',r))
const origin='http://127.0.0.1:'+host.address().port
const browser=await chromium.launch({executablePath:'/usr/bin/chromium',args:['--no-sandbox']})
body.chromium=browser.version()
try{
  const offline=await browser.newContext({offline:true})
  const local=await offline.newPage()
  try{await local.goto(pathToFileURL(join(root,'manual/index.html')).href);body.directFile={opened:true,images:await local.locator('img').count()}}
  catch(err){body.directFile={opened:false,error:String(err).split('\n')[0]}}
  await offline.close()
  for(const [pack,format] of [['manual','index'],['manual','gfm'],['rich','index'],['rich','gfm'],['rich','commonmark-raw_html']]){
    const ctx=await browser.newContext({locale:'zh-CN',viewport:{width:1280,height:900}})
    const remote=[]
    await ctx.route('**/*',r=>{
      if(new URL(r.request().url()).origin===origin)return r.continue()
      remote.push(r.request().url())
      return r.abort()
    })
    const p=await ctx.newPage()
    await p.goto(origin+'/'+pack+'/'+format+'.html')
    const imgs=p.locator('img')
    let decoded=0
    for(const im of await imgs.all()){
      await im.scrollIntoViewIfNeeded()
      await im.evaluate(node=>node.decode())
      if(await im.evaluate(n=>n.naturalWidth===640))decoded++
    }
    const obs={pack,format,origin:'隔离浏览器配置，只允许解压目录的静态服务',headingCount:await p.locator('h2,h3').count(),imageCount:await imgs.count(),expectedWidth640Decoded:decoded,remote,tableCount:await p.locator('table').count(),taskCheckbox:await p.locator('input[type=checkbox]').count(),anchors:await p.locator('[id^="b-"]').count()}
    if(pack==='rich'){
      const selected=p.getByRole('link',{name:'回到章节',exact:true})
      const link=await selected.getAttribute('href')
      await selected.click()
      obs.internalLink={hasTarget:await p.evaluate(h=>!!document.getElementById(h.slice(1)),link),hash:await p.evaluate(()=>location.hash)}
      const a=p.getByRole('link',{name:'工艺记录.txt',exact:true})
      const href=await a.getAttribute('href')
      const bytes=await (await p.request.get(new URL(href,p.url()).href)).body()
      obs.attachmentSha256=createHash('sha256').update(bytes).digest('hex')
      await p.screenshot({path:join(dir,'render-'+format+'.png')})
    }
    body.results.push(obs)
    await ctx.close()
  }
}finally{await browser.close();host.closeAllConnections();await new Promise(r=>host.close(r));await writeFile(join(dir,'offline.json'),JSON.stringify(body,null,2))}
console.log(JSON.stringify(body,null,2))
