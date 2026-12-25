package server

import (
	"encoding/json"
	"regexp"
	"strings"
)

// The regular validator checks structure, IDs, marks and URLs. Guest writes
// must also be safe to render in the owner's richer editor. Keep extension
// attributes to the explicit set emitted by the bundled Tiptap schema.
func validateSharedDocument(raw json.RawMessage) error {
	var root editorNode
	if err := json.Unmarshal(raw, &root); err != nil || !safeSharedNode(root) {
		return fail(400, "分享正文包含不支持的属性或过大的表格")
	}
	return nil
}

func safeSharedNode(node editorNode) bool {
	for name, value := range node.Attrs {
		if !sharedAttribute(node.Type, name, value) {
			return false
		}
	}
	for _, mark := range node.Marks {
		for name, value := range mark.Attrs {
			if mark.Type == "highlight" && name == "color" {
				continue
			} // inspectDocument validates the palette.
			if mark.Type != "link" || !sharedLinkAttribute(name, value) {
				return false
			}
		}
	}
	if node.Type == "table" && !boundedTable(node) {
		return false
	}
	for _, child := range node.Content {
		if !safeSharedNode(child) {
			return false
		}
	}
	return true
}

func sharedLinkAttribute(name string, value any) bool {
	switch name {
	case "href", "title":
		_, ok := value.(string)
		return ok || value == nil
	case "rel":
		return value == nil || value == "noopener noreferrer" || value == "noopener noreferrer nofollow"
	case "target":
		return value == nil || value == "_blank"
	case "class":
		return value == nil
	}
	return false
}

var guestLanguage = regexp.MustCompile(`^[\p{L}\p{N}_.+#-]{0,64}$`)

func sharedAttribute(kind, name string, value any) bool {
	if name == "id" {
		return kind != "text" && kind != "hardBreak" && kind != "doc"
	}
	s, text := value.(string)
	switch kind {
	case "heading":
		return name == "level" // validated by inspectDocument
	case "taskItem":
		if name == "taskState" || name == "taskDate" {
			return text && validTaskAttribute(name, s)
		}
		_, ok := value.(bool)
		return name == "checked" && ok
	case "orderedList":
		if name == "type" {
			return value == nil || (len(s) == 1 && strings.Contains("1aAiI", s))
		}
		n, ok := value.(float64)
		return name == "start" && ok && n >= 0 && n <= 1<<31-1 && n == float64(int(n))
	case "codeBlock":
		return name == "language" && (value == nil || text && guestLanguage.MatchString(s))
	case "image", "attachment":
		switch name {
		case "src", "href", "assetId", "alt", "name", "title":
			return text || value == nil
		case "width", "height":
			return value == nil || boundedInt(value, 65535)
		}
	case "tableCell", "tableHeader":
		switch name {
		case "align":
			return value == nil || s == "left" || s == "right" || s == "center" || s == "justify"
		case "colspan", "rowspan":
			return boundedInt(value, 1000)
		case "colwidth":
			if value == nil {
				return true
			}
			widths, ok := value.([]any)
			if !ok || len(widths) > 1000 {
				return false
			}
			for _, width := range widths {
				if !boundedInt(width, 65535) && width != float64(0) {
					return false
				}
			}
			return true
		}
	}
	return false
}

func boundedInt(v any, max int) bool {
	n, ok := v.(float64)
	return ok && n >= 1 && n <= float64(max) && n == float64(int(n))
}

// ProseMirror allocates a full rectangular map. Bound its area, including
// the active row spans; a lone huge colspan can otherwise inflate every row.
func boundedTable(table editorNode) bool {
	height := len(table.Content)
	end := make([]int, height+1)
	width := 0
	for i, row := range table.Content {
		width -= end[i]
		for _, cell := range row.Content {
			columns, rows := 1, 1
			if v, ok := cell.Attrs["colspan"].(float64); ok && boundedInt(v, 1000) {
				columns = int(v)
			}
			if v, ok := cell.Attrs["rowspan"].(float64); ok && boundedInt(v, 1000) {
				rows = int(v)
			}
			if i+rows > height {
				return false
			}
			width += columns
			end[i+rows] += columns
		}
		if width == 0 || width*height > 100000 {
			return false
		}
	}
	return true
}
