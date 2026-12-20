import { readFile, readdir } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'

const poolSize = 10
export const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: poolSize })
// A database restart can close idle connections; the pool opens fresh ones on demand.
pool.on('error', error => console.error('PostgreSQL 空闲连接已关闭', error.code ?? '连接中断'))
const migrations = new URL('../migrations/', import.meta.url)
export const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i
export const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode })

// A backup holds the exclusive advisory lock. Queue excess writers before
// checkout so reads and health probes still have two connections available.
let writeSlots = poolSize - 2
const writeQueue = []
export async function writeTransaction(fn, { maintenance = false } = {}) {
  if (writeSlots > 0) writeSlots--
  else await new Promise(resolve => writeQueue.push(resolve))
  let client, broken = false
  try {
    client = await pool.connect()
    await client.query('BEGIN')
    await client.query(maintenance ? 'SELECT pg_advisory_xact_lock(792614)' : 'SELECT pg_advisory_xact_lock_shared(792614)')
    const result = await fn(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => { broken = true })
    throw error
  } finally {
    // Hand the slot directly to the oldest waiter, even on checkout failure.
    const next = writeQueue.shift()
    if (next) next()
    else writeSlots++
    client?.release(broken)
  }
}

export async function migrate() {
  await writeTransaction(async client => {
    await client.query('SELECT pg_advisory_xact_lock(792615)')
    if ((await client.query("SELECT to_regnamespace('jiance_restore_in_progress') AS marker")).rows[0].marker)
      throw new Error('整站恢复未完成，已阻止启动。请检查恢复日志并使用全新数据卷重新恢复。')
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())')
    const applied = new Set((await client.query('SELECT name FROM schema_migrations')).rows.map(row => row.name))
    for (const name of (await readdir(migrations)).filter(name => name.endsWith('.sql')).sort()) {
      if (applied.has(name)) continue
      await client.query(await readFile(new URL(name, migrations), 'utf8'))
      await client.query('INSERT INTO schema_migrations(name) VALUES ($1)', [name])
    }
  })
}

// Index text at its closest block so nested lists and tables lead to a single matching paragraph.
export function inspectDoc(doc, { assignIds = false } = {}) {
  const blocks = [], assets = new Set(), seen = new Set()
  const inline = ['text','hardBreak']
  const block = ['paragraph','heading','blockquote','bulletList','orderedList','taskList','codeBlock','image','attachment','table','horizontalRule']
  const children = {
    doc:block, blockquote:block, listItem:block, taskItem:block, tableCell:block, tableHeader:block,
    paragraph:inline, heading:inline, codeBlock:['text'], bulletList:['listItem'], orderedList:['listItem'],
    taskList:['taskItem'], table:['tableRow'], tableRow:['tableCell','tableHeader'],
    text:[], hardBreak:[], image:[], attachment:[], horizontalRule:[]
  }
  const allowedMarks = new Set(['bold','italic','strike','underline','code','link'])
  const allowLink = value => {
    if (typeof value !== 'string' || /[\x00-\x20\\]/.test(value)) return false
    if (/^https?:\/\//i.test(value) || /^mailto:[^/]/i.test(value)) {
      try { new URL(value); return true } catch { return false }
    }
    const parts = /^(?:\/p\/([^/#]+))?(?:#b-([^/]+))?$/.exec(value)
    if (parts && (parts[1] || parts[2])) return (!parts[1] || uuid.test(parts[1])) && (!parts[2] || uuid.test(parts[2]))
    const asset = /^\/api\/assets\/([^/]+)$/.exec(value)
    if (asset && uuid.test(asset[1])) { assets.add(asset[1].toLowerCase()); return true }
    return false
  }
  const visit = (node, depth, parent) => {
    if (!node || typeof node !== 'object' || depth > 70 || blocks.length > 50000 || !children[parent].includes(node.type))
      throw fail(400, '正文结构不受支持')
    if (node.content !== undefined && !Array.isArray(node.content)) throw fail(400, '正文子节点无效')
    if (['listItem','taskItem'].includes(node.type) && node.content?.[0]?.type !== 'paragraph') throw fail(400,'列表项缺少段落')
    if (['blockquote','table','tableRow','tableCell','tableHeader','taskList','bulletList','orderedList'].includes(node.type) && !node.content?.length)
      throw fail(400,'块内缺少必需的子节点')
    if (node.marks !== undefined) {
      if (!Array.isArray(node.marks)) throw fail(400,'无效文字格式')
      if (node.marks.length && (!inline.includes(node.type) || parent === 'codeBlock')) throw fail(400,'此节点不允许文字格式')
      const markTypes = new Set()
      for (const mark of node.marks) {
        if (!allowedMarks.has(mark?.type) || markTypes.has(mark.type)) throw fail(400,'文字格式重复或不支持')
        if (mark.type === 'link' && !allowLink(mark.attrs?.href)) throw fail(400,'链接地址无效')
        markTypes.add(mark.type)
      }
      if (markTypes.has('code') && markTypes.size > 1) throw fail(400,'行内代码不能同时使用其他格式')
    }
    if (node.type === 'text') {
      if (typeof node.text !== 'string' || !node.text || node.text.includes('\u0000') || node.content) throw fail(400, '无效文本节点')
      return node.text
    }
    if (node.type === 'hardBreak') { if (node.content?.length) throw fail(400,'换行符不应包含正文'); return '\n' }
    if (node.attrs != null && (typeof node.attrs !== 'object' || Array.isArray(node.attrs)))
      throw fail(400, '无效块属性')
    node.attrs ??= {}
    if (assignIds && !node.attrs.id) node.attrs.id = randomUUID()
    const id = node.attrs.id
    if (typeof id !== 'string' || !uuid.test(id) || seen.has(id.toLowerCase())) throw fail(400, '块 ID 缺失、重复或无效')
    seen.add(id.toLowerCase())
    const block = { id, type: node.type, body: '' }
    blocks.push(block)
    for (const child of node.content ?? []) {
      const text = visit(child, depth + 1,node.type)
      if (child.type === 'text' || child.type === 'hardBreak') block.body += text
    }
    if (node.type === 'heading') {
      if (!Number.isInteger(node.attrs.level) || node.attrs.level < 1 || node.attrs.level > 6) throw fail(400, '标题级别不正确')
    }
    if (node.type === 'image' || node.type === 'attachment') {
      const assetUrl = node.attrs.src ?? node.attrs.href ?? ''
      const fromUrl = /^\/api\/assets\/([a-f0-9-]+)$/i.exec(assetUrl)?.[1]
      const assetId = node.attrs.assetId ?? fromUrl
      if (typeof assetId !== 'string' || !uuid.test(assetId) || (assetUrl && fromUrl?.toLowerCase() !== assetId.toLowerCase()))
        throw fail(400, '图片或附件必须是已上传的文件')
      assets.add(assetId.toLowerCase())
      block.body = node.attrs.alt || node.attrs.name || node.attrs.title || ''
      if (typeof block.body !== 'string') throw fail(400, '附件描述无效')
    }
  }
  if (doc?.type !== 'doc' || !Array.isArray(doc.content) || !doc.content.length || doc.content.some(node => ['text','hardBreak'].includes(node?.type)))
    throw fail(400, '文档格式不正确')
  for (const node of doc.content) visit(node, 0,'doc')
  return { blocks, assets }
}

// Titles below quotes, lists and tables remain part of the containing block.
export function outlineFromDoc(doc) {
  return doc.content.filter(node=>node.type === 'heading').map(heading=>({
    id:heading.attrs.id, level:heading.attrs.level,
    text:(heading.content ?? []).map(inline=>inline.type === 'hardBreak' ? '\n' : inline.text).join('')
  }))
}

export async function indexPage(client, id, owner, inspected) {
  const assetIds = [...inspected.assets]
  if (assetIds.length) {
    const found = await client.query('SELECT id FROM assets WHERE owner_id=$1 AND id=ANY($2::uuid[])', [owner, assetIds])
    if (found.rowCount !== assetIds.length) throw fail(400, '引用了不可用的附件')
  }
  await client.query('DELETE FROM blocks WHERE page_id=$1 AND NOT (blocks.id = ANY($2::uuid[]))', [id,inspected.blocks.map(block=>block.id)])
  try {
    await client.query(`WITH input AS (
        SELECT (value->>'id')::uuid AS id,ord::int AS ordinal,value->>'type' AS type,value->>'body' AS body
        FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS b(value,ord)
      ), changed AS (
        UPDATE blocks b SET ordinal=i.ordinal,type=i.type,body=i.body FROM input i
        WHERE b.id=i.id AND b.page_id=$1
          AND (b.ordinal,b.type,b.body) IS DISTINCT FROM (i.ordinal,i.type,i.body)
      )
      INSERT INTO blocks(id,page_id,ordinal,type,body)
      SELECT i.id,$1,i.ordinal,i.type,i.body FROM input i
      WHERE NOT EXISTS (SELECT 1 FROM blocks b WHERE b.page_id=$1 AND b.id=i.id)`, [id, JSON.stringify(inspected.blocks)])
  } catch (error) {
    if (error.code === '23505') throw fail(400, '块 ID 已被其他文档占用')
    throw error
  }
}

export async function rebuildIndexes() {
  return writeTransaction(async client => {
    await client.query('LOCK TABLE pages IN SHARE ROW EXCLUSIVE MODE')
    const pages = (await client.query('SELECT id, owner_id FROM pages ORDER BY id')).rows
    await client.query('DELETE FROM blocks')
    for (const page of pages) {
      const { rows } = await client.query('SELECT doc FROM page_versions JOIN pages ON (page_id, page_versions.version)=(id,pages.head_version) WHERE id=$1', [page.id])
      await indexPage(client, page.id, page.owner_id, inspectDoc(rows[0].doc))
    }
    return pages.length
  }, { maintenance:true })
}
