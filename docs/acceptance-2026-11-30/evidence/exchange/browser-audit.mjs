// Acceptance evidence. Run with the configured QA account. All test pages and files are retained.
import { chromium,request } from 'playwright-core'
import {createManual,diagram} from '../../../../tests/e2e/manual.mjs'
import { randomUUID,createHash } from 'node:crypto'
import { unzipSync,zipSync,strFromU8 } from 'fflate'
import { readFile,writeFile,mkdir } from 'node:fs/promises'
import {join,dirname} from 'node:path'
import {fileURLToPath} from 'node:url'

const dir=dirname(fileURLToPath(import.meta.url))
const baseURL=process.env.E2E_ORIGIN
const run=process.env.QA_RUN || randomUUID().slice(0,6)
const evidence={run,baseURL,ref:'253a16e',createdAt:new Date().toISOString(),pages:[],checks:[]}
async function record(key,value){evidence[key]=value;await writeFile(join(dir,'browser.json'),JSON.stringify(evidence,null,2))}
async function check(name,ok,details){evidence.checks.push({name,status:ok?'PASS':'FAIL',details});await record('checks',evidence.checks);console.log(ok?'PASS':'FAIL',name)}
const sha=x=>createHash('sha256').update(x).digest('hex')
const flat=n=>[n,...(n.content||[]).flatMap(flat)]
const id=()=>randomUUID()
const text=(text,marks=[])=>({type:'text',text,marks})
const block=(type,content=[],attrs={})=>({type,content,attrs:{id:id(),...attrs}})
const api=await request.newContext({baseURL,extraHTTPHeaders:{origin:baseURL}})
async function json(r){if(!r.ok()) throw Error(r.status()+' '+r.url()+' '+(await r.text()).slice(0,200));return r.json()}
async function get(pid){return json(await api.get('/api/pages/'+pid))}
async function create(name,doc){
  const title='验收交换-'+run+'-'+name
  const p=await json(await api.post('/api/pages',{data:{title,doc}}))
  evidence.pages.push({title,id:p.id});await record('pages',evidence.pages);return p.id
}
async function asset(data,name,mimeType){return json(await api.post('/api/assets',{multipart:{file:{name,mimeType,buffer:Buffer.from(data)}}}))}
let browser,tab
try{
  await json(await api.post('/api/login',{data:{username:process.env.E2E_USER,password:process.env.E2E_PASSWORD}}))
  browser=await chromium.launch({executablePath:'/usr/bin/chromium',args:['--no-sandbox']})
  await record('browser',browser.version())
  const ctx=await browser.newContext({baseURL,storageState:await api.storageState(),locale:'zh-CN',viewport:{width:1400,height:960}})
  tab=await ctx.newPage()
  tab.setDefaultTimeout(12000)
  const open=async(pid)=>{await tab.goto('/p/'+pid);await tab.locator('.tiptap').waitFor()}
  const menu=async()=>{
    if(await tab.locator('.exchange').isVisible())return
    await tab.getByRole('button',{name:'更多操作',exact:true}).click()
    await tab.getByRole('button',{name:'导入与导出',exact:true}).click()
  }
  async function download(button,file){
    const pending=tab.waitForEvent('download')
    await tab.getByRole('button',{name:button,exact:true}).click()
    const dl=await pending
    await dl.saveAs(join(dir,file))
    return readFile(join(dir,file))
  }
  async function choose(file,buf){
    await menu()
    await tab.getByLabel('选择导入文件').setInputFiles({name:file,mimeType:file.endsWith('.zip')?'application/zip':'text/markdown',buffer:Buffer.from(buf)})
  }
  async function createImport(file,buf,snap){
    await choose(file,buf)
    const title='验收交换-'+run+'-'+file
    await tab.getByLabel('新文档标题').fill(title)
    const preview=await tab.locator('.exchange-preview').innerText()
    if(snap)await tab.screenshot({path:join(dir,snap)})
    const pending=tab.waitForResponse(r=>new URL(r.url()).pathname==='/api/pages' && r.request().method()==='POST')
    await tab.getByRole('button',{name:'确认导入',exact:true}).click()
    const response=await pending
    if(!response.ok())return {status:response.status(),error:(await response.json()).message,preview}
    const p=await response.json()
    evidence.pages.push({id:p.id,title});await record('pages',evidence.pages)
    await tab.waitForURL('**/p/'+p.id)
    const snapshot=await get(p.id)
    return {status:response.status(),preview,p:snapshot,doc:snapshot.doc}
  }

  const manual=await createManual(run,assetImage)
  async function assetImage(buf,name){return asset(buf,name,'image/png')}
  const manualId=await create('风管机组装手册（合成）',manual.doc)
  await open(manualId);await menu()
  const manualZip=await download('下载图文 ZIP','manual.zip')
  const mf=unzipSync(manualZip),manifest=JSON.parse(strFromU8(mf['manifest.json']))
  const hashes=manifest.assets.map(a=>sha(mf[a.path]))
  await check('50k 手册实际 UI 导出',manual.characters===50000 && manual.headings.length===100 && new Set(hashes).size===30 && manual.images.every(i=>hashes.includes(i.hash)),{page:manualId,han:manual.characters,headings:manual.headings.length,images:hashes.length,sha256:sha(manualZip),bytes:manualZip.length})
  const target=await create('包外目标',{type:'doc',content:[block('paragraph',[text('包外页面')])]})
  const png=diagram(4),att=Buffer.from('风管手册-验收附件\n中文 UTF-8\n')
  const im=await asset(png,'装配图.png','image/png'),a=await asset(att,'工艺记录.txt','text/plain')
  const h=block('heading',[text('电控盒安装')],{level:2})
  const para=(...s)=>block('paragraph',s.map(v=>typeof v==='string'?text(v):v))
  const link=(s,href)=>text(s,[{type:'link',attrs:{href}}])
  const td=(...ss)=>block('tableCell',ss.map(s=>para(s)))
  const nested=para('表内定位目标')
  const table=block('table',[block('tableRow',[block('tableHeader',[para('区域')]),block('tableHeader',[para('观察')])]),block('tableRow',[block('tableCell',[nested]),td('第一段','第二段')])])
  const doc={type:'doc',content:[h,para(link('回到章节','#b-'+h.attrs.id),' / ',link('表内定位','#b-'+nested.attrs.id),' / ',link('跨页','/p/'+target)),para(text('下划线',[{type:'underline'}]),'、',text('加粗',[{type:'bold'}])),block('blockquote',[para('引用原句')]),block('codeBlock',[text('const speed = 3')],{language:'js'}),block('orderedList',[block('listItem',[para('开箱')])],{start:3}),block('bulletList',[block('listItem',[para('清点')])]),block('taskList',[block('taskItem',[para('记录')],{checked:true})]),block('image',[],{assetId:im.id,src:'/api/assets/'+im.id,alt:'装配图'}),block('attachment',[],{assetId:a.id,name:'工艺记录.txt'}),table]}
  const pid=await create('格式与链接',doc)
  await open(pid);await menu()
  const md=await download('下载 Markdown','rich.md'),zip=await download('下载图文 ZIP','rich.zip')
  const f=unzipSync(zip),m=JSON.parse(strFromU8(f['manifest.json']))
  await check('ZIP 归档结构及字节校验',Object.keys(f).length===6 && m.assets.every(e=>sha(f[e.path])===e.sha256) && m.assets.some(e=>e.sha256===sha(att)) && m.assets.some(e=>e.sha256===sha(png)) && sha(f['document.json'])===m.documentSha256,{files:Object.keys(f),mime:m.assets.map(a=>a.mime),external:m.externalLinks,warnings:m.warnings})
  const before=(await json(await api.get('/api/pages'))).length
  await choose('预览取消.md',md);await tab.getByLabel('新文档标题').waitFor()
  const preview=await tab.locator('.exchange-preview').innerText()
  await tab.screenshot({path:join(dir,'plain-preview.png')})
  await tab.locator('.exchange-preview').getByRole('button',{name:'取消'}).click()
  await check('取消预览不创建页',before===(await json(await api.get('/api/pages'))).length,{before,preview})
  const rz=await createImport('图文重导.zip',zip,'zip-preview.png')
  const after=flat(rz.doc),beforeBlocks=flat(doc).map(n=>n.attrs?.id).filter(Boolean)
  const ai=after.find(n=>n.type==='image'),af=after.find(n=>n.type==='attachment')
  const verify=async(node,expected)=>sha(await (await api.get('/api/assets/'+node.attrs.assetId)).body())===sha(expected)
  const getHref=(nodes,s)=>nodes.find(n=>n.text===s)?.marks?.find(m=>m.type==='link')?.attrs.href
  const nestedNew=after.find(n=>n.type==='paragraph' && n.content?.[0]?.text==='表内定位目标').attrs.id
  await check('ZIP 重新导入、ID、包内外链接与附件',rz.status===201 && ai.attrs.assetId!==im.id && af.attrs.assetId!==a.id && await verify(ai,png) && await verify(af,att) && !after.some(n=>beforeBlocks.includes(n.attrs?.id)) && getHref(after,'回到章节')==='#b-'+rz.doc.content[0].attrs.id && getHref(after,'表内定位')==='#b-'+nestedNew && getHref(after,'跨页')==='/p/'+target,{id:rz.p.id,preview:rz.preview,byteVerified:[im.name,a.name]})
  const rm=await createImport('正文重导.md',md)
  const nodes=flat(rm.doc),lostHref=getHref(nodes,'表内定位')
  await record('mdRoundtrip',{nodes:rm.doc.content.map(n=>n.type),topAnchor:getHref(nodes,'回到章节'),nestedAnchor:lostHref,allIds:nodes.map(n=>n.attrs?.id).filter(Boolean),preview:rm.preview})
  await check('普通 MD 常用块/语言/待办/有序起始/同库附件',rm.status===201 && ['heading','paragraph','image','attachment','blockquote','codeBlock','orderedList','bulletList','taskList','table'].every(t=>nodes.some(n=>n.type===t)) && nodes.some(n=>n.type==='taskItem'&&n.attrs.checked) && nodes.some(n=>n.type==='orderedList'&&n.attrs.start===3) && nodes.some(n=>n.type==='codeBlock'&&n.attrs.language==='js') && nodes.find(n=>n.type==='attachment')?.attrs.assetId===a.id && getHref(nodes,'回到章节')==='#b-'+rm.doc.content[0].attrs.id,{preview:rm.preview})
  await check('普通 Markdown 的嵌套块书签再次定位',!!lostHref && nodes.some(n=>'#b-'+n.attrs?.id===lostHref),{original:nested.attrs.id,href:lostHref,preview:rm.preview})
  await check('Markdown 下划线/多段表格降级提示',!nodes.some(n=>n.marks?.some(m=>m.type==='underline')) && m.warnings.some(w=>w.includes('underline'))&&m.warnings.some(w=>w.includes('展平')),{warnings:m.warnings})
  const ext=Buffer.from('## 安装章\n\n![本地图](assets/图1.png)\n\n[下载附件](assets/说明.pdf)\n\n[章节](#安装章)\n\n<details><summary>自定义块</summary>细节</details>\n')
  await writeFile(join(dir,'relative-and-extension.md'),ext)
  const ex=await createImport('缺文件与扩展块.md',ext,'relative-preview.png')
  await check('外部 Markdown 资源/扩展预览',ex.status===201 && ex.preview.includes('图片') && ex.preview.includes('HTML'),{preview:ex.preview,result:ex.doc})
  const mixed=Buffer.from('## 常用语法\n\n**`M3`**\n')
  await writeFile(join(dir,'mixed-inline.md'),mixed)
  const mx=await createImport('加粗代码.md',mixed)
  await check('合法 Markdown 加粗行内代码导入',mx.status===201,{status:mx.status,message:mx.error,preview:mx.preview})
  if(mx.status!==201)await tab.screenshot({path:join(dir,'mixed-inline-error.png')})
  const bad={...f}
  delete bad[m.assets[0].path]
  const missing=zipSync(bad,{level:0})
  await writeFile(join(dir,'missing-asset.zip'),missing)
  await choose('缺失附件.zip',missing)
  await tab.locator('.exchange-error').waitFor()
  await check('缺资产 ZIP 在确认之前拦截',!await tab.locator('.exchange-preview').isVisible(),{error:await tab.locator('.exchange-error').innerText()})
  await tab.screenshot({path:join(dir,'missing-asset.png')})
  console.log('保留页面',evidence.pages.length)
} finally {await browser?.close();await api.dispose();await record('finishedAt',new Date().toISOString())}
