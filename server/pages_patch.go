package server

import (
	"bytes"
	"context"
	"encoding/json"
	"strings"

	"github.com/jackc/pgx/v5"
)

type pagePatch struct {
	Paragraphs []struct {
		Index int        `json:"index"`
		Block editorNode `json:"block"`
	} `json:"paragraphs"`
	Task *struct {
		ID  string `json:"id"`
		Set M      `json:"set"`
	} `json:"task"`
}

// The caller has locked the owner's page and checked the instance, request
// receipt and exact head version. Never apply an edit to a newer snapshot.
func inspectPatch(ctx context.Context, tx pgx.Tx, id string, version int, raw json.RawMessage) (document, error) {
	var patch pagePatch
	if json.Unmarshal(raw, &patch) != nil || len(patch.Paragraphs) > 64 ||
		(patch.Task == nil && len(patch.Paragraphs) == 0) ||
		(patch.Task != nil && patch.Paragraphs != nil) {
		return document{}, fail(400, "请选择一种有效的块修改")
	}
	var root editorNode
	if err := tx.QueryRow(ctx, "SELECT doc FROM page_versions WHERE page_id=$1 AND version=$2", id, version).Scan(&root); err != nil {
		return document{}, err
	}
	changed := make(map[string]bool, len(patch.Paragraphs)+1)
	last := -1
	for _, edit := range patch.Paragraphs {
		if edit.Index <= last || edit.Index >= len(root.Content) {
			return document{}, fail(400, "段落位置无效")
		}
		original := root.Content[edit.Index]
		blockID, _ := edit.Block.Attrs["id"].(string)
		if original.Type != "paragraph" || edit.Block.Type != "paragraph" || !validUUID(blockID) || original.Attrs["id"] != blockID {
			return document{}, fail(400, "段落与原内容不匹配")
		}
		changed[strings.ToLower(blockID)] = true
		root.Content[edit.Index] = edit.Block
		last = edit.Index
	}
	if task := patch.Task; task != nil {
		if !validUUID(task.ID) || len(task.Set) == 0 {
			return document{}, fail(400, "缺少待办编号或修改内容")
		}
		node := findTaskNode(&root, task.ID)
		if node == nil {
			return document{}, fail(409, "待办已移除，请刷新清单")
		}
		changed[strings.ToLower(task.ID)] = true
		for name, value := range task.Set {
			switch name {
			case "checked", "taskState", "taskDate":
				node.Attrs[name] = value // inspectTask validates each value below.
			default:
				return document{}, fail(400, "待办属性无效")
			}
		}
	}
	doc, err := inspectTree(root, nil, false, false)
	if err == nil {
		doc.raw, err = checkPatchSize(root, doc.raw, 16<<20)
	}
	// Paragraphs can contain only inline content. Task patches change attributes
	// only. Neither can insert, delete, reparent or reorder an indexed block.
	if err == nil {
		for i, b := range doc.blocks {
			if changed[b.ID] {
				doc.changes = append(doc.changes, blockChange{b, i + 1})
			}
		}
		if len(doc.changes) != len(changed) {
			doc.changes = nil
		}
	}
	return doc, err
}

// json.Marshal expands HTML characters like '<' into six bytes, unlike
// browser JSON. Only re-encode near the limit to avoid rejecting valid text.
func checkPatchSize(root editorNode, raw json.RawMessage, limit int) (json.RawMessage, error) {
	if len(raw) <= limit {
		return raw, nil
	}
	var out bytes.Buffer
	encoder := json.NewEncoder(&out)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(root); err != nil {
		return nil, err
	}
	raw = bytes.TrimSuffix(out.Bytes(), []byte("\n"))
	if len(raw) > limit {
		return nil, fail(413, "正文超过大小限制")
	}
	return raw, nil
}

func findTaskNode(node *editorNode, id string) *editorNode {
	if node.Type == "taskItem" {
		key, _ := node.Attrs["id"].(string)
		if strings.EqualFold(key, id) {
			return node
		}
	}
	for i := range node.Content {
		if found := findTaskNode(&node.Content[i], id); found != nil {
			return found
		}
	}
	return nil
}
