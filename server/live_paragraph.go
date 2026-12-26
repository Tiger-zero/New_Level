package server

import (
	"bytes"
	"encoding/json"
	"slices"
)

// Full inspection on a new snapshot or fallback remains authoritative.
// Do the CPU-only work before taking the page lock. The grant, room
// generation, seq, assets and index ownership are checked in the transaction.
func (b *liveRequest) inspect(guest bool) error {
	if len(b.State) == 0 {
		return fail(400, "缺少协作文档状态")
	}
	if len(b.State) > liveLimit || len(b.Doc) > liveLimit {
		return fail(413, "协作文档过大")
	}
	var root editorNode
	if json.Unmarshal(b.Doc, &root) != nil {
		return fail(400, "文档格式不正确")
	}
	doc, err := inspectTree(root, b.Doc, false, guest)
	if err != nil {
		return err
	}
	b.checked = &doc
	if len(b.Doc) <= maxCachedDoc && len(doc.blocks) <= maxCachedBlocks && plainSnapshot(root, doc) {
		b.plainSize = len(b.Doc)
	}
	return nil
}

// Only a canonical all-text document is eligible, including for owner edits.
// The encoding check excludes unknown keys, duplicate fields, alternate
// casing and ambiguous shapes where Go and PostgreSQL could disagree.
func plainSnapshot(root editorNode, doc document) bool {
	if len(root.Content) != len(doc.blocks) || len(root.Attrs) != 0 {
		return false
	}
	for i, p := range root.Content {
		if p.Type != "paragraph" || len(p.Attrs) != 1 || p.Attrs["id"] != doc.blocks[i].ID || len(p.Content) != 1 {
			return false
		}
		t := p.Content[0]
		if t.Type != "text" || len(t.Attrs) != 0 || len(t.Marks) != 0 {
			return false
		}
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	return enc.Encode(root) == nil && bytes.Equal(bytes.TrimSpace(buf.Bytes()), doc.raw)
}

// The prior immutable snapshot contains only distinct, ordered top-level
// text paragraphs. A nonempty text replacement cannot add resources, marks
// or IDs. The binary decoder has already rejected invalid text and NULs.
func (b *liveRequest) applyParagraph(prior *roomIndex) bool {
	p := b.paragraph
	i := *p.Index
	if prior == nil || prior.plainSize == 0 || i >= len(prior.blocks) || prior.blocks[i].ID != p.ID {
		return false
	}
	// Count decoded bytes changed relative to the original encoded size.
	// Even at worst-case JSON escaping (6x) the cache cap is below 16 MiB.
	size := prior.plainSize - len(prior.blocks[i].Body) + len(p.Text)
	if size > maxCachedDoc {
		return false
	}
	blocks := slices.Clone(prior.blocks)
	blocks[i].Body = p.Text
	b.checked = &document{blocks: blocks, changes: []blockChange{{blocks[i], i + 1}}}
	b.plainSize = size
	return true
}
