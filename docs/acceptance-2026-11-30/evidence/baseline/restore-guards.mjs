import {Pool} from 'pg'
import {randomUUID,createHash} from 'node:crypto'
import {mkdtemp,mkdir,writeFile,readFile,stat,copyFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {spawnSync} from 'node:child_process'
import assert from 'node:assert/strict'
const admin=new Pool({connectionString:process.env.TEST_DATABASE_URL})
const dir=await mkdtemp(join(tmpdir(),'jiance-audit-guards-')), suffix=randomUUID().slice(0,8)
const uri=new URL(process.env.TEST_DATABASE_URL),source='audit_src_'+suffix,target='audit_dst_'+suffix
for(const name of [source,target]) await admin.query('CREATE DATABASE '+name)
uri.pathname='/'+source
const proxy=new Pool({connectionString:uri.href})
await proxy.query('CREATE TABLE assets(sha256 text,size bigint); CREATE TABLE marker(i int); INSERT INTO marker VALUES(123)')
const data=Buffer.from('附件校验演练'),hash=createHash('sha256').update(data).digest('hex')
const root=join(dir,'src'),blobs=join(root,hash.slice(0,2))
await mkdir(blobs,{recursive:true});await writeFile(join(blobs,hash.slice(2)),data)
await proxy.query('INSERT INTO assets VALUES($1,$2)',[hash,data.length])
const env={...process.env,DATABASE_URL:uri.href,ASSET_DIR:root,BACKUP_DIR:join(dir,'backups')}
const run=(...args)=>spawnSync(process.execPath,[resolve('server/backup.mjs'),...args],{env,encoding:'utf8'})
const backup=run('backup');assert.equal(backup.status,0,backup.stderr);const id=backup.stdout.trim()
function refuse(pattern){const r=run('restore',id);console.log(r.status,r.stderr.trim());assert.notEqual(r.status,0);assert.match(r.stderr,pattern)}
refuse(/目标数据库非空/);assert.equal((await proxy.query('select i from marker')).rows[0].i,123)
uri.pathname='/'+target;env.DATABASE_URL=uri.href;env.ASSET_DIR=join(dir,'target')
const dst=new Pool({connectionString:uri.href})
await mkdir(env.ASSET_DIR);await writeFile(join(env.ASSET_DIR,'sentinel'),'保留')
refuse(/目标附件目录非空/);assert.equal(await readFile(join(env.ASSET_DIR,'sentinel'),'utf8'),'保留')
env.ASSET_DIR=join(dir,'clean-target')
const archive=join(env.BACKUP_DIR,id,'database.dump');await copyFile(archive,archive+'.original')
await writeFile(archive,'损坏样本');refuse(/哈希无效/);await copyFile(archive+'.original',archive)
const asset=join(env.BACKUP_DIR,id,'assets',hash.slice(0,2),hash.slice(2));await writeFile(asset,'损坏附件');refuse(/附件完整性检查失败/)
assert.equal((await dst.query("SELECT count(*)::int n FROM pg_tables WHERE schemaname='public'")).rows[0].n,0)
console.log('PASS 独立测试库与临时备份，非空库、非空附件目录、损坏 dump 和损坏附件均被拒绝；保留标记与空目标数据库。现场：',dir,source,target)
await Promise.all([proxy.end(),dst.end(),admin.end()])
