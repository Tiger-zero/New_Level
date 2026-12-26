package server

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"

	"github.com/jackc/pgx/v5"
)

const editableShare = `COALESCE(p.share_mode='write' AND p.share_instance_id=` + instanceField + `,false)`
const roomName = `page_id::text || ':' || generation::text`
const currentPage = ` FROM pages p JOIN page_versions v ON (v.page_id,v.version)=(p.id,p.head_version)
    LEFT JOIN live_documents d ON d.page_id=p.id `

type liveRoom struct {
	page, owner string
	version     int
	seq         int64
	prior       *roomIndex
	indexed     []indexedBlock
}

// All writers (including legacy saves, restore, delete and link rotation)
// serialize on the page first. Read the room in a second statement so that
// even a callback queued behind another commit sees its new sequence.
func authorizeRoom(ctx context.Context, tx pgx.Tx, g liveGrant) (liveRoom, error) {
	room := liveRoom{page: g.page}
	err := tx.QueryRow(ctx, `SELECT p.owner_id,p.head_version FROM pages p
        WHERE p.id=$1 AND p.deleted_at IS NULL AND `+editableShare+`
          AND (NOT $2 OR p.share_token_hash=$3) FOR UPDATE`, g.page, g.guest, g.digest).Scan(&room.owner, &room.version)
	if err == nil && !g.guest {
		var ok bool
		err = tx.QueryRow(ctx, `SELECT true FROM auth_sessions WHERE token_hash=$1 AND user_id=$2
            AND expires_at>clock_timestamp() FOR SHARE`, g.digest, room.owner).Scan(&ok)
	}
	if err == nil {
		err = tx.QueryRow(ctx, "SELECT seq FROM live_documents WHERE page_id=$1 AND "+roomName+"=$2", g.page, g.room).Scan(&room.seq)
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return room, fail(403, "协作权限已失效，请刷新页面")
	}
	return room, err
}

func (room liveRoom) snapshot(ctx context.Context, tx pgx.Tx, result M, stateOnly bool) error {
	var doc json.RawMessage
	var state []byte
	var dirty bool
	// A returning Yjs client needs only the state. Do not detoast or send
	// the equivalent JSON unless seeding a room or serving an older client.
	err := tx.QueryRow(ctx, `SELECT CASE WHEN NOT $2 OR d.state IS NULL THEN COALESCE(d.pending,v.doc) END,
        d.state,d.pending IS NOT NULL`+currentPage+"WHERE p.id=$1", room.page, stateOnly).Scan(&doc, &state, &dirty)
	if err != nil {
		return err
	}
	if doc != nil {
		result["doc"] = doc
	}
	result["dirty"] = dirty
	result["state"] = base64.StdEncoding.EncodeToString(state)
	return nil
}

func (room *liveRoom) commit(ctx context.Context, tx pgx.Tx, b liveRequest, guest bool) error {
	if b.checked == nil {
		if err := b.inspect(guest); err != nil {
			return err
		}
	}
	doc := *b.checked
	if guest {
		if err := checkSharedAssets(ctx, tx, room.page, doc.assets); err != nil {
			return err
		}
	}
	if room.prior != nil && doc.changes == nil {
		doc.changes = indexChanges(room.prior.blocks, doc.blocks)
	}
	if len(doc.raw) <= maxCachedDoc && len(doc.blocks) <= maxCachedBlocks {
		room.indexed = doc.blocks
	}
	b.timing.mark("validate")
	if err := indexDocument(ctx, tx, room.page, room.owner, doc); err != nil {
		return err
	}
	b.timing.mark("index")
	var err error
	if p := b.paragraph; p != nil {
		// Prefer pending: a page version can lag many edits. A checkpoint
		// clears pending and promotes that exact tree without changing seq.
		err = tx.QueryRow(ctx, `UPDATE live_documents d SET seq=seq+1,state=$2,
			pending=jsonb_set(COALESCE(d.pending,(SELECT doc FROM page_versions WHERE page_id=d.page_id AND version=$6)),
			ARRAY['content',$7::int::text,'content','0','text'],to_jsonb($3::text),false),
			guest=guest OR $4,asset_ids='{}'
			WHERE page_id=$1 AND seq=$5 RETURNING seq`, room.page, b.State, p.Text, guest, room.seq, room.version, *p.Index).Scan(&room.seq)
	} else {
		err = tx.QueryRow(ctx, `UPDATE live_documents SET seq=seq+1,state=$2,pending=$3,
        guest=guest OR $4,asset_ids=COALESCE($5::text[]::uuid[],'{}')
        WHERE page_id=$1 AND seq=$6 RETURNING seq`, room.page, b.State, doc.raw, guest, doc.assets, room.seq).Scan(&room.seq)
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return fail(409, "协作文档已更新，请重新连接")
	}
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, "UPDATE pages SET updated_at=now() WHERE id=$1", room.page)
	b.timing.mark("write")
	return err
}

// Only liveInternal calls this after locking the page and checking the
// room generation and sequence. commit indexed the exact pending tree and
// its assets atomically. Promote it in PostgreSQL without a JSON round trip.
// Recovery and room retirement still use the full checkpoint below.
func (room *liveRoom) checkpointIndexed(ctx context.Context, tx pgx.Tx) error {
	var assets []string
	err := tx.QueryRow(ctx, `WITH batch AS (
        UPDATE live_documents SET pending=NULL,guest=false,asset_ids='{}'
        WHERE page_id=$1 AND seq=$2 AND pending IS NOT NULL
        RETURNING OLD.pending,OLD.guest,OLD.asset_ids
    ), saved AS (
        INSERT INTO page_versions(page_id,version,doc,guest)
        SELECT $1,$3,pending,guest FROM batch RETURNING version
    )
    SELECT asset_ids::text[] FROM batch,saved`, room.page, room.seq, room.version+1).Scan(&assets)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil // repeated checkpoint of the same accepted sequence
	}
	if err != nil {
		return err
	}
	room.version++
	if err = linkVersionAssets(ctx, tx, room.owner, room.page, room.version, assets); err != nil {
		return err
	}
	_, err = tx.Exec(ctx, "UPDATE pages SET head_version=$2 WHERE id=$1", room.page, room.version)
	return err
}

func (room *liveRoom) checkpoint(ctx context.Context, tx pgx.Tx) error {
	var raw json.RawMessage
	var guest bool
	err := tx.QueryRow(ctx, `UPDATE live_documents SET pending=NULL,guest=false,asset_ids='{}'
        WHERE page_id=$1 AND pending IS NOT NULL RETURNING OLD.pending,OLD.guest`, room.page).Scan(&raw, &guest)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	doc, err := inspectDocument(raw, false)
	if err != nil {
		return err
	}
	room.version++
	if err = insertVersion(ctx, tx, room.owner, room.page, room.version, doc, versionRequest{guest: guest}); err != nil {
		return err
	}
	_, err = tx.Exec(ctx, "UPDATE pages SET head_version=$2 WHERE id=$1", room.page, room.version)
	return err
}

// Called with the affected page(s) already locked. A share change or history
// restore drops even clean Yjs state, so a new audience cannot recover deleted
// text or replay a stale update against the new document.
func retireRooms(ctx context.Context, tx pgx.Tx, ids []string) ([]string, error) {
	rows, err := tx.Query(ctx, `SELECT page_id,p.owner_id,p.head_version,`+roomName+`
        FROM live_documents d JOIN pages p ON p.id=d.page_id WHERE d.page_id=ANY($1::text[]::uuid[])`, ids)
	if err != nil {
		return nil, err
	}
	type ref struct {
		Page, Owner string
		Version     int
		Room        string
	}
	refs, err := pgx.CollectRows(rows, pgx.RowToStructByPos[ref])
	if err != nil {
		return nil, err
	}
	var names []string
	for _, r := range refs {
		room := liveRoom{page: r.Page, owner: r.Owner, version: r.Version}
		if err = room.checkpoint(ctx, tx); err != nil {
			return nil, err
		}
		names = append(names, r.Room)
	}
	if len(names) > 0 {
		_, err = tx.Exec(ctx, "DELETE FROM live_documents WHERE page_id=ANY($1::text[]::uuid[])", ids)
	}
	return names, err
}

// Recover a batch interrupted before its checkpoint. Rotated installation
// identities (backup restore) and a switch back to standalone mode must
// discard old room generations before legacy editing becomes available.
func (a *App) recoverLive(ctx context.Context, tx pgx.Tx) error {
	rows, err := tx.Query(ctx, `SELECT d.page_id,p.owner_id,p.head_version,($1 AND `+editableShare+`) AS keep
        FROM live_documents d JOIN pages p ON p.id=d.page_id WHERE d.pending IS NOT NULL
        OR NOT ($1 AND `+editableShare+`) ORDER BY p.id FOR UPDATE OF p`, a.live != nil)
	if err != nil {
		return err
	}
	type ref struct {
		Page, Owner string
		Version     int
		Keep        bool
	}
	refs, err := pgx.CollectRows(rows, pgx.RowToStructByPos[ref])
	if err != nil {
		return err
	}
	for _, r := range refs {
		room := liveRoom{page: r.Page, owner: r.Owner, version: r.Version}
		if err = room.checkpoint(ctx, tx); err != nil {
			return err
		}
		if !r.Keep {
			if _, err = tx.Exec(ctx, "DELETE FROM live_documents WHERE page_id=$1", r.Page); err != nil {
				return err
			}
		}
	}
	return nil
}
