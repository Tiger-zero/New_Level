import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { fail, pool, writeTransaction } from './db.mjs'
import { checkBackupId, createPackage, listPackages, verifyPackage, removeExpiredPackage } from './backup-files.mjs'

const policyFields = 'enabled,scheduled_time AS time,time_zone AS "timeZone",keep_days AS "keepDays"'
const localTime = '(now() AT TIME ZONE time_zone)'
const due = `enabled AND admin_id IS NOT NULL AND to_char(${localTime},'HH24:MI') >= scheduled_time
  AND (attempted_on IS NULL OR attempted_on < ${localTime}::date)`
const unfinished = `SELECT id,automatic,instance_id FROM backup_runs
  WHERE finished_at IS NULL AND instance_id=(SELECT instance_id FROM backup_settings)`

// Keep CLI, application replicas and verifications mutually exclusive. Use a
// dedicated session so no advisory lock can leak into the request pool.
export async function backupSession(action, maintenance = false) {
  const client = new pg.Client({connectionString:process.env.DATABASE_URL})
  client.on('error', error => console.error('备份数据库连接中断',error.code))
  try {
    await client.connect()
    const {rows:[lock]} = await client.query('SELECT pg_try_advisory_lock(792616) AS acquired')
    if (!lock.acquired) throw fail(409,'已有备份或校验任务在运行，请稍后重试')
    if (maintenance) await client.query('SELECT pg_advisory_lock(792614)')
    return await action(client)
  } finally {
    await client.end()
  }
}

async function expireAutomatic(client, settings, latest) {
  const {rows} = await client.query(`SELECT id,manifest_hash FROM backup_runs
    WHERE instance_id=$1 AND ok AND automatic AND expired_at IS NULL AND id<>$2
    AND finished_at < now() - $3::int * interval '24 hours'`,[settings.instance_id,latest,settings.keep_days])
  let skipped = 0
  for (const row of rows) {
    try {
      await removeExpiredPackage(row.id,settings.instance_id,row.manifest_hash)
      await client.query('UPDATE backup_runs SET expired_at=clock_timestamp() WHERE id=$1',[row.id])
    } catch (err) {
      // Missing, damaged, modified and unrecognized packages stay untouched.
      if (err.statusCode !== 404) skipped++
    }
  }
  return skipped
}

async function finish(client,id,message,hash) {
  await client.query(`UPDATE backup_runs SET finished_at=clock_timestamp(),ok=$2,message=$3,manifest_hash=$4
    WHERE id=$1 AND finished_at IS NULL`,[id,!!hash,message,hash])
}

// Only the holder of the backup lock can decide that the previous worker
// stopped. A crash after the atomic rename can leave a complete package.
async function reconcile(client) {
  const {rows:[run]} = await client.query(unfinished)
  if (!run) return
  let hash
  try {
    const data = await verifyPackage(run.id)
    if (data.manifest.instanceId === run.instance_id && data.manifest.automatic === run.automatic)
      hash = data.hash
  } catch (err) {
    if (![404,422].includes(err.statusCode)) throw err
  }
  // Never expire other packages during recovery. Leave cleanup to the next
  // normally completed scheduled export, even if this one passed verification.
  const message = hash ? '备份登记中断，已重新校验并确认备份成功。'
    : '备份中断，未找到可校验的完整备份。请检查存储后点击「立即备份」补做。'
  await finish(client,run.id,message,hash)
  return true
}

export async function performBackup({automatic=false,admin}={}) {
  return backupSession(async client => {
    if (await reconcile(client) && automatic) return
    const id = new Date().toISOString().replace(/[:.]/g,'-')+'-'+randomUUID().slice(0,8)
    // Claim the day and journal the run in one statement, before any file I/O.
    const policy = automatic
      ? `UPDATE backup_settings SET attempted_on=${localTime}::date WHERE ${due} RETURNING *`
      : 'SELECT * FROM backup_settings WHERE $3::uuid IS NULL OR admin_id=$3'
    const {rows:[settings]} = await client.query(`WITH policy AS (${policy}), claim AS (
      INSERT INTO backup_runs (id,instance_id,automatic,started_at,finished_at,ok,message)
      SELECT $1,instance_id,$2,clock_timestamp(),NULL,false,'备份进行中' FROM policy
      RETURNING instance_id
    ) SELECT policy.* FROM policy JOIN claim USING (instance_id)`,automatic ? [id,true] : [id,false,admin])
    if (!settings) {
      if (admin) throw fail(403,'仅站点管理员可创建备份')
      return
    }
    let hash
    try {
      hash = await createPackage(client,id,settings.instance_id,automatic)
      // Do not expire a previous success until its replacement passes a read-back.
      if (automatic) await verifyPackage(id,hash)
    } catch (err) {
      await finish(client,id,'备份失败，请检查附件、备份目录权限和剩余空间。')
      throw err
    }
    await finish(client,id,'备份成功',hash)
    if (automatic) {
      const skipped = await expireAutomatic(client,settings,id)
      if (skipped) await client.query('UPDATE backup_runs SET message=$2 WHERE id=$1',
        [id,`备份成功，${skipped} 份过期备份未能安全清理。`])
    }
    return {id}
  },true)
}

async function lastRun() {
  const {rows} = await pool.query(`SELECT r.ok,coalesce(r.finished_at,r.started_at) AS at,r.message,r.id,
    r.finished_at IS NULL AS running
    FROM backup_runs r JOIN backup_settings s ON s.instance_id=r.instance_id
    ORDER BY r.finished_at DESC NULLS FIRST LIMIT 1`)
  if (!rows.length) return null
  if (!rows[0].ok) delete rows[0].id
  return rows[0]
}

async function requireAdmin(req) {
  if (!req.user?.id) throw fail(401,'请先登录')
  const {rowCount} = await pool.query('SELECT 1 FROM backup_settings WHERE admin_id=$1',[req.user.id])
  if (!rowCount) throw fail(403,'仅站点管理员可管理整站备份')
}

export function registerBackups(app) {
  const guard = {preHandler:requireAdmin}
  app.get('/api/backups/status',guard,async () => ({last:await lastRun()}))
  app.get('/api/backups',guard,async () => {
    const {rows:[policy]} = await pool.query(`SELECT ${policyFields} FROM backup_settings`)
    return {policy,items:await listPackages(),last:await lastRun()}
  })
  app.put('/api/backups',guard,async req => {
    const {enabled,time,timeZone,keepDays} = req.body ?? {}
    if (typeof enabled !== 'boolean' || typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time) ||
        typeof timeZone !== 'string' || !timeZone || timeZone.length>100 ||
        !Number.isInteger(keepDays) || keepDays<1 || keepDays>365)
      throw fail(400,'请检查备份时间、时区和保留天数（1–365）')
    return writeTransaction(async client => {
      if (!(await client.query('SELECT 1 FROM pg_timezone_names WHERE name=$1',[timeZone])).rowCount)
        throw fail(400,'请选择有效的时区')
      const {rows} = await client.query(`UPDATE backup_settings SET enabled=$2,scheduled_time=$3,time_zone=$4,keep_days=$5
        WHERE admin_id=$1 RETURNING ${policyFields}`,[req.user.id,enabled,time,timeZone,keepDays])
      if (!rows.length) throw fail(403,'仅站点管理员可管理整站备份')
      return rows[0]
    })
  })
  app.post('/api/backups',guard,req => performBackup({admin:req.user.id}))
  app.post('/api/backups/:backupId/verify',guard,req => backupSession(async client => {
    const {backupId} = req.params
    checkBackupId(backupId)
    const {rows} = await client.query('SELECT manifest_hash FROM backup_runs WHERE id=$1 AND ok',[backupId])
    const {item:{id,assets,bytes}} = await verifyPackage(backupId,rows[0]?.manifest_hash)
    return {id,assets,bytes}
  }))
}

export async function runDueBackup() {
  if (!(await pool.query(`SELECT 1 FROM backup_settings WHERE ${due} OR EXISTS (${unfinished})`)).rowCount) return
  try { return await performBackup({automatic:true}) }
  catch (err) {
    if (err.statusCode !== 409) throw err
    // Another task holds the backup lock. Recheck the schedule on the next tick.
  }
}

export function startBackups(app) {
  let active
  const tick = () => {
    if (!active) active = runDueBackup()
      .catch(err => app.log.error({err},'自动备份失败'))
      .finally(() => { active=undefined })
  }
  tick()
  const timer = setInterval(tick,60_000)
  timer.unref()
  app.addHook('onClose', async () => {
    clearInterval(timer)
    await active
  })
}
