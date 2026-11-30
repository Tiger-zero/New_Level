import { readFile, readdir } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'

export const pool = new Pool({ connectionString: process.env.DATABASE_URL })
const migrations = new URL('../migrations/', import.meta.url)
export const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i
export const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode })

export async function writeTransaction(fn) {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query('SELECT pg_advisory_xact_lock_shared(792614)')
    const result = await fn(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally { client.release() }
}

export async function migrate() {
  await writeTransaction(async client => {
    await client.query('SELECT pg_advisory_xact_lock(792615)')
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
  const blocks = [], outline = [], assets = new Set(), seen = new Set()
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
    if (/^https?:\/\//i.test(value) || /^mailto:[^/]/i.test(value)) return true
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
    if (node.marks !== undefined && (!Array.isArray(node.marks) || node.marks.some(mark =>
      !allowedMarks.has(mark?.type) || (mark.type === 'link' && !allowLink(mark.attrs?.href))))) throw fail(400,'无效文字格式或链接')
    if (node.type === 'text') {
      if (typeof node.text !== 'string' || !node.text || node.content) throw fail(400, '无效文本节点')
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
    if (node.content !== undefined && !Array.isArray(node.content)) throw fail(400, '正文子节点无效')
    const allText = []
    for (const child of node.content ?? []) {
      const text = visit(child, depth + 1,node.type)
      allText.push(text)
      if (child.type === 'text' || child.type === 'hardBreak') block.body += text
    }
    if (node.type === 'heading') {
      if (!Number.isInteger(node.attrs.level) || node.attrs.level < 1 || node.attrs.level > 6) throw fail(400, '标题级别不正确')
      if (depth === 0) outline.push({ id, level: node.attrs.level, text: allText.join('') })
    }
    if (node.type === 'image' || node.type === 'attachment') {
      const assetUrl = node.attrs.src ?? node.attrs.href ?? ''
      const fromUrl = /^\/api\/assets\/([a-f0-9-]+)$/i.exec(assetUrl)?.[1]
      const assetId = node.attrs.assetId ?? fromUrl
      if (!uuid.test(assetId) || (assetUrl && fromUrl?.toLowerCase() !== assetId.toLowerCase()))
        throw fail(400, '图片或附件必须是已上传的文件')
      assets.add(assetId.toLowerCase())
      block.body = node.attrs.alt || node.attrs.name || node.attrs.title || ''
      if (typeof block.body !== 'string') throw fail(400, '附件描述无效')
    }
    return allText.join('')
  }
  if (doc?.type !== 'doc' || !Array.isArray(doc.content) || !doc.content.length || doc.content.some(node => ['text','hardBreak'].includes(node?.type)))
    throw fail(400, '文档格式不正确')
  for (const node of doc.content) visit(node, 0,'doc')
  return { blocks, outline, assets }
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
  })
}
