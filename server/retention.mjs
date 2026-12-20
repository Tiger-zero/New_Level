import { fail, pool, writeTransaction } from './db.mjs'

const fields = `retention_enabled AS enabled, retention_full_hours AS "fullHours",
  retention_hourly_days AS "hourlyDays"`

function periods(body) {
  const {fullHours, hourlyDays} = body ?? {}
  if (!Number.isInteger(fullHours) || fullHours < 1 || fullHours > 720 ||
      !Number.isInteger(hourlyDays) || hourlyDays < 1 || hourlyDays > 365 ||
      hourlyDays * 24 < fullHours) {
    throw fail(400,'完整保留时间应为 1–720 小时，按小时保留至第 1–365 天，且不能短于完整保留时间')
  }
  return {fullHours, hourlyDays}
}

function optionalPeriods(body) {
  return body?.fullHours === undefined && body?.hourlyDays === undefined ? null : periods(body)
}

async function getPolicy(owner) {
  const {rows} = await pool.query(`SELECT ${fields} FROM users WHERE id=$1`, [owner])
  if (!rows.length) throw fail(404,'账号不存在')
  return rows[0]
}

// Rank every version, including protected ones. A null hour is a daily bucket,
// distinct from the midnight hourly bucket even on the same UTC date.
const candidates = `WITH ranked AS (
  SELECT v.page_id, v.version, v.pinned, p.head_version, pg_column_size(v.doc) AS bytes,
    row_number() OVER (
      PARTITION BY v.page_id, (v.created_at AT TIME ZONE 'UTC')::date,
        CASE WHEN v.created_at >= now() - $3::int * interval '24 hours'
          THEN extract(hour FROM v.created_at AT TIME ZONE 'UTC') END
      ORDER BY v.created_at DESC, v.version DESC
    ) AS position
  FROM page_versions v JOIN pages p ON p.id=v.page_id
  WHERE p.owner_id=$1 AND p.deleted_at IS NULL AND v.created_at < now() - $2::int * interval '1 hour'
), candidates AS (
  SELECT page_id, version, bytes FROM ranked
  WHERE position > 1 AND NOT pinned AND version <> head_version
)`
const totals = 'SELECT count(*)::float8 AS count, coalesce(sum(bytes),0)::float8 AS bytes'
const prune = `${candidates}, removed AS (
  DELETE FROM page_versions v USING candidates c
  WHERE v.page_id=c.page_id AND v.version=c.version
  RETURNING v.page_id, v.version, v.request_key, v.request_hash, c.bytes
), receipts AS (
  INSERT INTO pruned_requests (page_id,version,request_key,request_hash)
    SELECT page_id,version,request_key,request_hash FROM removed WHERE request_key IS NOT NULL
) ${totals} FROM removed`

async function run(owner, {expected, automatic = false}) {
  return writeTransaction(async client => {
    // The shared maintenance lock excludes backups. Lock in tree-operation order:
    // user first (including policy changes), then pages (including saves and pins).
    const {rows:[policy]} = await client.query(`SELECT ${fields}, retention_next_run <= now() AS due
      FROM users WHERE id=$1 FOR UPDATE`, [owner])
    if (!policy) throw fail(404,'账号不存在')
    if (automatic && (!policy.enabled || !policy.due)) return
    if (expected && (expected.fullHours !== policy.fullHours || expected.hourlyDays !== policy.hourlyDays))
      throw fail(409,'保留策略已更改，请刷新后重新预览')
    await client.query('SELECT id FROM pages WHERE owner_id=$1 AND deleted_at IS NULL ORDER BY id FOR UPDATE', [owner])
    const {rows} = await client.query(prune, [owner,policy.fullHours,policy.hourlyDays])
    if (policy.enabled)
      await client.query("UPDATE users SET retention_next_run=now()+interval '1 hour' WHERE id=$1", [owner])
    return rows[0]
  })
}

export function registerRetention(app) {
  app.get('/api/retention', req => getPolicy(req.user.id))
  app.put('/api/retention', async req => {
    const {fullHours,hourlyDays} = periods(req.body)
    const {enabled} = req.body
    if (typeof enabled !== 'boolean') throw fail(400,'请指定是否启用自动清理')
    return writeTransaction(async client => {
      const {rows} = await client.query(`UPDATE users SET retention_enabled=$2, retention_full_hours=$3,
        retention_hourly_days=$4, retention_next_run=CASE
          WHEN retention_enabled<>$2 OR retention_full_hours<>$3 OR retention_hourly_days<>$4 THEN now()
          ELSE retention_next_run END
        WHERE id=$1 RETURNING ${fields}`, [req.user.id,enabled,fullHours,hourlyDays])
      if (!rows.length) throw fail(404,'账号不存在')
      return rows[0]
    })
  })
  app.post('/api/retention/preview', async req => {
    const owner = req.user.id
    const {fullHours,hourlyDays} = optionalPeriods(req.body) ?? await getPolicy(owner)
    const {rows} = await pool.query(`${candidates} ${totals} FROM candidates`, [owner,fullHours,hourlyDays])
    return rows[0]
  })
  app.post('/api/retention/run', async req => {
    if (req.body?.confirm !== true) throw fail(400,'请确认清理历史版本')
    return run(req.user.id, {expected:optionalPeriods(req.body)})
  })
}

// Multiple app instances can observe the same due account. Recheck under the
// user lock in run() and advance the schedule in the same transaction as pruning.
export async function runDueRetention(log) {
  const {rows} = await pool.query('SELECT id FROM users WHERE retention_enabled AND retention_next_run <= now()')
  for (const {id} of rows) {
    try {
      const result = await run(id,{automatic:true})
      if (result?.count) log.info(result,'已自动清理历史版本')
    } catch (err) {
      log.error({err},'自动清理历史版本失败')
    }
  }
}

export function startRetention(app) {
  let active
  const timer = setInterval(() => {
    if (!active) active = runDueRetention(app.log)
      .catch(err => app.log.error({err},'检查历史保留策略失败'))
      .finally(() => { active = undefined })
  }, 60_000)
  timer.unref()
  app.addHook('onClose', async () => {
    clearInterval(timer)
    await active
  })
}
