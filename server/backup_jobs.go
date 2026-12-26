package server

import (
	"context"
	"errors"
	"fmt"
	"log"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

const backupClock = "(now() AT TIME ZONE time_zone)"
const backupDue = `enabled AND admin_id IS NOT NULL AND to_char(` + backupClock + `,'HH24:MI') >= scheduled_time
    AND (attempted_on IS NULL OR attempted_on < ` + backupClock + `::date)`
const backupUnfinished = `SELECT id,automatic,instance_id FROM backup_runs
    WHERE finished_at IS NULL AND instance_id=(SELECT instance_id FROM backup_settings)`

func finishBackup(ctx context.Context, conn *pgx.Conn, id, message, hash string) error {
	_, err := conn.Exec(ctx, `UPDATE backup_runs SET finished_at=clock_timestamp(),
        ok=$2,message=$3,manifest_hash=nullif($4,'') WHERE id=$1 AND finished_at IS NULL`,
		id, hash != "", message, hash)
	return err
}

// The caller holds the backup lock. A crash after directory publication but
// before journal update is recoverable. Never remove older backups here.
func (s backupStore) reconcile(ctx context.Context, conn *pgx.Conn) (bool, error) {
	var id, instance string
	var automatic bool
	err := conn.QueryRow(ctx, backupUnfinished).Scan(&id, &automatic, &instance)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	message := "备份中断，未找到可校验的完整备份。请检查存储后点击「立即备份」补做。"
	hash := ""
	pkg, err := s.verify(ctx, id, "")
	if err == nil && pkg.manifest.InstanceID == instance && pkg.manifest.Automatic == automatic {
		message = "备份登记中断，已重新校验并确认备份成功。"
		hash = pkg.hash
	}
	return true, finishBackup(ctx, conn, id, message, hash)
}

func (s backupStore) expireOld(ctx context.Context, conn *pgx.Conn, instance, latest string, days int) error {
	rows, err := conn.Query(ctx, `SELECT id,manifest_hash FROM backup_runs
        WHERE instance_id=$1 AND ok AND automatic AND expired_at IS NULL AND id<>$2
        AND finished_at < now() - $3::int * interval '24 hours'`, instance, latest, days)
	if err != nil {
		return err
	}
	type record struct{ ID, Hash string }
	records, err := pgx.CollectRows(rows, pgx.RowToStructByPos[record])
	if err != nil {
		return err
	}
	skipped := 0
	for _, r := range records {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err = s.expire(ctx, r.ID, instance, r.Hash); err != nil {
			if !errors.Is(err, errMissingPackage) {
				skipped++
			}
			continue
		}
		if _, err = conn.Exec(ctx, "UPDATE backup_runs SET expired_at=clock_timestamp() WHERE id=$1", r.ID); err != nil {
			return err
		}
	}
	if skipped > 0 {
		_, err = conn.Exec(ctx, "UPDATE backup_runs SET message=$2 WHERE id=$1", latest, fmt.Sprintf("备份成功，%d 份过期备份未能安全清理。", skipped))
		return err
	}
	return nil
}

func (a *App) performBackup(ctx context.Context, automatic bool, admin string) (string, error) {
	s := a.backupStorage()
	var completed string
	err := a.backupSession(ctx, false, func(conn *pgx.Conn) error {
		if recovered, err := s.reconcile(ctx, conn); err != nil || recovered && automatic {
			return err
		}

		// Keep the backup session lock through reconciliation, readback,
		// journal updates and expiry. Only the snapshot and publication
		// require exclusive access to live database and attachment writes.
		if _, err := conn.Exec(ctx, "SELECT pg_advisory_lock(792614)"); err != nil {
			return err
		}

		// Claim the day and persist the pending run in a single statement.
		// Failure to insert the journal entry also rolls back the date claim.
		id := strings.ReplaceAll(time.Now().UTC().Format("2006-01-02T15-04-05.000Z"), ".", "-") + "-" + uuid.NewString()[:8]
		policy := "SELECT * FROM backup_settings WHERE $3::uuid IS NULL OR admin_id=$3"
		args := []any{id, automatic}
		if automatic {
			policy = "UPDATE backup_settings SET attempted_on=" + backupClock + "::date WHERE " + backupDue + " RETURNING *"
		} else if admin != "" {
			args = append(args, admin)
		} else {
			args = append(args, nil)
		}
		var instance string
		var keepDays int
		err := conn.QueryRow(ctx, `WITH policy AS (`+policy+`), claim AS (
            INSERT INTO backup_runs(id,instance_id,automatic,started_at,finished_at,ok,message)
            SELECT $1,instance_id,$2,clock_timestamp(),NULL,false,'备份进行中' FROM policy
            RETURNING instance_id
        ) SELECT instance_id,keep_days FROM policy JOIN claim USING(instance_id)`, args...).Scan(&instance, &keepDays)
		if errors.Is(err, pgx.ErrNoRows) {
			if automatic {
				return nil
			}
			return fail(403, "仅站点管理员可创建备份")
		}
		if err != nil {
			return err
		}

		hash, err := a.createBackup(ctx, conn, id, instance, automatic)
		if err == nil {
			// The published directory is self-contained and immutable.
			// Closing the dedicated session also unlocks on every error path.
			if _, err = conn.Exec(ctx, "SELECT pg_advisory_unlock(792614)"); err != nil {
				return err // publication may have succeeded; reconcile next time
			}
		}
		if err == nil && automatic {
			_, err = s.verify(ctx, id, hash)
		}
		if err != nil {
			journalErr := finishBackup(ctx, conn, id, "备份失败，请检查附件、备份目录权限和剩余空间。", "")
			return errors.Join(err, journalErr)
		}
		if err = finishBackup(ctx, conn, id, "备份成功", hash); err != nil {
			return err
		}
		completed = id
		if automatic {
			return s.expireOld(ctx, conn, instance, id, keepDays)
		}
		return nil
	})
	return completed, err
}

func (a *App) runDueBackup(ctx context.Context) (string, error) {
	var due bool
	err := a.db.QueryRow(ctx, "SELECT EXISTS (SELECT 1 FROM backup_settings WHERE "+backupDue+" OR EXISTS ("+backupUnfinished+"))").Scan(&due)
	if err != nil || !due {
		return "", err
	}
	id, err := a.performBackup(ctx, true, "")
	if errors.Is(err, errBackupBusy) {
		return "", nil
	}
	return id, err
}

func (a *App) runBackups(ctx context.Context) {
	timer := time.NewTicker(time.Minute)
	defer timer.Stop()
	for {
		if _, err := a.runDueBackup(ctx); err != nil && ctx.Err() == nil {
			log.Printf("自动备份失败: %v", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
		}
	}
}

func (a *App) backupCommand(ctx context.Context, args []string) error {
	switch {
	case len(args) == 1 && (args[0] == "backup" || args[0] == "backup-due"):
		var id string
		var err error
		if args[0] == "backup" {
			id, err = a.performBackup(ctx, false, "")
		} else {
			id, err = a.runDueBackup(ctx)
		}
		if err == nil && id != "" {
			fmt.Println(id)
		}
		return err
	case len(args) == 2 && args[0] == "verify":
		pkg, err := a.backupStorage().verify(ctx, args[1], "")
		if err != nil {
			return err
		}
		fmt.Printf("已校验 %s（%d 个独立附件文件，共 %d 字节）\n", args[1], pkg.item.Assets, pkg.item.Bytes)
		return nil
	case len(args) == 2 && args[0] == "restore":
		err := a.backupSession(ctx, true, func(conn *pgx.Conn) error { return a.restoreBackup(ctx, conn, args[1]) })
		if err == nil {
			fmt.Printf("已恢复 %s\n", args[1])
		}
		return err
	default:
		return errors.New("备份命令用法：backup | verify <备份目录名> | restore <备份目录名>")
	}
}
