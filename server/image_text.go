package server

import (
	"net/http"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
)

// Store only confirmed plain text. Never modify page bodies, public
// projections, original uploads, or another owner's identical file.
func (a *App) imageText(w http.ResponseWriter, r *http.Request) error {
	const where = ` WHERE id=$1 AND owner_id=$2 AND mime IN ('image/png','image/jpeg','image/gif','image/webp','image/avif')`
	ctx, id, owner := r.Context(), r.PathValue("id"), ownerID(r)
	if !validUUID(id) {
		return fail(404, "图片不存在")
	}
	var text string
	var err error
	if r.Method == "PUT" {
		var input struct{ Text *string }
		if err := decode(r, &input); err != nil {
			return err
		}
		if input.Text == nil || utf8.RuneCountInString(*input.Text) > 20000 || strings.ContainsRune(*input.Text, 0) {
			return fail(400, "识别文字无效或超过 20000 字")
		}
		err = a.write(ctx, func(tx pgx.Tx) error {
			return tx.QueryRow(ctx, "UPDATE assets SET ocr_text=$3"+where+" RETURNING ocr_text", id, owner, strings.TrimSpace(*input.Text)).Scan(&text)
		})
	} else {
		err = a.db.QueryRow(ctx, "SELECT ocr_text FROM assets"+where, id, owner).Scan(&text)
	}
	if err != nil {
		return pageError(err)
	}
	return respond(w, 200, M{"text": text})
}
