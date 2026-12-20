import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, open, rename, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import multipart from '@fastify/multipart'
import { pool, writeTransaction, inspectDoc, outlineFromDoc, indexPage, uuid, fail } from './db.mjs'
import { registerRetention } from './retention.mjs'
import { registerBackups } from './backups.mjs'

const fields = 'p.id,p.title,p.parent_id AS "parentId",p.deleted_at AS "deletedAt",p.position::float8,p.head_version AS version'
const headJoin = 'JOIN page_versions r ON (r.page_id,r.version)=(p.id,p.head_version)'
// Restoring a backup starts a new instance, even when page IDs and versions repeat.
const instanceField = '(SELECT instance_id FROM backup_settings) AS "instanceId"'
const idParam = id => { if (typeof id !== 'string' || !uuid.test(id)) throw fail(400, '无效的 ID'); return id.toLowerCase() }
function titleValue(title) {
  if (typeof title !== 'string' || !title.trim() || title.trim().length > 300) throw fail(400, '页名应为 1 到 300 个字符')
  return title.trim()
}
async function treeLock(client, owner) {
  // Serialize hierarchy operations for one account, including concurrent A→B and B→A moves.
  await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [owner])
}
async function checkParent(client, owner, parent, moving) {
  if (parent == null) return
  idParam(parent)
  const ancestors = await client.query(`WITH RECURSIVE chain AS (
    SELECT id,parent_id FROM pages WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL
    UNION ALL SELECT p.id,p.parent_id FROM pages p JOIN chain c ON p.id=c.parent_id
  ) SELECT id FROM chain`, [parent, owner])
  if (!ancestors.rowCount) throw fail(400, '父页面不可用')
  if (ancestors.rows.some(row => row.id === moving)) throw fail(400, '不能移入自身或子页面')
}
async function nextPosition(client, owner, parent) {
  const result = await client.query('SELECT COALESCE(max(position),0)+1 AS position FROM pages WHERE owner_id=$1 AND parent_id IS NOT DISTINCT FROM $2::uuid', [owner,parent])
  return result.rows[0].position
}
async function current(client, owner, id) {
  const { rows } = await client.query(`SELECT ${fields},${instanceField},r.doc,concat(r.created_at::text,'/',r.request_key,'/',r.request_hash) AS "cacheTag" FROM pages p ${headJoin}
    WHERE p.id=$1 AND p.owner_id=$2 AND p.deleted_at IS NULL`, [id, owner])
  if (!rows.length) throw fail(404, '页面不存在')
  return rows[0]
}
async function syncContent(request, reply, restoreVersion) {
  const { baseVersion, baseInstanceId, key, doc } = request.body ?? {}
  if (!Number.isSafeInteger(baseVersion) || baseVersion < 1 || typeof key !== 'string' || !key || key.length > 128)
    throw fail(400,'缺少基线版本或有效的请求键')
  const owner = request.user.id, id = idParam(request.params.id)
  const hash = createHash('sha256').update(JSON.stringify([baseVersion,restoreVersion ?? null,restoreVersion ? null : doc])).digest('hex')
  const result = await writeTransaction(async client => {
    const {rows:[locked]} = await client.query(`SELECT head_version,${instanceField} FROM pages
      WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL FOR UPDATE`, [id,owner])
    if (!locked) throw fail(404,'页面不存在')
    async function conflict(message) {
      const {version,instanceId,doc} = await current(client,owner,id)
      return {message,version,instanceId,doc}
    }
    // Check the instance before replay. The restored database may even contain
    // a matching request key, which cannot acknowledge a different timeline.
    if (!baseInstanceId || baseInstanceId !== locked.instanceId)
      return conflict('无法确认草稿所属的站点，请重新加载并核对正文。')
    const {rows:[replay]} = await client.query(`SELECT version,request_hash,false AS pruned FROM page_versions WHERE page_id=$1 AND request_key=$2
      UNION ALL SELECT version,request_hash,true FROM pruned_requests WHERE page_id=$1 AND request_key=$2`, [id,key])
    if (replay && replay.request_hash !== hash) throw fail(400,'请求键已用于其他内容')
    // A retry acknowledges the original write, which may no longer be the head.
    if (replay && !replay.pruned)
      return {version:replay.version,headVersion:locked.head_version}
    // Acknowledging a pruned write as saved would discard the last offline
    // copy. Keep the original request key consumed and offer the current head.
    if (replay || locked.head_version !== baseVersion)
      return conflict(replay ? `已提交的 v${replay.version} 已被清理，请核对服务器最新版本` : '服务器已有新版本')
    let content = doc
    if (restoreVersion) {
      const previous = await client.query('SELECT doc FROM page_versions WHERE page_id=$1 AND version=$2', [id,restoreVersion])
      if (!previous.rowCount) throw fail(404,'历史版本不存在')
      content = previous.rows[0].doc
    }
    const inspected = inspectDoc(content,{assignIds:true})
    await indexPage(client,id,owner,inspected)
    const version = baseVersion + 1
    await client.query('INSERT INTO page_versions(page_id,version,doc,request_key,request_hash) VALUES($1,$2,$3,$4,$5)',[id,version,content,key,hash])
    await linkAssets(client,id,version,inspected.assets)
    await client.query('UPDATE pages SET head_version=$2,updated_at=now() WHERE id=$1',[id,version])
    return { version }
  })
  if (result.message) return reply.code(409).send(result)
  return result
}
async function linkAssets(client,id,version,assets) {
  if (assets.size) await client.query('INSERT INTO version_assets(page_id,version,asset_id) SELECT $1,$2,unnest($3::uuid[])',[id,version,[...assets]])
}
function positiveVersion(raw) {
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 1 || n > 2147483647) throw fail(400,'无效的版本号')
  return n
}
function searchPattern(s) { return '%' + s.replace(/[\\%_]/g,'\\$&') + '%' }

export function searchQuery(owner, term) {
  const useTrigrams = [...term].length >= 3
  // No three-character token can narrow a one- or two-character substring.
  const predicate = column => useTrigrams
    ? `lower(${column}) LIKE lower($2::text)`
    : `strpos(lower(${column}),lower($2::text))>0`
  return {text:`SELECT id AS "pageId","blockId",title,text FROM (
      SELECT p.id,NULL::uuid AS "blockId",p.title,p.title AS text,0 AS priority,0 AS ordinal
      FROM pages p WHERE p.owner_id=$1 AND p.deleted_at IS NULL AND ${predicate('p.title')}
      UNION ALL
      SELECT p.id,b.id,p.title,substring(b.body FROM GREATEST(1,strpos(lower(b.body),lower($3::text))-24) FOR 125),1,b.ordinal
      FROM blocks b JOIN pages p ON b.page_id=p.id
      WHERE p.owner_id=$1 AND p.deleted_at IS NULL AND ${predicate('b.body')}
    ) hits ORDER BY priority,title,id,ordinal LIMIT 100`,values:[owner,useTrigrams ? searchPattern(term) : term,term]}
}

export default async function routes(app) {
  const assetRoot = process.env.ASSET_DIR || '/data/assets'
  const maxSize = Number(process.env.MAX_UPLOAD_BYTES || 50 * 1024 * 1024)
  const tempDir = join(assetRoot,'.incoming')
  await app.register(multipart,{limits:{files:1,fileSize:maxSize,parts:2}})
  const url = process.env.REDIS_URL
  let redis
  if (url) {
    const {default: Redis} = await import('ioredis')
    redis = new Redis(url,{
      enableOfflineQueue:false, maxRetriesPerRequest:0, commandTimeout:150, connectTimeout:500,
      retryStrategy: attempt => Math.min(250*attempt,5000)
    })
    redis.on('error',() => {}) // Do not log credentials. Reads fall back immediately.
    let available
    redis.on('ready',() => {
      if (available !== true) app.log.info('Redis 大纲缓存已连接')
      available = true
    })
    redis.on('close',() => {
      if (available !== false) app.log.info('Redis 大纲缓存不可用，直接读取正文')
      available = false
    })
    app.addHook('onClose',async () => { redis.disconnect() })
  }
  app.addHook('preHandler',async request => {
    if (!request.user?.id) throw fail(401,'请先登录')
    if (request.params.id) request.params.id = idParam(request.params.id)
  })

  app.get('/api/pages',async req => (await pool.query(`SELECT ${fields} FROM pages p WHERE owner_id=$1 ORDER BY p.position,p.id`,[req.user.id])).rows)
  app.post('/api/pages',async (req,reply) => {
    const {title,parentId=null,doc={type:'doc',content:[{type:'paragraph'}]}} = req.body ?? {}
    const name = titleValue(title), owner = req.user.id
    const inspected = inspectDoc(doc,{assignIds:true})
    const result = await writeTransaction(async client => {
      await treeLock(client,owner)
      await checkParent(client,owner,parentId)
      const pos = await nextPosition(client,owner,parentId)
      const {rows} = await client.query(`INSERT INTO pages(owner_id,parent_id,position,title) VALUES($1,$2,$3,$4) RETURNING id,${instanceField}`,[owner,parentId,pos,name])
      const id = rows[0].id
      await indexPage(client,id,owner,inspected)
      await client.query('INSERT INTO page_versions(page_id,version,doc) VALUES($1,1,$2)',[id,doc])
      await linkAssets(client,id,1,inspected.assets)
      return {id,version:1,instanceId:rows[0].instanceId}
    })
    return reply.code(201).send(result)
  })
  app.get('/api/pages/:id',async req => {
    const {cacheTag,...page} = await current(pool,req.user.id,req.params.id)
    const k = 'outline:v1:'+page.id+':'+page.version
    let outline
    if (redis?.status === 'ready') {
      try {
        const raw = await redis.get(k)
        const cached = raw && JSON.parse(raw)
        // A restored database may later reuse version numbers in a different history.
        if (cached && cached.tag === cacheTag && Array.isArray(cached.outline)) outline = cached.outline
      } catch { /* PostgreSQL can supply the same outline. */ }
    }
    if (!outline) {
      outline = outlineFromDoc(page.doc)
      if (redis?.status === 'ready') void redis.set(k,JSON.stringify({tag:cacheTag,outline}),'EX',600).catch(()=>{})
    }
    return {...page,outline}
  })
  app.patch('/api/pages/:id',async req => {
    const id=req.params.id, owner=req.user.id, body=req.body ?? {}
    return writeTransaction(async client => {
      await treeLock(client,owner)
      const page = await current(client,owner,id)
      const parent = Object.hasOwn(body,'parentId') ? body.parentId : page.parentId
      await checkParent(client,owner,parent,id)
      const name = Object.hasOwn(body,'title') ? titleValue(body.title) : page.title
      let pos = parent === page.parentId ? page.position : await nextPosition(client,owner,parent)
      if (Object.hasOwn(body,'position')) {
        if (!Number.isSafeInteger(body.position) || body.position < 0) throw fail(400,'无效排序位置')
        const siblings = (await client.query('SELECT id FROM pages WHERE id<>$1 AND owner_id=$2 AND parent_id IS NOT DISTINCT FROM $3::uuid AND deleted_at IS NULL ORDER BY position,id',[id,owner,parent])).rows.map(row=>row.id)
        siblings.splice(body.position,0,id)
        await client.query('UPDATE pages p SET position=s.ord FROM unnest($1::uuid[]) WITH ORDINALITY s(id,ord) WHERE s.id=p.id',[siblings])
        pos=siblings.indexOf(id)+1
      }
      await client.query('UPDATE pages SET title=$1,parent_id=$2,position=$3,updated_at=now() WHERE id=$4',[name,parent,pos,id])
      return {id}
    })
  })
  app.delete('/api/pages/:id',async req => writeTransaction(async client => {
    const owner=req.user.id,id=req.params.id
    await treeLock(client,owner)
    const result = await client.query(`WITH RECURSIVE tree AS (
      SELECT id FROM pages WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL
      UNION ALL SELECT p.id FROM pages p JOIN tree ON p.parent_id=tree.id WHERE p.deleted_at IS NULL
    ) UPDATE pages SET deleted_at=now(),delete_batch=$3 WHERE id IN (SELECT id FROM tree)`,[id,owner,randomUUID()])
    if (!result.rowCount) throw fail(404,'页面不存在')
    return {deleted:result.rowCount}
  }))
  app.post('/api/pages/:id/restore', async req => writeTransaction(async client => {
    const owner=req.user.id,id=req.params.id
    await treeLock(client,owner)
    const data = await client.query('SELECT parent_id,delete_batch FROM pages WHERE id=$1 AND owner_id=$2 AND deleted_at IS NOT NULL',[id,owner])
    if (!data.rowCount) throw fail(404,'回收站中没有此页')
    const row=data.rows[0]
    let parent=row.parent_id
    if (parent && !(await client.query('SELECT id FROM pages WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL',[parent,owner])).rowCount) {
      parent=null
      await client.query('UPDATE pages SET parent_id=NULL,position=$2 WHERE id=$1',[id,await nextPosition(client,owner,null)])
    }
    const restored=await client.query(`WITH RECURSIVE tree AS (SELECT id FROM pages WHERE id=$1
      UNION ALL SELECT p.id FROM pages p JOIN tree ON p.parent_id=tree.id WHERE p.delete_batch=$2 AND p.owner_id=$3)
      UPDATE pages SET deleted_at=NULL,delete_batch=NULL WHERE id IN (SELECT id FROM tree) RETURNING id`,[id,row.delete_batch,owner])
    // The restored root wins its old slot. Within each affected sibling group
    // enforce next = max(old, previous + 1), preserving gaps for other trash items.
    await client.query(`WITH ranked AS (
      SELECT id,parent_id,position,
        row_number() OVER (PARTITION BY parent_id ORDER BY position,(id=$1) DESC,id) AS ord
      FROM pages WHERE owner_id=$2 AND deleted_at IS NULL
        AND (parent_id IS NOT DISTINCT FROM $3::uuid OR parent_id=ANY($4::uuid[]))
    ), repaired AS (
      SELECT id,ord + max(position-ord) OVER (PARTITION BY parent_id ORDER BY ord) AS pos FROM ranked
    ) UPDATE pages p SET position=r.pos FROM repaired r WHERE p.id=r.id AND p.position<>r.pos`,
      [id,owner,parent,restored.rows.map(p=>p.id)])
    return {id,restored:restored.rowCount}
  }))
  app.put('/api/pages/:id/content',(req,reply)=>syncContent(req,reply))
  registerRetention(app)
  registerBackups(app)
  app.get('/api/pages/:id/history',async req=>{
    const { before, limit } = req.query
    const cursor = before === undefined ? null : positiveVersion(before)
    const size = limit === undefined ? (cursor === null ? null : 50) : positiveVersion(limit)
    if (size > 200) throw fail(400,'每次最多读取 200 个版本')
    return (await pool.query(`SELECT r.version,r.created_at AS "createdAt",r.pinned
      FROM page_versions r JOIN pages p ON p.id=r.page_id
      WHERE p.id=$1 AND p.owner_id=$2 AND p.deleted_at IS NULL AND ($3::int IS NULL OR r.version < $3)
      ORDER BY r.version DESC LIMIT $4`,[req.params.id,req.user.id,cursor,size])).rows
  })
  app.patch('/api/pages/:id/history/:version',async req=>{
    const version=positiveVersion(req.params.version), pinned=req.body?.pinned
    if (typeof pinned !== 'boolean') throw fail(400,'请指定是否保护此版本')
    return writeTransaction(async client=>{
      const page=await client.query('SELECT id FROM pages WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL FOR UPDATE',[req.params.id,req.user.id])
      if (!page.rowCount) throw fail(404,'页面不存在')
      const {rows}=await client.query('UPDATE page_versions SET pinned=$3 WHERE page_id=$1 AND version=$2 RETURNING version,pinned',[req.params.id,version,pinned])
      if (!rows.length) throw fail(404,'历史版本不存在')
      return rows[0]
    })
  })
  app.get('/api/pages/:id/history/:version',async req=>{
    const {rows}=await pool.query(`SELECT r.doc,r.version,r.created_at AS "createdAt",r.pinned FROM page_versions r JOIN pages p ON p.id=r.page_id
      WHERE p.id=$1 AND p.owner_id=$2 AND p.deleted_at IS NULL AND r.version=$3`,[req.params.id,req.user.id,positiveVersion(req.params.version)])
    if (!rows.length) throw fail(404,'历史版本不存在')
    return rows[0]
  })
  app.post('/api/pages/:id/history/:version/restore',(req,reply)=>syncContent(req,reply,positiveVersion(req.params.version)))
  app.get('/api/search', async req=>{
    const q = req.query.q
    if (typeof q !== 'string' || !q.trim()) return []
    if (q.length>500) throw fail(400,'搜索词过长')
    const result=await pool.query(searchQuery(req.user.id,q.trim()))
    return result.rows
  })
  app.post('/api/assets', async (req,reply)=>{
    const file=await req.file()
    if (!file || !file.filename) throw fail(400,'请选择附件')
    const name=basename(file.filename.replaceAll('\\','/')).slice(0,240)
    const asset = await writeTransaction(async client => {
      await mkdir(tempDir,{recursive:true})
      const tmp = join(tempDir,randomUUID())
      const hash = createHash('sha256')
      let size = 0
      try {
        const count = new Transform({
          transform(chunk,_encoding,done) {
            size += chunk.length
            hash.update(chunk)
            done(null,chunk)
          }
        })
        await pipeline(file.file,count,createWriteStream(tmp,{flags:'wx'}))
        if (file.file.truncated) throw fail(413,'文件超过大小限制')
        const sha=hash.digest('hex')
        const syncFile=await open(tmp,'r')
        try { await syncFile.sync() } finally { await syncFile.close() }
        const dir=join(assetRoot,sha.slice(0,2))
        await mkdir(dir,{recursive:true})
        await rename(tmp,join(dir,sha.slice(2)))
        for (const path of [dir,assetRoot]) {
          const handle=await open(path,'r')
          try { await handle.sync() } finally { await handle.close() }
        }
        return (await client.query('INSERT INTO assets(owner_id,name,mime,size,sha256) VALUES($1,$2,$3,$4,$5) RETURNING id,name,mime',[req.user.id,name,file.mimetype,size,sha])).rows[0]
      } finally { await rm(tmp,{force:true}) }
    })
    return reply.code(201).send(asset)
  })
  app.get('/api/assets/:id',async(req,reply)=>{
    const {rows}=await pool.query('SELECT name,mime,size,sha256 FROM assets WHERE id=$1 AND owner_id=$2',[req.params.id,req.user.id])
    if (!rows.length) throw fail(404,'附件不存在')
    const a=rows[0]
    const inline=new Set(['image/png','image/jpeg','image/gif','image/webp','image/avif']).has(a.mime)
    reply.header('Content-Type',inline ? a.mime : 'application/octet-stream')
      .header('Content-Disposition',(inline?'inline':'attachment')+"; filename*=UTF-8''"+encodeURIComponent(a.name).replace(/['()*]/g,c=>'%'+c.charCodeAt(0).toString(16)))
      .header('X-Asset-Type',/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(a.mime) ? a.mime : 'application/octet-stream')
      .header('X-Content-Type-Options','nosniff').header('Cache-Control','private, no-store').header('Content-Length',a.size)
    return reply.send(createReadStream(join(assetRoot,a.sha256.slice(0,2),a.sha256.slice(2))))
  })
}
