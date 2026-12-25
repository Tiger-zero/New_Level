package server

import (
	"encoding/csv"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/jackc/pgx/v5"
)

type responseGroup struct {
	Latest string   `json:"latest"`
	Fields []string `json:"fields"`
	Count  int      `json:"count"`
}

func (a *App) responseGroups(r *http.Request, latest string) ([]responseGroup, error) {
	rows, err := a.db.Query(r.Context(), `SELECT max(f.id)::text, f.fields, count(*)
      FROM form_responses f JOIN pages p ON p.id=f.page_id
      WHERE f.page_id=$1 AND p.owner_id=$2 AND p.deleted_at IS NULL AND f.id <= $3::text::bigint
      GROUP BY f.fields ORDER BY max(f.id) DESC`, r.PathValue("id"), ownerID(r), latest)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[responseGroup])
}

// CSV quoting alone does not prevent spreadsheet programs from evaluating
// formulas. Apply the same rule to user-defined questions and guest answers.
func spreadsheetText(value string) string {
	trimmed := strings.TrimLeftFunc(value, func(r rune) bool {
		return unicode.IsSpace(r) || unicode.IsControl(r) || unicode.Is(unicode.Cf, r)
	})
	if strings.IndexAny(trimmed, "=+-@＝＋－＠") == 0 {
		return "'" + value
	}
	return value
}

func (a *App) exportResponses(w http.ResponseWriter, r *http.Request) error {
	latest, err := strconv.ParseInt(r.PathValue("group"), 10, 64)
	if err != nil || latest <= 0 {
		return fail(400, "无效的答卷组")
	}
	// One owner-scoped snapshot for the entire download. Match the original
	// question array (including order), not today's form or a client header.
	rows, err := a.db.Query(r.Context(), `SELECT f.created_at,f.fields,f.answers
      FROM form_responses f JOIN pages p ON p.id=f.page_id
      JOIN form_responses last ON last.page_id=f.page_id AND last.fields=f.fields
      WHERE p.id=$1 AND p.owner_id=$2 AND p.deleted_at IS NULL AND last.id=$3
        AND f.id <= last.id ORDER BY f.id`, r.PathValue("id"), ownerID(r), latest)
	if err != nil {
		return err
	}
	defer rows.Close()
	if !rows.Next() {
		if err := rows.Err(); err != nil {
			return err
		}
		return fail(404, "答卷组不存在")
	}
	w.Header().Set("Content-Disposition", "attachment; filename=thinkflow-responses-"+strconv.FormatInt(latest, 10)+".csv")
	w.Header().Set("Content-Type", "text/csv; charset=utf-8")
	if _, err := w.Write([]byte("\xef\xbb\xbf")); err != nil {
		return nil
	}
	writer := csv.NewWriter(w)
	writeRow := func(label string, cells []string) {
		for i, text := range cells {
			cells[i] = spreadsheetText(text)
		}
		if writer.Write(append([]string{label}, cells...)) != nil {
			panic(http.ErrAbortHandler)
		}
	}
	// After headers have been sent a stream failure must abort the download,
	// never append an error body to a valid-looking partial CSV.
	first := true
	for {
		var fields, answers []string
		var at time.Time
		if rows.Scan(&at, &fields, &answers) != nil {
			panic(http.ErrAbortHandler)
		}
		if first {
			writeRow("提交时间（UTC）", fields)
			first = false
		}
		writeRow(at.UTC().Format(time.RFC3339), answers)
		if !rows.Next() {
			break
		}
	}
	writer.Flush()
	if rows.Err() != nil || writer.Error() != nil {
		panic(http.ErrAbortHandler)
	}
	return nil
}
