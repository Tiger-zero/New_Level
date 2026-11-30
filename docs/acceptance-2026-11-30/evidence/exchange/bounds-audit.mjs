// Additional ordinary import errors; fixtures are in memory. No pages/files are deleted or overwritten.
import {readFile,writeFile} from 'node:fs/promises'
import {dirname,join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {request,chromium} from 'playwright-core'
import {unzipSync,zipSync} from 'fflate'
const dir=dirname(fileURLToPath(import.meta.url))
const run=JSON.parse(await readFile(join(dir,'browser.json'),'utf8'))
const baseURL=process.env.E2E_ORIGIN
const api=await request.newContext({baseURL,extraHTTPHeaders:{origin:baseURL}})
const login=await api.post('/api/login',{data:{username:process.env.E2E_USER,password:process.env.E2E_PASSWORD}})
if(!login.ok())throw Error('验收账号登录失败')
const browser=await chromium.launch({executablePath:'/usr/bin/chromium',args:['--no-sandbox']})
const checks=[]
try{
  const ctx=await browser.newContext({baseURL,storageState:await api.storageState()})
  const p=await ctx.newPage()
  const source=run.pages.find(p=>p.title.endsWith('格式与链接')),dest=run.pages.find(p=>p.title.endsWith('图文重导.zip'))
  const read=async id=>(await (await api.get('/api/pages/'+id)).json()).doc
  const [original,restored]=await Promise.all([read(source.id),read(dest.id)])
  function summary(d){return {blocks:d.content.map(n=>n.type),underline:d.content.some(n=>n.content?.some(t=>t.marks?.some(m=>m.type==='underline'))),secondCell:d.content.find(n=>n.type==='table').content[1].content[1].content.map(p=>p.content[0].text),language:d.content.find(n=>n.type==='codeBlock').attrs.language}}
  const s1=summary(original),s2=summary(restored)
  checks.push({name:'ZIP 结构化原稿保留下划线、表格单格两段和代码语言',pass:JSON.stringify(s1)===JSON.stringify(s2),s1,s2})
  await p.goto('/p/'+source.id);await p.locator('.tiptap').waitFor()
  await p.getByRole('button',{name:'更多操作',exact:true}).click()
  await p.getByRole('button',{name:'导入与导出',exact:true}).click()
  const input=p.getByLabel('选择导入文件')
  async function rejected(name,buffer,expect){
    await input.setInputFiles({name,mimeType:'application/octet-stream',buffer:Buffer.from(buffer)})
    await p.waitForFunction(pattern=>new RegExp(pattern).test(document.querySelector('.exchange-error')?.textContent||''),expect)
    const msg=await p.locator('.exchange-error').innerText()
    checks.push({name,pass:new RegExp(expect).test(msg)&&!await p.locator('.exchange-preview').isVisible(),msg})
  }
  const files=unzipSync(await readFile(join(dir,'rich.zip')))
  // Flip one byte without changing the attachment's length or metadata.
  const name=Object.keys(files).find(k=>k.endsWith('.bin'))
  files[name]=files[name].slice();files[name][0]^=1
  await rejected('附件字节不匹配.zip',zipSync(files,{level:0}),'附件校验失败')
  await rejected('无关文件.zip',zipSync({'note.txt':Buffer.from('ordinary text')},{level:0}),'不支持的文件路径')
  await rejected('超大正文.md',Buffer.alloc(8*1024*1024+1,97),'Markdown 超过 8 MiB')
  await rejected('未知格式.docx',Buffer.from('测试'),'请选择 Markdown')
  await rejected('编码错误.md',Buffer.from([0xff,0xff]),'encoded|UTF|encoding')
  console.log(JSON.stringify(checks,null,2))
} finally{
  await writeFile(join(dir,'bounds.json'),JSON.stringify(checks,null,2));await browser.close();await api.dispose()
}
