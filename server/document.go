package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/url"
	"slices"
	"strings"
	"unicode"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// Store the validated node tree, including extension attributes. The search
// and attachment indexes are derived from exactly the same tree.
type editorNode struct {
	Type    string       `json:"type"`
	Attrs   M            `json:"attrs,omitempty"`
	Content []editorNode `json:"content,omitempty"`
	Text    string       `json:"text,omitempty"`
	Marks   []editorMark `json:"marks,omitempty"`
}
type editorMark struct {
	Type  string `json:"type"`
	Attrs M      `json:"attrs,omitempty"`
}
type indexedBlock struct {
	Image       string   `json:"image,omitempty"`
	TaskState   string   `json:"taskState,omitempty"`
	TaskDate    string   `json:"taskDate,omitempty"`
	Checked     bool     `json:"checked"`
	LinkedPages []string `json:"linkedPages,omitempty"`
	ID          string   `json:"id"`
	Type        string   `json:"type"`
	Body        string   `json:"body"`
}

// Ordinals include nested blocks, not just the direct children of the editor.
type blockChange struct {
	indexedBlock
	Ordinal int `json:"ordinal"`
}

type document struct {
	changes                 []blockChange // nil means the entire index must be reconciled
	historical              bool
	noTaskState, noTaskDate []string
	raw                     json.RawMessage
	blocks                  []indexedBlock
	assets                  []string
}
type docInspector struct {
	document
	blockIDs  map[string]bool
	assetIDs  map[string]bool
	assignIDs bool
}

var documentBlocks = []string{"paragraph", "heading", "blockquote", "bulletList", "orderedList", "taskList", "codeBlock", "image", "attachment", "table", "horizontalRule"}
var allowedChildren = map[string][]string{
	"doc":        slices.Concat(documentBlocks, []string{"tableOfContents", "footnote"}),
	"blockquote": documentBlocks, "listItem": documentBlocks, "taskItem": documentBlocks,
	"tableCell": documentBlocks, "tableHeader": documentBlocks,
	"footnote": {"text", "hardBreak"}, "paragraph": {"text", "hardBreak"}, "heading": {"text", "hardBreak"}, "codeBlock": {"text"},
	"bulletList": {"listItem"}, "orderedList": {"listItem"}, "taskList": {"taskItem"},
	"table": {"tableRow"}, "tableRow": {"tableHeader", "tableCell"},
}

func (a *App) validateDoc(raw []byte) error {
	_, err := inspectDocument(raw, false)
	return err
}

func inspectDocument(raw json.RawMessage, assignIDs bool) (document, error) {
	return inspectWrite(raw, assignIDs, false)
}

func inspectWrite(raw json.RawMessage, assignIDs, guest bool) (document, error) {
	var root editorNode
	if json.Unmarshal(raw, &root) != nil {
		return document{}, fail(400, "文档格式不正确")
	}
	return inspectTree(root, raw, assignIDs, guest)
}

// Validate and index the same tree. A patched tree has no original encoding,
// and an unchanged collaborative tree must preserve its exact block IDs.
func inspectTree(root editorNode, raw json.RawMessage, assignIDs, guest bool) (document, error) {
	if root.Type != "doc" || len(root.Content) == 0 || len(root.Marks) > 0 || root.Text != "" {
		return document{}, fail(400, "文档格式不正确")
	}
	v := docInspector{blockIDs: make(map[string]bool), assetIDs: make(map[string]bool), assignIDs: assignIDs}
	for i := range root.Content {
		if err := v.visit(&root.Content[i], "doc", 0); err != nil {
			return document{}, err
		}
	}
	if guest && !safeSharedNode(root) {
		return document{}, fail(400, "分享正文包含不支持的属性或过大的表格")
	}
	if assignIDs || raw == nil {
		var err error
		raw, err = json.Marshal(root)
		if err != nil {
			return document{}, err
		}
	}
	v.raw = raw
	return v.document, nil
}

func (v *docInspector) visit(n *editorNode, parent string, depth int) error {
	if depth > 70 || !slices.Contains(allowedChildren[parent], n.Type) {
		return fail(400, "正文结构不受支持")
	}
	if n.Type == "text" || n.Type == "hardBreak" {
		if n.Content != nil || (n.Type == "text") != (n.Text != "") || strings.ContainsRune(n.Text, 0) {
			return fail(400, "无效文本节点")
		}
		if len(n.Marks) > 0 {
			if parent == "codeBlock" {
				return fail(400, "此节点不允许文字格式")
			}
			return v.validateMarks(n.Marks)
		}
		return nil
	}
	if len(v.blocks) >= 50000 || len(n.Marks) != 0 || n.Text != "" {
		return fail(400, "块数量或格式不正确")
	}
	if n.Attrs == nil {
		n.Attrs = M{}
	}
	id, _ := n.Attrs["id"].(string)
	if n.Attrs["id"] == nil && v.assignIDs {
		id = uuid.NewString()
		n.Attrs["id"] = id
	}
	id = strings.ToLower(id)
	if !validUUID(id) || v.blockIDs[id] {
		return fail(400, "块 ID 缺失、重复或无效")
	}
	v.blockIDs[id] = true
	switch n.Type {
	case "footnote":
		if len(n.Attrs) != 1 {
			return fail(400, "脚注仅允许块 ID，编号由页面引用顺序生成")
		}
	case "tableOfContents":
		// The editor derives entries from the page outline. Never store
		// heading snapshots or links that could go stale after editing.
		if len(n.Attrs) != 1 {
			return fail(400, "页面目录仅允许块 ID 属性")
		}
	case "listItem", "taskItem":
		if len(n.Content) == 0 || n.Content[0].Type != "paragraph" {
			return fail(400, "列表项缺少段落")
		}
	// A tableRow may be fully covered by cells spanning from the previous row.
	case "blockquote", "table", "tableCell", "tableHeader", "taskList", "bulletList", "orderedList":
		if len(n.Content) == 0 {
			return fail(400, "块内缺少必需的子节点")
		}
	case "heading":
		level, _ := n.Attrs["level"].(float64)
		if level < 1 || level > 6 || level != float64(int(level)) {
			return fail(400, "标题级别不正确")
		}
	}
	// Index text at its closest block. Table/list ancestors must not
	// generate extra hits for the same paragraph.
	pos := len(v.blocks)
	v.blocks = append(v.blocks, indexedBlock{ID: id, Type: n.Type})
	var body strings.Builder
	var links []string
	for i := range n.Content {
		child := &n.Content[i]
		if err := v.visit(child, n.Type, depth+1); err != nil {
			return err
		}
		// Validated internal links carry a page UUID and optionally a block
		// fragment. A label split across marks is still one source block.
		for _, mark := range child.Marks {
			href, _ := mark.Attrs["href"].(string)
			if mark.Type == "link" && strings.HasPrefix(href, "/p/") {
				page, _, _ := strings.Cut(href[3:], "#b-")
				links = append(links, strings.ToLower(page))
			}
		}
		switch child.Type {
		case "text":
			body.WriteString(child.Text)
		case "hardBreak":
			body.WriteByte('\n')
		}
	}
	if n.Type == "image" || n.Type == "attachment" {
		if err := v.inspectAsset(n.Attrs, &body); err != nil {
			return err
		}
		if n.Type == "image" {
			for _, key := range []string{"assetId", "src", "href"} {
				if value, _ := n.Attrs[key].(string); value != "" {
					v.blocks[pos].Image = strings.TrimPrefix(value, "/api/assets/")
					break
				}
			}
		}
	}
	slices.Sort(links)
	v.blocks[pos].LinkedPages = slices.Compact(links)
	v.blocks[pos].Body = body.String()
	if n.Type == "taskItem" {
		if err := v.inspectTask(pos, n.Attrs); err != nil {
			return err
		}
	}
	return nil
}

func (v *docInspector) addAsset(id string) {
	id = strings.ToLower(id)
	if !v.assetIDs[id] {
		v.assetIDs[id] = true
		v.assets = append(v.assets, id)
	}
}

func (v *docInspector) inspectAsset(attrs M, body *strings.Builder) error {
	id, _ := attrs["assetId"].(string)
	for _, key := range []string{"src", "href"} {
		if attrs[key] == nil {
			continue
		}
		src, ok := attrs[key].(string)
		if !ok {
			return fail(400, "附件地址无效")
		}
		if src == "" {
			continue
		}
		fromURL, ok := strings.CutPrefix(src, "/api/assets/")
		if attrs["assetId"] == nil && id == "" {
			id = fromURL
		}
		if !ok || !strings.EqualFold(id, fromURL) {
			return fail(400, "附件地址与文件不匹配")
		}
	}
	if !validUUID(id) {
		return fail(400, "图片或附件必须是已上传的文件")
	}
	v.addAsset(id)
	for _, key := range []string{"alt", "name", "title"} {
		if attrs[key] == nil {
			continue
		}
		value, ok := attrs[key].(string)
		if !ok || strings.ContainsRune(value, 0) {
			return fail(400, "附件描述无效")
		}
		if value != "" {
			body.WriteString(value)
			break
		}
	}
	return nil
}

func (v *docInspector) validateMarks(marks []editorMark) error {
	seen := make(map[string]bool)
	for _, mark := range marks {
		if seen[mark.Type] {
			return fail(400, "文字格式重复")
		}
		seen[mark.Type] = true
		switch mark.Type {
		case "bold", "italic", "strike", "underline":
		case "highlight":
			color, ok := mark.Attrs["color"].(string)
			if !ok || len(mark.Attrs) != 1 || !slices.Contains([]string{"yellow", "green", "blue", "pink", "purple"}, color) {
				return fail(400, "不支持的高亮颜色")
			}
		case "code":
			if len(marks) != 1 {
				return fail(400, "行内代码不能同时使用其他格式")
			}
		case "link":
			href, _ := mark.Attrs["href"].(string)
			if !v.validLink(href) {
				return fail(400, "链接地址无效")
			}
		default:
			return fail(400, "不支持的文字格式")
		}
	}
	return nil
}

func (v *docInspector) validLink(href string) bool {
	for _, r := range href {
		if r == '\\' || unicode.IsSpace(r) || unicode.IsControl(r) {
			return false
		}
	}
	if id, ok := strings.CutPrefix(href, "/api/assets/"); ok {
		if !validUUID(id) {
			return false
		}
		v.addAsset(id)
		return true
	}
	if id, ok := strings.CutPrefix(href, "#b-"); ok {
		return validUUID(id)
	}
	if page, ok := strings.CutPrefix(href, "/p/"); ok {
		id, block, fragment := strings.Cut(page, "#b-")
		return validUUID(id) && (!fragment || validUUID(block))
	}
	u, err := url.Parse(href)
	if err != nil {
		return false
	}
	switch u.Scheme {
	case "http", "https":
		return u.Hostname() != ""
	case "mailto":
		return u.Opaque != ""
	}
	return false
}

func indexDocument(ctx context.Context, tx pgx.Tx, id, owner string, doc document) error {
	if !doc.historical && (len(doc.noTaskState) > 0 || len(doc.noTaskDate) > 0) {
		if err := doc.checkTaskFields(ctx, tx, id); err != nil {
			return err
		}
	}
	if len(doc.assets) > 0 {
		var count int
		err := tx.QueryRow(ctx, `SELECT count(*) FROM assets WHERE owner_id=$1 AND id=ANY($2::text[]::uuid[])`, owner, doc.assets).Scan(&count)
		if err != nil {
			return err
		}
		if count != len(doc.assets) {
			return fail(400, "引用了不可用的附件")
		}
	}
	var input any = doc.changes
	if doc.changes == nil {
		input = doc.blocks
		ids := make([]string, len(doc.blocks))
		for i, b := range doc.blocks {
			ids[i] = b.ID
		}
		// Expand the keep set once. A generic plan for id = ANY(text[]::uuid[])
		// can convert and scan the entire array again for every existing block.
		if _, err := tx.Exec(ctx, `DELETE FROM blocks b WHERE b.page_id=$1 AND NOT EXISTS (
			SELECT FROM unnest($2::text[]::uuid[]) AS keep(id) WHERE keep.id=b.id)`, id, ids); err != nil {
			return err
		}
	} else if len(doc.changes) == 0 {
		return nil
	}
	// Update only changed blocks to avoid rewriting the trigram index for
	// every paragraph on every save. Foreign block IDs must never be stolen.
	_, err := tx.Exec(ctx, `WITH input AS (
        SELECT (value->>'id')::uuid AS id,COALESCE((value->>'ordinal')::int,ord::int) AS ordinal,value->>'type' AS type,value->>'body' AS body,
               ARRAY(SELECT jsonb_array_elements_text(value->'linkedPages'))::uuid[] AS links,
               COALESCE((value->>'checked')::boolean,false) AS checked,
               COALESCE(value->>'taskState','') AS task_state,COALESCE(value->>'taskDate','') AS task_date,
               (value->>'image')::uuid AS image_asset
        FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS b(value,ord)
      ), changed AS (
        UPDATE blocks b SET ordinal=i.ordinal,type=i.type,body=i.body,linked_pages=i.links,task_done=i.checked,
          task_state=i.task_state,task_date=i.task_date,image_asset=i.image_asset FROM input i
        WHERE b.id=i.id AND b.page_id=$1
          AND (b.ordinal,b.type,b.body,b.linked_pages,b.task_done,b.task_state,b.task_date,b.image_asset)
            IS DISTINCT FROM (i.ordinal,i.type,i.body,i.links,i.checked,i.task_state,i.task_date,i.image_asset)
      )
      INSERT INTO blocks(id,page_id,ordinal,type,body,linked_pages,task_done,task_state,task_date,image_asset)
      SELECT i.id,$1,i.ordinal,i.type,i.body,i.links,i.checked,i.task_state,i.task_date,i.image_asset FROM input i
      WHERE NOT EXISTS (SELECT 1 FROM blocks b WHERE b.page_id=$1 AND b.id=i.id)`, id, input)
	var dbErr *pgconn.PgError
	if errors.As(err, &dbErr) && dbErr.Code == "23505" {
		return fail(400, "块 ID 已被其他文档占用")
	}
	if err != nil {
		return err
	}
	// Completing, cancelling or removing a task retires its private reminder.
	_, err = tx.Exec(ctx, `DELETE FROM task_reminders r WHERE page_id=$1 AND NOT EXISTS (
		SELECT FROM blocks b WHERE b.page_id=r.page_id AND b.id=r.block_id
		AND b.type='taskItem' AND NOT b.task_done AND b.task_state<>'cancelled')`, id)
	return err
}

func (a *App) reindex(ctx context.Context) (int, error) {
	var count int
	err := a.maintenance(ctx, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "LOCK TABLE pages IN SHARE ROW EXCLUSIVE MODE"); err != nil {
			return err
		}
		rows, err := tx.Query(ctx, "SELECT id,owner_id FROM pages ORDER BY id")
		if err != nil {
			return err
		}
		type pageRef struct{ ID, Owner string }
		pages, err := pgx.CollectRows(rows, pgx.RowToStructByPos[pageRef])
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "DELETE FROM blocks"); err != nil {
			return err
		}
		for _, page := range pages {
			var raw json.RawMessage
			err := tx.QueryRow(ctx, "SELECT COALESCE(d.pending,v.doc)"+currentPage+"WHERE p.id=$1", page.ID).Scan(&raw)
			if err != nil {
				return err
			}
			doc, err := inspectDocument(raw, false)
			if err != nil {
				return err
			}
			if err := indexDocument(ctx, tx, page.ID, page.Owner, doc); err != nil {
				return err
			}
		}
		count = len(pages)
		return nil
	})
	return count, err
}
