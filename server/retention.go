package server

import (
	"context"
	"log"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"
)

type retentionPolicy struct {
	Enabled    bool `json:"enabled"`
	FullHours  int  `json:"fullHours"`
	HourlyDays int  `json:"hourlyDays"`
}
type retentionInput struct {
	Enabled    *bool
	FullHours  *int
	HourlyDays *int
	Confirm    bool
}
type impact struct {
	Count int64 `json:"count"`
	Bytes int64 `json:"bytes"`
}

func (input retentionInput) periods(required bool) (*retentionPolicy, error) {
	h, d := input.FullHours, input.HourlyDays
	if !required && h == nil && d == nil {
		return nil, nil
	}
	if h == nil || d == nil || *h < 1 || *h > 720 || *d < 1 || *d > 365 || *d*24 < *h {
		return nil, fail(400, "完整保留时间应为 1–720 小时，按小时保留至第 1–365 天，且不能短于完整保留时间")
	}
	return &retentionPolicy{FullHours: *h, HourlyDays: *d}, nil
}

const retentionFields = "retention_enabled, retention_full_hours, retention_hourly_days"

// Include pinned versions when ranking, but never delete pinned or current snapshots.
// A NULL hour makes a separate daily bucket even when the hourly bucket is midnight.
// Materialize narrow metadata so ranking never has to sort JSONB bodies.
// The preview also aggregates capacity from the same per-account scan.
const versionSizesSQL = `WITH sizes AS MATERIALIZED (
 SELECT v.page_id,v.version,v.created_at,v.pinned,p.head_version,pg_column_size(v.doc) AS bytes
 FROM page_versions v JOIN pages p ON p.id=v.page_id WHERE p.owner_id=$1 AND p.deleted_at IS NULL`
const candidatesSQL = `), ranked AS (
 SELECT v.*,
 row_number() OVER (PARTITION BY v.page_id,(v.created_at AT TIME ZONE 'UTC')::date,
 CASE WHEN v.created_at >= now()-$3::int*interval '24 hours' THEN extract(hour FROM v.created_at AT TIME ZONE 'UTC') END
 ORDER BY v.created_at DESC,v.version DESC) AS position
 FROM sizes v WHERE v.created_at < now()-$2::int*interval '1 hour'
), candidates AS (
 SELECT page_id,version,bytes FROM ranked WHERE position>1 AND NOT pinned AND version<>head_version
) `
const retentionTotals = "SELECT count(*),COALESCE(sum(bytes),0) "
const previewSQL = versionSizesSQL + candidatesSQL + `SELECT * FROM
 (` + retentionTotals + `FROM candidates) c CROSS JOIN (` + retentionTotals + `FROM sizes) s`
const pruneSQL = versionSizesSQL + ` AND v.created_at < now()-$2::int*interval '1 hour'` + candidatesSQL + `, removed AS (
 DELETE FROM page_versions v USING candidates c WHERE v.page_id=c.page_id AND v.version=c.version
 RETURNING v.page_id,v.version,v.request_key,v.request_hash,c.bytes
), receipts AS (
 INSERT INTO pruned_requests(page_id,version,request_key,request_hash)
 SELECT page_id,version,request_key,request_hash FROM removed WHERE request_key IS NOT NULL
) ` + retentionTotals + "FROM removed"

func (a *App) registerRetention(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/retention", a.handle(a.getRetention))
	mux.HandleFunc("PUT /api/retention", a.handle(a.setRetention))
	mux.HandleFunc("POST /api/retention/preview", a.handle(a.reviewRetention))
	mux.HandleFunc("POST /api/retention/run", a.handle(a.reviewRetention))
}
func (a *App) retention(ctx context.Context, owner string) (retentionPolicy, error) {
	var p retentionPolicy
	err := a.db.QueryRow(ctx, "SELECT "+retentionFields+" FROM users WHERE id=$1", owner).Scan(&p.Enabled, &p.FullHours, &p.HourlyDays)
	return p, err
}
func (a *App) getRetention(w http.ResponseWriter, r *http.Request) error {
	p, err := a.retention(r.Context(), ownerID(r))
	if err != nil {
		return err
	}
	return respond(w, 200, p)
}
func (a *App) setRetention(w http.ResponseWriter, r *http.Request) error {
	var input retentionInput
	if err := decode(r, &input); err != nil {
		return err
	}
	p, err := input.periods(true)
	if err != nil {
		return err
	}
	if input.Enabled == nil {
		return fail(400, "请指定是否启用自动清理")
	}
	p.Enabled = *input.Enabled
	ctx := r.Context()
	err = a.write(ctx, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `UPDATE users SET retention_enabled=$2, retention_full_hours=$3, retention_hourly_days=$4,
   retention_next_run=CASE WHEN retention_enabled<>$2 OR retention_full_hours<>$3 OR retention_hourly_days<>$4
   THEN now() ELSE retention_next_run END WHERE id=$1`, ownerID(r), p.Enabled, p.FullHours, p.HourlyDays)
		return err
	})
	if err != nil {
		return err
	}
	return respond(w, 200, p)
}
func (a *App) reviewRetention(w http.ResponseWriter, r *http.Request) error {
	var input retentionInput
	if r.ContentLength != 0 {
		if err := decode(r, &input); err != nil {
			return err
		}
	}
	p, err := input.periods(false)
	if err != nil {
		return err
	}
	ctx, owner := r.Context(), ownerID(r)
	var result impact
	if r.Pattern == "POST /api/retention/run" {
		if !input.Confirm {
			return fail(400, "请确认清理历史版本")
		}
		result, err = a.prune(ctx, owner, p, false)
	} else {
		if p == nil {
			current, e := a.retention(ctx, owner)
			if e != nil {
				return e
			}
			p = &current
		}
		var usage impact
		err = a.db.QueryRow(ctx, previewSQL, owner, p.FullHours, p.HourlyDays).
			Scan(&result.Count, &result.Bytes, &usage.Count, &usage.Bytes)
		if err != nil {
			return err
		}
		return respond(w, 200, M{"count": result.Count, "bytes": result.Bytes, "usage": usage})
	}
	if err != nil {
		return err
	}
	return respond(w, 200, result)
}
func (a *App) prune(ctx context.Context, owner string, expected *retentionPolicy, auto bool) (impact, error) {
	var result impact
	err := a.write(ctx, func(tx pgx.Tx) error {
		var p retentionPolicy
		var due bool
		err := tx.QueryRow(ctx, "SELECT "+retentionFields+",retention_next_run<=now() FROM users WHERE id=$1 FOR UPDATE", owner).Scan(&p.Enabled, &p.FullHours, &p.HourlyDays, &due)
		if err != nil {
			return err
		}
		if auto && (!p.Enabled || !due) {
			return nil
		}
		if expected != nil && (p.FullHours != expected.FullHours || p.HourlyDays != expected.HourlyDays) {
			return fail(409, "保留策略已更改，请刷新后重新预览")
		}
		if _, err = tx.Exec(ctx, "SELECT id FROM pages WHERE owner_id=$1 AND deleted_at IS NULL ORDER BY id FOR UPDATE", owner); err != nil {
			return err
		}
		if err = tx.QueryRow(ctx, pruneSQL, owner, p.FullHours, p.HourlyDays).Scan(&result.Count, &result.Bytes); err != nil {
			return err
		}
		if p.Enabled {
			_, err = tx.Exec(ctx, "UPDATE users SET retention_next_run=now()+interval '1 hour' WHERE id=$1", owner)
		}
		return err
	})
	return result, err
}
func (a *App) dueRetention(ctx context.Context) error {
	rows, err := a.db.Query(ctx, "SELECT id FROM users WHERE retention_enabled AND retention_next_run<=now()")
	if err != nil {
		return err
	}
	owners, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return err
	}
	for _, owner := range owners {
		if _, err := a.prune(ctx, owner, nil, true); err != nil {
			log.Printf("自动清理历史版本失败 (%T)", err)
		}
	}
	return nil
}
func (a *App) runRetention(ctx context.Context) {
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if err := a.dueRetention(ctx); err != nil {
				log.Printf("检查历史版本策略失败 (%T)", err)
			}
		}
	}
}
