package server

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

type dailyPreferences struct {
	ParentID   *string `json:"parentId"`
	TemplateID *string `json:"templateId"`
}

// Treat recycled or unavailable pages as unset. Restoring them reactivates
// the preference unless the owner selected another page in the meantime.
const dailySources = ` FROM users u
    LEFT JOIN pages parent ON parent.id=u.daily_parent_id AND parent.owner_id=u.id AND parent.deleted_at IS NULL
    LEFT JOIN pages source ON source.id=u.daily_template_id AND source.owner_id=u.id AND source.deleted_at IS NULL `

func (a *App) dailySettings(w http.ResponseWriter, r *http.Request) error {
	ctx, owner := r.Context(), ownerID(r)
	var prefs dailyPreferences
	if r.Method == http.MethodPut {
		if err := decode(r, &prefs); err != nil {
			return err
		}
		err := a.write(ctx, func(tx pgx.Tx) error {
			if err := lockTree(ctx, tx, owner); err != nil {
				return err
			}
			for _, id := range []*string{prefs.ParentID, prefs.TemplateID} {
				if id == nil {
					continue
				}
				if !validUUID(*id) {
					return fail(400, "请选择有效的速记目录或模板")
				}
				var ok bool
				if err := tx.QueryRow(ctx, "SELECT EXISTS(SELECT 1 FROM pages WHERE owner_id=$1 AND id=$2 AND deleted_at IS NULL)", owner, *id).Scan(&ok); err != nil {
					return err
				}
				if !ok {
					return fail(400, "速记目录或模板已不可用，请重新选择")
				}
			}
			_, err := tx.Exec(ctx, "UPDATE users SET daily_parent_id=$2,daily_template_id=$3 WHERE id=$1", owner, prefs.ParentID, prefs.TemplateID)
			return err
		})
		if err != nil {
			return err
		}
	}
	if err := a.db.QueryRow(ctx, "SELECT parent.id,source.id"+dailySources+"WHERE u.id=$1", owner).Scan(&prefs.ParentID, &prefs.TemplateID); err != nil {
		return err
	}
	return respond(w, 200, prefs)
}

// Called only when the date is still vacant, under lockTree. Never copy a
// previous day's IDs, and remap internal anchors including absolute self-links.
func dailyDefaults(ctx context.Context, tx pgx.Tx, owner string, fallback document) (*string, document, error) {
	var prefs dailyPreferences
	var raw json.RawMessage
	err := tx.QueryRow(ctx, `SELECT parent.id,source.id,COALESCE(d.pending,v.doc)`+dailySources+`
        LEFT JOIN page_versions v ON (v.page_id,v.version)=(source.id,source.head_version)
        LEFT JOIN live_documents d ON d.page_id=source.id
        WHERE u.id=$1`, owner).Scan(&prefs.ParentID, &prefs.TemplateID, &raw)
	if err != nil || prefs.TemplateID == nil {
		return prefs.ParentID, fallback, err
	}
	var root editorNode
	if err := json.Unmarshal(raw, &root); err != nil {
		return nil, document{}, err
	}
	ids := map[string]string{}
	var visit func(*editorNode)
	visit = func(n *editorNode) {
		if id, ok := n.Attrs["id"].(string); ok {
			fresh := uuid.NewString()
			ids[strings.ToLower(id)] = fresh
			n.Attrs["id"] = fresh
		}
		for i := range n.Content {
			visit(&n.Content[i])
		}
	}
	visit(&root)
	var relink func(*editorNode)
	relink = func(n *editorNode) {
		for _, mark := range n.Marks {
			href, _ := mark.Attrs["href"].(string)
			page, block, found := strings.Cut(href, "#b-")
			if mark.Type == "link" && found && (page == "" || strings.EqualFold(page, "/p/"+*prefs.TemplateID)) {
				if target, ok := ids[strings.ToLower(block)]; ok {
					mark.Attrs["href"] = "#b-" + target
				}
			}
		}
		for i := range n.Content {
			relink(&n.Content[i])
		}
	}
	relink(&root)
	copy, err := json.Marshal(root)
	if err != nil {
		return nil, document{}, err
	}
	doc, err := inspectDocument(copy, false)
	return prefs.ParentID, doc, err
}

type taskResult struct {
	PageID     string     `json:"pageId"`
	Title      string     `json:"title"`
	ID         string     `json:"id"`
	Text       string     `json:"text"`
	Checked    bool       `json:"checked"`
	Live       bool       `json:"live"`
	TaskState  string     `json:"taskState"`
	TaskDate   string     `json:"taskDate"`
	RemindAt   *time.Time `json:"remindAt,omitempty"`
	Version    int        `json:"version"`
	InstanceID string     `json:"instanceId"`
}

func (a *App) listTasks(w http.ResponseWriter, r *http.Request) error {
	// The inspector enforces a paragraph as the very first child of any
	// taskItem. Match only that child even when the list has nested tasks.
	rows, err := a.db.Query(r.Context(), `SELECT p.id,p.title,t.id,left(label.body,300),t.task_done,($2 AND `+editableShare+`),
            t.task_state,t.task_date,r.remind_at,p.head_version,`+instanceField+`
        FROM pages p JOIN blocks t ON t.page_id=p.id AND t.type='taskItem'
        LEFT JOIN task_reminders r ON r.page_id=t.page_id AND r.block_id=t.id
        JOIN blocks label ON label.page_id=p.id AND label.ordinal=t.ordinal+1 AND label.type='paragraph'
        WHERE p.owner_id=$1 AND p.deleted_at IS NULL
        ORDER BY p.updated_at DESC,p.id,t.ordinal`, ownerID(r), a.live != nil)
	if err != nil {
		return err
	}
	tasks, err := pgx.CollectRows(rows, pgx.RowToStructByPos[taskResult])
	if err != nil {
		return err
	}
	return respond(w, 200, tasks)
}
