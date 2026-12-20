import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { fail, pool, writeTransaction } from './db.mjs'
import { checkBackupId, createPackage, listPackages, verifyPackage, removeExpiredPackage } from './backup-files.mjs'

const policyFields = 'enabled,scheduled_time AS time,time_zone AS "timeZone",keep_days AS "keepDays"'
const localTime = '(now() AT TIME ZONE time_zone)'
const due = `enabled AND admin_id IS NOT NULL AND to_char(${localTime},'HH24:MI') >= scheduled_time
  AND (attempted_on IS NULL OR attempted_on < ${localTime}::date)`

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

export async function performBackup({automatic=false,admin}={}) {
  return backupSession(async client => {
    // Commit the date claim before starting the dump. An outage, crash or
    // failed export cannot create a retry loop or two copies on the same day.
    const {rows:[settings]} = automatic
      ? await client.query(`UPDATE backup_settings SET attempted_on=${localTime}::date WHERE ${due} RETURNING *`)
      : await client.query('SELECT * FROM backup_settings')
    if (!settings) return
    if (admin && settings.admin_id !== admin) throw fail(403,'仅站点管理员可创建备份')
    const id = new Date().toISOString().replace(/[:.]/g,'-')+'-'+randomUUID().slice(0,8)
    const record = (ok,message,hash) => client.query(`INSERT INTO backup_runs
      (id,instance_id,automatic,ok,message,manifest_hash) VALUES ($1,$2,$3,$4,$5,$6)`,
    [id,settings.instance_id,automatic,ok,message,hash])
    let hash
    try {
      hash = await createPackage(client,id,settings.instance_id,automatic)
      // Do not expire a previous success until its replacement passes a read-back.
      if (automatic) await verifyPackage(id,hash)
    } catch (err) {
      await record(false,'备份失败，请检查附件、备份目录权限和剩余空间。')
      throw err
    }
    await record(true,'备份成功',hash)
    if (automatic) {
      const skipped = await expireAutomatic(client,settings,id)
      if (skipped) await client.query('UPDATE backup_runs SET message=$2 WHERE id=$1',
        [id,`备份成功，${skipped} 份过期备份未能安全清理。`])
    }
    return {id}
  },true)
}

async function lastRun() {
  const {rows} = await pool.query(`SELECT r.ok,r.finished_at AS at,r.message,r.id
    FROM backup_runs r JOIN backup_settings s ON s.instance_id=r.instance_id
    ORDER BY r.finished_at DESC LIMIT 1`)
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
  if (!(await pool.query(`SELECT 1 FROM backup_settings WHERE ${due}`)).rowCount) return
  try { return await performBackup({automatic:true}) }
  catch (err) {
    if (err.statusCode !== 409) throw err
    // Another task holds the backup lock. Recheck the schedule on the next tick.
  }
}

export function startBackups(app) {
  let active
  const timer = setInterval(() => {
    if (!active) active = runDueBackup()
      .catch(err => app.log.error({err},'自动备份失败'))
      .finally(() => { active=undefined })
  },60_000)
  timer.unref()
  app.addHook('onClose', async () => {
    clearInterval(timer)
    await active
  })
}
