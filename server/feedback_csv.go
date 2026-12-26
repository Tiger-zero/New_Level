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

type fieldStats struct {
	Answered int            `json:"answered"`
	Total    string         `json:"total,omitempty"`
	Counts   map[string]int `json:"counts,omitempty"`
}

type responseGroup struct {
	Questions []question   `json:"questions,omitempty"`
	Stats     []fieldStats `json:"stats,omitempty"`
	Latest    string       `json:"latest"`
	Fields    []string     `json:"fields"`
	Count     int          `json:"count"`
}

func (a *App) responseGroups(r *http.Request, latest string) ([]responseGroup, error) {
	// Use the pinned snapshot for both the response count and all per-question
	// metrics. Changing a field's type or options also creates a new group.
	rows, err := a.db.Query(r.Context(), `WITH entries AS (
      SELECT f.id, f.fields, f.questions, f.answers FROM form_responses f JOIN pages p ON p.id=f.page_id
      WHERE f.page_id=$1 AND p.owner_id=$2 AND p.deleted_at IS NULL AND f.id <= $3::text::bigint
    ), grouped AS (
      SELECT fields, questions, max(id) AS latest, count(*) AS count FROM entries
      GROUP BY fields, questions
    ), answers AS (
      SELECT g.latest, q.n, q.def->>'type' AS kind, NULLIF(e.answers[q.n], '') AS answer
      FROM grouped g JOIN entries e USING (fields, questions)
      CROSS JOIN LATERAL jsonb_array_elements(g.questions) WITH ORDINALITY AS q(def,n)
    ), choices AS (
      SELECT latest, n, CASE WHEN kind='single' THEN answer END AS choice,
          count(answer) AS answered, sum(CASE WHEN kind='number' THEN answer::numeric END) AS amount
      FROM answers GROUP BY latest, n, choice
    ), totals AS (
      SELECT latest, n, jsonb_build_object('answered',sum(answered),'total',sum(amount)::text,
          'counts', jsonb_object_agg(choice,answered) FILTER (WHERE choice IS NOT NULL)) AS stats
      FROM choices GROUP BY latest, n
    )
    SELECT g.questions, (SELECT jsonb_agg(stats ORDER BY n) FROM totals WHERE latest=g.latest),
        g.latest::text, g.fields, g.count
    FROM grouped g ORDER BY g.latest DESC`, r.PathValue("id"), ownerID(r), latest)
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
	rows, err := a.db.Query(r.Context(), `SELECT f.created_at,f.fields,f.answers,
        ARRAY(SELECT COALESCE(q->>'type'='number',false) FROM jsonb_array_elements(last.questions) q)
      FROM form_responses f JOIN pages p ON p.id=f.page_id
      JOIN form_responses last ON last.page_id=f.page_id AND last.fields=f.fields AND last.questions=f.questions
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
	writeRow := func(label string, cells []string, numeric []bool) {
		for i, text := range cells {
			// Preserve signed decimals only for validated numeric answers.
			// Headers, legacy forms and unexpected values remain plain text.
			if i < len(numeric) && numeric[i] && answerNumber.MatchString(text) {
				continue
			}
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
		var numeric []bool
		var at time.Time
		if rows.Scan(&at, &fields, &answers, &numeric) != nil {
			panic(http.ErrAbortHandler)
		}
		if first {
			writeRow("提交时间（UTC）", fields, nil)
			first = false
		}
		writeRow(at.UTC().Format(time.RFC3339), answers, numeric)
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
