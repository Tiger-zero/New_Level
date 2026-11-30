// Benchmarks the production search query against a disposable C.utf8 database.
// Run with TEST_DATABASE_URL pointing to a test instance with CREATEDB privilege.
import { randomUUID } from 'node:crypto'
import pg from 'pg'

if (!process.env.TEST_DATABASE_URL) throw new Error('请设置测试实例的 TEST_DATABASE_URL')
const admin = new pg.Client({connectionString:process.env.TEST_DATABASE_URL})
await admin.connect()
const name='new_level_plan_'+randomUUID().replaceAll('-','')
let pool, client, created=false
try {
  await admin.query("CREATE DATABASE "+name+" TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'C.utf8' LC_CTYPE 'C.utf8'")
  created=true
  const url=new URL(process.env.TEST_DATABASE_URL)
  url.pathname='/'+name
  process.env.DATABASE_URL=url.href
  const db=await import('../server/db.mjs')
  const {searchQuery}=await import('../server/routes.mjs')
  pool=db.pool
  await db.migrate()
  const owner=randomUUID()
  const pages=150, paragraphs=200
  await db.writeTransaction(async c=>{
    await c.query('INSERT INTO users(id,username,password_hash) VALUES($1,$2,$3)',[owner,'检索测试','test'])
    for (let i=0;i<pages;i++) {
      const id=randomUUID()
      const doc={type:'doc',content:Array.from({length:paragraphs},(_,j)=>{
        const marker=i%10===0 && j===30 ? '电控盒安装' : '风管组件'
        return {type:'paragraph',attrs:{id:randomUUID()},content:[{type:'text',text:'第'+i+'册第'+j+'项。核对物料清单，记录本次工程的装配结果与照片编号。'+marker+'。'}]}
      })}
      await c.query('INSERT INTO pages(id,title,owner_id,position) VALUES($1,$2,$3,$4)',[id,'参考册'+i,owner,i])
      await c.query('INSERT INTO page_versions(page_id,version,doc) VALUES($1,1,$2)',[id,doc])
      await db.indexPage(c,id,owner,db.inspectDoc(doc))
    }
  })
  await pool.query('VACUUM ANALYZE pages')
  await pool.query('VACUUM ANALYZE blocks')
  client=await pool.connect()
  const runs=[]
  const planNodes = plan => [plan['Node Type']+':'+(plan['Index Name']||plan['Relation Name']||''),...(plan.Plans||[]).flatMap(planNodes)]
  async function measure(profile,term) {
    const query=searchQuery(owner,term), times=[]
    let plan, buffers
    for (let i=0;i<8;i++) {
      const res=await client.query('EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) '+query.text,query.values)
      const info=res.rows[0]['QUERY PLAN'][0]
      if (i) times.push(info['Execution Time'])
      plan=planNodes(info.Plan)
      buffers={hit:info.Plan['Shared Hit Blocks'],read:info.Plan['Shared Read Blocks']}
    }
    const hits=await client.query(query)
    if (hits.rowCount!==15) throw Error('命中数不正确')
    times.sort((a,b)=>a-b)
    runs.push({profile,term,rows:hits.rowCount,medianMs:times[3],p95Ms:times[6],buffers,plan})
  }
  for (const term of ['盒','电控','电控盒']) await measure('with-trgm',term)
  await client.query('BEGIN')
  await client.query('DROP INDEX blocks_search,pages_search')
  await measure('without-trgm','电控盒')
  await client.query('ROLLBACK')
  console.log(JSON.stringify({postgres:(await client.query('SHOW server_version')).rows[0].server_version,
    locale:'C.utf8',pages,paragraphs:pages*paragraphs,warmRuns:7,runs},null,2))
} finally {
  if(client) {await client.query('ROLLBACK');client.release()}
  if(pool) await pool.end()
  try { if(created) await admin.query('DROP DATABASE '+name) } finally { await admin.end() }
}
