package server

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"
)

func validTaskAttribute(name, value string) bool {
	if value == "" {
		return true
	}
	switch name {
	case "taskState":
		return value == "doing" || value == "cancelled"
	case "taskDate":
		d, err := time.Parse(time.DateOnly, value)
		return err == nil && d.Year() > 0
	}
	return false
}

func (v *docInspector) inspectTask(pos int, attrs M) error {
	b := &v.blocks[pos]
	if value, exists := attrs["checked"]; exists {
		var ok bool
		if b.Checked, ok = value.(bool); !ok {
			return fail(400, "待办勾选状态无效")
		}
	}
	field := func(key string, dest *string, missing *[]string) bool {
		value, exists := attrs[key]
		if !exists {
			*missing = append(*missing, b.ID)
			return true
		}
		s, ok := value.(string)
		if !ok || !validTaskAttribute(key, s) {
			return false
		}
		*dest = s
		return true
	}
	if !field("taskState", &b.TaskState, &v.noTaskState) || !field("taskDate", &b.TaskDate, &v.noTaskDate) {
		return fail(400, "待办状态或日期无效")
	}
	return nil
}

// Legacy editors lose unknown task attributes when serializing a document.
// New editors explicitly send "" to clear an existing field. Reject only
// writes that would erase a value on a surviving task by omission.
func (d document) checkTaskFields(ctx context.Context, tx pgx.Tx, page string) error {
	var lost bool
	err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT FROM blocks WHERE page_id=$1 AND type='taskItem' AND
	  ((task_state<>'' AND id=ANY($2::text[]::uuid[])) OR (task_date<>'' AND id=ANY($3::text[]::uuid[]))))`,
		page, d.noTaskState, d.noTaskDate).Scan(&lost)
	if err != nil {
		return err
	}
	if lost {
		return fail(400, "当前客户端缺少待办状态或日期，请保留草稿并刷新后再编辑")
	}
	return nil
}

func (a *App) registerTasks(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/tasks", a.handle(a.listTasks))
	mux.HandleFunc("GET /api/tasks/reminders", a.handle(a.countReminders))
	mux.HandleFunc("PUT /api/tasks/{id}/reminder", a.handle(a.setReminder))
}

func (a *App) countReminders(w http.ResponseWriter, r *http.Request) error {
	var count int
	err := a.db.QueryRow(r.Context(), `SELECT count(*) FROM task_reminders r JOIN pages p ON p.id=r.page_id
	      JOIN blocks b ON (b.page_id,b.id)=(r.page_id,r.block_id)
	      WHERE p.owner_id=$1 AND p.deleted_at IS NULL AND r.remind_at<=now()
	      AND b.type='taskItem' AND NOT b.task_done AND b.task_state<>'cancelled'`, ownerID(r)).Scan(&count)
	if err != nil {
		return err
	}
	return respond(w, 200, M{"count": count})
}

// Reminders are private and keyed by the source block rather than by the
// document version. Reading or dismissing one never creates a new version.
func (a *App) setReminder(w http.ResponseWriter, r *http.Request) error {
	var body struct {
		PageID   string     `json:"pageId"`
		RemindAt *time.Time `json:"remindAt"`
		Previous *time.Time `json:"previous"`
	}
	if err := decode(r, &body); err != nil {
		return err
	}
	if !validUUID(body.PageID) || (body.RemindAt != nil && (body.RemindAt.Year() < 1 || body.RemindAt.Year() > 9999)) {
		return fail(400, "提醒时间或页面无效")
	}
	ctx, id := r.Context(), r.PathValue("id")
	err := a.write(ctx, func(tx pgx.Tx) error {
		var ok bool
		if err := tx.QueryRow(ctx, `SELECT true FROM pages WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL FOR UPDATE`,
			body.PageID, ownerID(r)).Scan(&ok); err != nil {
			return pageError(err)
		}
		var current *time.Time
		err := tx.QueryRow(ctx, `SELECT r.remind_at FROM blocks b LEFT JOIN task_reminders r
		    ON (r.page_id,r.block_id)=(b.page_id,b.id)
		    WHERE b.page_id=$1 AND b.id=$2 AND b.type='taskItem' AND NOT b.task_done AND b.task_state<>'cancelled'`,
			body.PageID, id).Scan(&current)
		if errors.Is(err, pgx.ErrNoRows) {
			return fail(409, "待办已结束或移除，请刷新清单")
		}
		if err != nil {
			return err
		}
		same := func(t *time.Time) bool { return current == t || current != nil && t != nil && t.Equal(*current) }
		if same(body.RemindAt) {
			return nil
		}
		if !same(body.Previous) {
			return fail(409, "提醒已在其他窗口更改，请刷新清单")
		}
		if body.RemindAt == nil {
			_, err = tx.Exec(ctx, `DELETE FROM task_reminders WHERE page_id=$1 AND block_id=$2`, body.PageID, id)
		} else {
			_, err = tx.Exec(ctx, `INSERT INTO task_reminders(page_id,block_id,remind_at) VALUES ($1,$2,$3)
				ON CONFLICT (page_id,block_id) DO UPDATE SET remind_at=excluded.remind_at`, body.PageID, id, body.RemindAt.UTC())
		}
		return err
	})
	if err != nil {
		return err
	}
	return respond(w, 200, M{"saved": true})
}
