import { readFileSync,writeFileSync,mkdirSync,existsSync,appendFileSync } from 'node:fs'
import { execFileSync,spawn } from 'node:child_process'
import { createHash,randomBytes,randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
import path from 'node:path'
import {createManual} from './checkout/tests/e2e/manual.mjs'
const root='/workspace/New_Level', runfile=root+'/docs/acceptance-2026-11-30/evidence/ops/run.json'
const cfg=JSON.parse(readFileSync(runfile))
const {source,target,sourcePort,targetPort,work,checkout,evidence}=cfg
const {chromium}=createRequire(root+'/package.json')('playwright-core')
const user='writer'
const passwordFile=work+'/writer-only.credential'
if(!existsSync(passwordFile))writeFileSync(passwordFile,randomBytes(24).toString('hex'),{mode:0o600,flag:'wx'})
const password=readFileSync(passwordFile,'utf8').trim()
const sha=b=>createHash('sha256').update(b).digest('hex')
const now=()=>new Date().toISOString()
function save(name,obj){writeFileSync(path.join(evidence,name+'.json'),JSON.stringify(obj,null,2)+'\n')}
const origin=p=>'http://127.0.0.1:'+(p===source?sourcePort:targetPort)
const env=p=>({...process.env,ASSET_VOLUME:'assets',PG_VOLUME:'pgdata',BACKUP_VOLUME:'backups',APP_ORIGIN:'',BIND_IP:'127.0.0.1',HOST_PORT:p===source?sourcePort:targetPort})
const commands=path.join(evidence,'commands.ndjson')
const log=(what)=>appendFileSync(commands,JSON.stringify({time:now(),...what})+'\n')
function comp(p,args,input){log({project:p,args})
 return execFileSync('docker',['compose','-p',p,...args],{cwd:checkout,env:env(p),encoding:'utf8',input,maxBuffer:8*1024*1024}).trim()}
function asyncComp(p,args){log({project:p,args});return spawn('docker',['compose','-p',p,...args],{cwd:checkout,env:env(p),stdio:['pipe','pipe','pipe']})}
function finished(child){let sout='',serr='';child.stdout.on('data',b=>sout+=b);child.stderr.on('data',b=>serr+=b);
 return new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',code=>code===0?resolve(sout.trim()):reject(new Error('exit '+code+' '+serr)))})}
const pg=(p,q)=>comp(p,['exec','-T','postgres','psql','-X','-U','postgres','-d','longdoc','-qAt','-v','ON_ERROR_STOP=1','-c',q])
const rowCounts=q=>"select json_build_object("+q.map(n=>"'"+n+"',(select count(*) from "+n+")").join(",")+")"
const tables=['users','pages','page_versions','assets','version_assets','blocks','schema_migrations']
const inspect=p=>({services:comp(p,['ps','--format','json']).split('\n').map(s=>JSON.parse(s)).map(({Service,Health,State,Publishers})=>({Service,Health,State,Publishers})),
 volumes:execFileSync('docker',['volume','ls','--filter','label=com.docker.compose.project='+p,'--format','{{.Name}}'],{encoding:'utf8'}).trim().split('\n'),
 tables:JSON.parse(pg(p,rowCounts(tables))),pg:pg(p,"select version()"),locale:pg(p,"show lc_ctype"),dbRole:pg(p,"select rolname||' superuser='||rolsuper from pg_roles where rolname='longdoc'")})
async function login(p){
 const resp=await fetch(origin(p)+'/api/login',{method:'POST', headers:{'content-type':'application/json',origin:origin(p)},body:JSON.stringify({username:user,password})})
 assert.equal(resp.status,200);const cookie=resp.headers.getSetCookie()[0].split(';')[0]
 return async (route,method='GET',value)=>{
   const headers={origin:origin(p),cookie};let body=value
   if(value && !(value instanceof FormData)){headers['content-type']='application/json';body=JSON.stringify(value)}
   const r=await fetch(origin(p)+'/api'+route,{method,headers,body})
   if (!r.ok) throw Error(method+' '+route+' '+r.status+' '+await r.text())
   return (r.headers.get('content-type')||'').includes('json')? r.json():Buffer.from(await r.arrayBuffer())
 }}
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
let browser
try{
 save('empty-source',inspect(source))
 assert.equal(Number(pg(source,'select count(*) from users')),0)
 const initialized=comp(source,['exec','-T','app','node','server/cli.mjs','init',user],password+'\n')
 browser=await chromium.launch({executablePath:'/usr/bin/chromium',args:['--no-sandbox','--disable-dev-shm-usage']})
 const ctx=await browser.newContext({baseURL:origin(source),viewport:{width:1440,height:900}})
 const tab=await ctx.newPage();await tab.goto('/')
 await tab.getByLabel('账号',{exact:true}).fill(user); await tab.getByLabel('密码',{exact:true}).fill(password)
 await tab.getByRole('button',{name:'登录',exact:true}).click()
 await tab.locator('.ws-sidebar').getByRole('button',{name:'新建页面',exact:true}).click()
 await tab.getByLabel('页面名称').fill('重建容器中文验收');await tab.getByRole('button',{name:'创建',exact:true}).click()
 await tab.locator('.ws-doc-heading').getByText('重建容器中文验收',{exact:true}).waitFor()
 const uiId=new URL(tab.url()).pathname.split('/')[2]
 const paras=['第一段记录风机组件。','第二段校验电控盒。']
 await tab.locator('.tiptap').click();await tab.keyboard.insertText(paras[0]);await tab.keyboard.press('Enter');await tab.keyboard.insertText(paras[1])
 await tab.waitForFunction(async({uiId,paras})=>{const j=await(await fetch('/api/pages/'+uiId)).json();return j.doc.content.map(b=>b.content?.map(t=>t.text).join('')).join('|')===paras.join('|')},{uiId,paras})
 await tab.getByText('已保存到服务器',{exact:true}).waitFor()
 const api=await login(source)
 const pre=await api('/pages/'+uiId)
 const before=comp(source,['ps','-q','app'])
 await tab.screenshot({path:path.join(evidence,'source-before-recreation.png')})
 comp(source,['up','-d','--no-deps','--force-recreate','--wait','app'])
 const after=comp(source,['ps','-q','app'])
 assert.notEqual(before,after)
 await tab.reload();await tab.locator('.tiptap').getByText(paras[1],{exact:true}).waitFor()
 const post=await api('/pages/'+uiId);assert.deepEqual(pre,post)
 save('recreation',{at:now(),initialized,uiId,before,after,title:post.title,version:post.version,paragraphs:paras,docSha:sha(JSON.stringify(post.doc)),oldSession:200,dbRows:pg(source,"select p.id,p.head_version,p.title from pages p where p.id='"+uiId+"'")})
 await tab.screenshot({path:path.join(evidence,'source-after-recreation.png')})
 await ctx.close()
 const manual=await createManual('acceptance-ops-'+source,async (buf,name)=>{const f=new FormData();f.append('file',new Blob([buf],{type:'image/png'}),name);return api('/assets','POST',f)})
 const owner=await api('/me')
 const first=await api('/pages','POST',{title:'风管机组装手册（恢复验收）'})
 const trash=await api('/pages','POST',{title:'回收站验收页'})
 const anchor=manual.headings.find(h=>h.title==='电控盒安装').id
 const bookmark='/p/'+first.id+'#b-'+anchor
 manual.doc.content.find(n=>n.type==='paragraph').content[0].marks=[{type:'link',attrs:{href:bookmark}}]
 await api('/pages/'+first.id+'/content','PUT',{baseVersion:first.version,key:randomUUID(),doc:manual.doc})
 await api('/pages/'+trash.id,'DELETE')
 const sourceDoc=await api('/pages/'+first.id),hist=await api('/pages/'+first.id+'/history'),old=await api('/pages/'+first.id+'/history/1')
 const sourceInventory=inspect(source)
 save('source-snapshot',{at:now(),owner,uiId,pageId:first.id,bookmark,trash:trash.id,bodyHash:sha(JSON.stringify(sourceDoc.doc)),counts:{characters:manual.characters,headings:manual.headings.length,images:manual.images.length},versions:hist,assets:manual.images,sourceInventory})
 // Lock fixture models an in-flight writer. Observe FIFO ordering in pg_locks
 // and confirm a later real API write is absent from the earlier backup.
 const session=asyncComp(source,['exec','-T','postgres','psql','-X','-qAt','-U','postgres','-d','longdoc','-v','ON_ERROR_STOP=1'])
 const lockDone=finished(session)
 session.stdin.write("BEGIN; SELECT pg_advisory_xact_lock_shared(792614); SELECT 'ready';\n")
 const locks=()=>pg(source,"select coalesce(json_agg(json_build_object('pid',pid,'mode',mode,'granted',granted) order by pid),'[]') from pg_locks where locktype='advisory' and objid=792614")
 async function untilLock(test){for(let i=0;i<25;i++){const v=JSON.parse(locks());if(test(v))return v;await sleep(160)}throw Error('missing expected lock')}
 let backupId, afterSnapshot
 try{
   const held=await untilLock(v=>v.some(x=>x.granted&&x.mode==='ShareLock'))
   const backupChild=asyncComp(source,['exec','-T','app','node','server/backup.mjs','backup'])
   const done=finished(backupChild);backupChild.stdin.end()
   const queuedBackup=await untilLock(v=>v.some(x=>!x.granted&&x.mode==='ExclusiveLock'))
   const write=api('/pages','POST',{title:'备份排队之后的写入'})
   const queuedWrite=await untilLock(v=>v.some(x=>!x.granted&&x.mode==='ShareLock'))
   const read=await api('/pages/'+first.id);assert.equal(read.version,sourceDoc.version)
   session.stdin.end('COMMIT;\n\\q\n')
   await lockDone;backupId=await done;afterSnapshot=await write
   save('maintenance',{at:now(),held,queuedBackup,queuedWrite,readDuringWindow:read.version,backupId,postSnapshotPageId:afterSnapshot.id})
 }finally{if(!session.stdin.destroyed && !session.stdin.writableEnded)session.stdin.end('ROLLBACK;\n\\q\n')}
 assert.match(backupId,/^[0-9TZa-f-]+$/)
 const manifest=JSON.parse(comp(source,['exec','-T','app','cat','/backups/'+backupId+'/manifest.json']))
 save('backup-manifest',manifest)
 assert.equal(manifest.assets.length,30)
 execFileSync('docker',['tag',source+'-app',target+'-app']);log({action:'tag identical source image as '+target+'-app'})
 comp(target,['up','-d','--wait','postgres'])
 const empty=pg(target,"select count(*) from pg_tables where schemaname='public'")
 assert.equal(empty,'0')
 const restore=comp(target,['run','--no-deps','-v',source+'_backups:/import:ro','-e','BACKUP_DIR=/import',
   'app','node','server/backup.mjs','restore',backupId])
 comp(target,['up','-d','--wait'])
 const r=await login(target), targetInventory=inspect(target)
 const restoredDoc=await r('/pages/'+first.id), restoredHistory=await r('/pages/'+first.id+'/history'), restoredOld=await r('/pages/'+first.id+'/history/1')
 const restoredOwner=await r('/me'), restoredTrash=(await r('/pages')).find(p=>p.id===trash.id)
 assert.deepEqual(sourceDoc,restoredDoc);assert.deepEqual(hist,restoredHistory);assert.deepEqual(old,restoredOld)
 assert.deepEqual(owner,restoredOwner);assert(restoredTrash?.deletedAt)
 assert(!(await r('/pages')).some(p=>p.id===afterSnapshot.id))
 const checked=[]
 for (const a of manual.images){const hash=sha(await r('/assets/'+a.assetId));assert.equal(hash,a.hash);checked.push({id:a.assetId,hash})}
 const search={}
 for(const word of ['盒','电控','电控盒']){const result=await r('/search?q='+encodeURIComponent(word));assert(result.some(hit=>hit.blockId===anchor));search[word]={hits:result.length,target:anchor}}
 save('restored-snapshot',{at:now(),emptyBeforeRestore:{publicTables:Number(empty)},targetInventory,restore,restoredOwner,versions:restoredHistory,restoredTrash,afterSnapshotPageAbsent:true,
 bodyHash:sha(JSON.stringify(restoredDoc.doc)),historicalBodyHash:sha(JSON.stringify(restoredOld.doc)),anchor,bookmark,search,checked})
 const tc=await browser.newContext({baseURL:origin(target),viewport:{width:1440,height:900}})
 const t=await tc.newPage();await t.goto('/')
 await t.getByLabel('账号',{exact:true}).fill(user);await t.getByLabel('密码',{exact:true}).fill(password);await t.getByRole('button',{name:'登录',exact:true}).click()
 await t.locator('.ws-sidebar').waitFor();await t.goto(bookmark)
 await t.waitForFunction(id=>{const e=document.querySelector('.tiptap [data-id="'+id+'"]');const y=e?.getBoundingClientRect().top;return e?.textContent==='电控盒安装'&&y>=0&&y<innerHeight},anchor,{timeout:15000})
 const pos=await t.locator('.tiptap [data-id="'+anchor+'"]').boundingBox()
 await t.screenshot({path:path.join(evidence,'restored-bookmark.png')});save('restored-bookmark',{url:t.url(),pos,viewport:t.viewportSize(),text:'电控盒安装'})
 console.log('PASS fresh deploy, browser login/write, app recreation, maintenance ordering, full backup/restore, history, trash, all 30 images, bookmarks.')
} catch(error) {save('failure',{at:now(),error:String(error),stack:error.stack});process.exitCode=1}
finally {await browser?.close()}
