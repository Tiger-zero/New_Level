import {readFileSync,writeFileSync} from 'node:fs'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
const evidence='/workspace/New_Level/docs/acceptance-2026-11-30/evidence/ops'
const dir=process.cwd()
const {pageId,bodyHash}=JSON.parse(readFileSync(evidence+'/source-snapshot.json'))
const origin='https://localhost:18933'
const health=await fetch(origin+'/api/health');assert(health.ok)
const shell=await fetch(origin+'/');assert((await shell.text()).includes('root'))
const login=await fetch(origin+'/api/login',{method:'POST',headers:{'content-type':'application/json',origin},body:JSON.stringify({username:'writer',password:readFileSync(dir+'/writer-only.credential','utf8')})})
assert.equal(login.status,200)
const set=login.headers.getSetCookie()[0],cookie=set.split(';')[0]
assert(/; secure/i.test(set));assert(/; httponly/i.test(set));assert(/; samesite=strict/i.test(set))
const r=await fetch(origin+'/api/pages/'+pageId,{headers:{cookie}})
assert.equal(r.status,200);const page=await r.json();assert.equal(page.version,2)
const file=await fetch(origin+page.doc.content.find(n=>n.type==='image').attrs.src,{headers:{cookie}})
assert.equal(file.status,200);assert((await file.arrayBuffer()).byteLength>1000)
const badOrigin=await fetch(origin+'/api/pages',{method:'POST',headers:{cookie,'content-type':'application/json',origin:'https://different.invalid'},body:'{"title":"来源校验验收"}'})
assert.equal(badOrigin.status,403)
writeFileSync(evidence+'/openresty.json',JSON.stringify({at:new Date().toISOString(),origin,tls:'local SAN certificate trusted using NODE_EXTRA_CA_CERTS; validation on',
server:health.headers.get('server'),version:execFileSync('docker',['exec','nlaudit-ops-6f8e4831-openresty','openresty','-V'],{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim(),
health:health.status,shell:shell.status,login:login.status,cookies:{secure:true,httpOnly:true,sameSite:'strict'},doc:{status:r.status,title:page.title,version:page.version},asset:file.status,invalidOrigin:badOrigin.status},null,2)+'\n')
