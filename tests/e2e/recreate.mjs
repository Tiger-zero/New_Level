// Exercise the first deployment milestone on a running disposable Compose project.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'

const project=process.env.E2E_PROJECT, base=process.env.E2E_ORIGIN || 'http://127.0.0.1:8923'
if (!project || !process.env.E2E_USER || !process.env.E2E_PASSWORD)
  throw Error('需要 E2E_PROJECT、E2E_USER、E2E_PASSWORD 和已启动的测试实例')
const compose=(...args)=>execFileSync('docker',['compose','-p',project,...args],{encoding:'utf8'}).trim()
let cookie=''
async function api(path,method='GET',data) {
  const headers={origin:base,cookie,connection:'close'}
  if(data) headers['content-type']='application/json'
  const res=await fetch(base+'/api/'+path,{method,headers,body:data&&JSON.stringify(data)})
  assert.ok(res.ok,'API '+path+' HTTP '+res.status)
  const login=res.headers.getSetCookie()[0]
  if(login) cookie=login.split(';')[0]
  return res.json()
}
await api('login','POST',{username:process.env.E2E_USER,password:process.env.E2E_PASSWORD})
const page=await api('pages','POST',{title:'容器重建回归'})
const doc={type:'doc',content:['第一段：打开检修盖。','第二段：按手册记录设备编号。'].map(text=>({
  type:'paragraph',attrs:{id:randomUUID()},content:[{type:'text',text}]}))}
const saved=await api('pages/'+page.id+'/content','PUT',{doc,key:randomUUID(),baseVersion:page.version,baseInstanceId:page.instanceId})
const before=compose('ps','-q','app')
assert.ok(before)
compose('up','-d','--no-deps','--force-recreate','--wait','app')
const after=compose('ps','-q','app')
assert.ok(after && before!==after)
const result=await api('pages/'+page.id)
assert.equal(result.version,saved.version)
assert.deepEqual(result.doc,doc)
console.log('PASS: 更换应用容器后，原登录会话、页面 ID、版本和两段中文正文全部一致')
await api('pages/'+page.id,'DELETE')
