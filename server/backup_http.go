package server

import (
	"context"
	"errors"
	"net/http"
	"regexp"
	"time"

	"github.com/jackc/pgx/v5"
)

type backupPolicy struct {
	Enabled  *bool  `json:"enabled"`
	Time     string `json:"time"`
	TimeZone string `json:"timeZone"`
	KeepDays int    `json:"keepDays"`
}

type backupRun struct {
	OK      bool      `json:"ok"`
	At      time.Time `json:"at"`
	Message string    `json:"message"`
	Running bool      `json:"running"`
	ID      string    `json:"id,omitempty"`
}

func (a *App) lastBackup(ctx context.Context) (*backupRun, error) {
	var run backupRun
	err := a.db.QueryRow(ctx, `SELECT r.ok,coalesce(r.finished_at,r.started_at),r.message,r.finished_at IS NULL,
          CASE WHEN r.ok THEN r.id ELSE '' END
        FROM backup_runs r JOIN backup_settings s ON s.instance_id=r.instance_id
        ORDER BY r.finished_at DESC NULLS FIRST LIMIT 1`).Scan(&run.OK, &run.At, &run.Message, &run.Running, &run.ID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	return &run, err
}

const backupDenied = "仅站点管理员可管理整站备份"

func (a *App) registerBackups(mux *http.ServeMux) {
	register := func(pattern string, fn handler) {
		mux.HandleFunc(pattern, a.handle(func(w http.ResponseWriter, r *http.Request) error {
			var allowed bool
			err := a.db.QueryRow(r.Context(), "SELECT EXISTS (SELECT 1 FROM backup_settings WHERE admin_id=$1)", ownerID(r)).Scan(&allowed)
			if err != nil {
				return err
			}
			if !allowed {
				return fail(403, backupDenied)
			}
			return fn(w, r)
		}))
	}
	register("GET /api/backups/status", a.backupStatus)
	register("GET /api/backups", a.getBackups)
	register("PUT /api/backups", a.setBackupPolicy)
	register("POST /api/backups", a.postBackup)
	register("POST /api/backups/{backupId}/verify", a.verifyBackup)
}

func (a *App) backupStatus(w http.ResponseWriter, r *http.Request) error {
	last, err := a.lastBackup(r.Context())
	if err != nil {
		return err
	}
	return respond(w, 200, M{"last": last})
}

func (a *App) getBackups(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	var p backupPolicy
	err := a.db.QueryRow(ctx, "SELECT enabled,scheduled_time,time_zone,keep_days FROM backup_settings").Scan(&p.Enabled, &p.Time, &p.TimeZone, &p.KeepDays)
	if err != nil {
		return err
	}
	items, err := a.backupStorage().list(ctx)
	if err != nil {
		return err
	}
	last, err := a.lastBackup(ctx)
	if err != nil {
		return err
	}
	return respond(w, 200, M{"policy": p, "items": items, "last": last})
}

var backupTimePattern = regexp.MustCompile(`^([01][0-9]|2[0-3]):[0-5][0-9]$`)

func (a *App) setBackupPolicy(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	var p backupPolicy
	if err := decode(r, &p); err != nil {
		return err
	}
	if p.Enabled == nil || !backupTimePattern.MatchString(p.Time) || len(p.TimeZone) == 0 || len(p.TimeZone) > 100 ||
		p.KeepDays < 1 || p.KeepDays > 365 {
		return fail(400, "请检查备份时间、时区和保留天数（1–365）")
	}
	err := a.write(ctx, func(tx pgx.Tx) error {
		// Expiry uses the policy captured at the start of the backup.
		// Never acknowledge a new policy while the old one can still
		// delete packages. Don't wait here: the job locks in reverse order.
		var acquired bool
		if err := tx.QueryRow(ctx, "SELECT pg_try_advisory_xact_lock(792616)").Scan(&acquired); err != nil {
			return err
		}
		if !acquired {
			return fail(409, errBackupBusy.Error())
		}
		var valid bool
		if err := tx.QueryRow(ctx, "SELECT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name=$1)", p.TimeZone).Scan(&valid); err != nil {
			return err
		}
		if !valid {
			return fail(400, "请选择有效的时区")
		}
		updated, err := tx.Exec(ctx, `UPDATE backup_settings SET enabled=$2,scheduled_time=$3,time_zone=$4,keep_days=$5
            WHERE admin_id=$1`, ownerID(r), *p.Enabled, p.Time, p.TimeZone, p.KeepDays)
		if err != nil {
			return err
		}
		if updated.RowsAffected() != 1 {
			return fail(403, backupDenied)
		}
		return nil
	})
	if err != nil {
		return err
	}
	return respond(w, 200, p)
}

func (a *App) postBackup(w http.ResponseWriter, r *http.Request) error {
	id, err := a.performBackup(r.Context(), false, ownerID(r))
	if errors.Is(err, errBackupBusy) {
		return fail(409, err.Error())
	}
	if err != nil {
		return err
	}
	return respond(w, 200, M{"id": id})
}

func (a *App) verifyBackup(w http.ResponseWriter, r *http.Request) error {
	id, ctx := r.PathValue("backupId"), r.Context()
	if !backupIDPattern.MatchString(id) {
		return fail(400, errInvalidBackupID.Error())
	}
	var receipt backupReceipt
	err := a.backupSession(ctx, false, func(conn *pgx.Conn) error {
		var hash string
		err := conn.QueryRow(ctx, "SELECT manifest_hash FROM backup_runs WHERE id=$1 AND ok", id).Scan(&hash)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		pkg, err := a.backupStorage().verify(ctx, id, hash)
		if err != nil {
			return err
		}
		receipt = pkg.item.backupReceipt
		return nil
	})
	switch {
	case errors.Is(err, errMissingPackage):
		return fail(404, err.Error())
	case errors.Is(err, errInvalidPackage):
		return fail(422, err.Error())
	case errors.Is(err, errBackupBusy):
		return fail(409, err.Error())
	case err != nil:
		return err
	}
	return respond(w, 200, receipt)
}
