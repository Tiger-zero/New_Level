package server

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"github.com/google/uuid"
)

func TestDocumentBlocksLinksAndOutline(t *testing.T) {
	file := uuid.NewString()
	page := uuid.NewString()
	raw := json.RawMessage(fmt.Sprintf(`{"type":"doc","content":[
        {"type":"heading","attrs":{"level":2},"content":[
          {"type":"text","text":"标题","marks":[{"type":"link","attrs":{"href":"/p/%s#b-%s"}}]},
          {"type":"hardBreak"},{"type":"text","text":"说明"}]},
        {"type":"blockquote","content":[{"type":"heading","attrs":{"level":3},"content":[{"type":"text","text":"引用标题"}]}]},
        {"type":"paragraph","content":[{"type":"text","text":"文件","marks":[{"type":"link","attrs":{"href":"/api/assets/%s"}}]}]},
        {"type":"attachment","attrs":{"name":"附件","assetId":"%s"}}
    ]}`, page, uuid.NewString(), file, file))
	if _, err := inspectDocument(raw, false); err == nil {
		t.Fatal("missing IDs were accepted by strict validation")
	}
	d, err := inspectDocument(raw, true)
	if err != nil {
		t.Fatal(err)
	}
	if len(d.blocks) != 5 || d.blocks[1].Body != "" || d.blocks[2].Body != "引用标题" || d.blocks[4].Body != "附件" {
		t.Fatal(d.blocks)
	}
	if len(d.assets) != 1 || d.assets[0] != file {
		t.Fatal(d.assets)
	}
	if _, err := inspectDocument(d.raw, false); err != nil {
		t.Fatal("assigned IDs were not persisted", err)
	}
	outline, err := pageOutline(d.raw)
	if err != nil || len(outline) != 1 || outline[0].ID != d.blocks[0].ID || outline[0].Level != 2 || outline[0].Text != "标题\n说明" {
		t.Fatalf("outline %+v: %v", outline, err)
	}
}

func TestMergedTableRow(t *testing.T) {
	raw := json.RawMessage(`{"type":"doc","content":[{"type":"table","content":[
		{"type":"tableRow","content":[{"type":"tableCell","attrs":{"rowspan":2},"content":[{"type":"paragraph"}]}]},
		{"type":"tableRow"}
	]}]}`)
	doc, err := inspectDocument(raw, true)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := inspectDocument(doc.raw, false); err != nil {
		t.Fatal("cannot save table with a fully spanned row", err)
	}
}

func TestTableOfContentsBlock(t *testing.T) {
	raw := json.RawMessage(`{"type":"doc","content":[
		{"type":"tableOfContents"},
		{"type":"heading","attrs":{"level":2},"content":[{"type":"text","text":"章节"}]},
		{"type":"tableOfContents"}
	]}`)
	doc, err := inspectDocument(raw, true)
	if err != nil {
		t.Fatal(err)
	}
	saved, err := inspectDocument(doc.raw, false)
	if err != nil {
		t.Fatal(err)
	}
	if len(saved.blocks) != 3 || saved.blocks[0].ID == saved.blocks[2].ID || saved.blocks[0].Body != "" || saved.blocks[2].Body != "" {
		t.Fatalf("expected distinct directory blocks without indexed text: %+v", saved.blocks)
	}
	outline, err := pageOutline(saved.raw)
	if err != nil || len(outline) != 1 || outline[0].ID != saved.blocks[1].ID || outline[0].Text != "章节" {
		t.Fatalf("outline %+v: %v", outline, err)
	}
}

func TestDocumentValidation(t *testing.T) {
	id := uuid.NewString()
	cases := []string{
		`{"type":"blockquote","content":[{"type":"tableOfContents"}]}`,
		`{"type":"tableOfContents","content":[{"type":"paragraph"}]}`,
		`{"type":"tableOfContents","attrs":{"headings":["缓存标题"]}}`,
		`{"type":"tableOfContents","marks":[{"type":"bold"}]}`,
		`{"type":"tableOfContents","text":"缓存标题"}`,
		`{"type":"table","content":[{"type":"paragraph"}]}`,
		`{"type":"tableCell","content":[]}`,
		`{"type":"paragraph","content":[{"type":"heading","attrs":{"level":2}}]}`,
		`{"type":"taskList","content":[{"type":"taskItem","content":[{"type":"blockquote","content":[{"type":"paragraph"}]}]}]}`,
		`{"type":"paragraph","content":[{"type":"text","text":"正文","marks":[{"type":"unknown"}]}]}`,
		`{"type":"paragraph","content":[{"type":"text","text":"正文","marks":[{"type":"bold"},{"type":"bold"}]}]}`,
		`{"type":"paragraph","content":[{"type":"text","text":"正文","marks":[{"type":"bold"},{"type":"code"}]}]}`,
		`{"type":"codeBlock","content":[{"type":"text","text":"正文","marks":[{"type":"bold"}]}]}`,
		`{"type":"heading","attrs":{"level":1.5}}`,
		`{"type":"image","attrs":{"assetId":["bad"]}}`,
		`{"type":"image","attrs":{"assetId":"` + id + `","src":"https://example.org/"}}`,
		`{"type":"image","attrs":{"assetId":"` + id + `","src":"/api/assets/` + uuid.NewString() + `"}}`,
		`{"type":"paragraph","attrs":{"id":"` + id + `"}},{"type":"paragraph","attrs":{"id":"` + strings.ToUpper(id) + `"}}`,
		strings.Repeat(`{"type":"blockquote","content":[`, 71) + `{"type":"paragraph"}` + strings.Repeat("]}", 71),
	}
	for _, href := range []string{"", "/p/invalid", "/P/" + id, "#b-negative", "javascript:alert(1)", "//host/", "https://", "mailto:/path", "https://example.org/a b", "https://example.org/100%"} {
		cases = append(cases, `{"type":"paragraph","content":[{"type":"text","text":"正文","marks":[{"type":"link","attrs":{"href":"`+href+`"}}]}]}`)
	}
	for _, content := range cases {
		doc := json.RawMessage(`{"type":"doc","content":[` + content + `]}`)
		if !json.Valid(doc) {
			t.Fatal("malformed fixture", content)
		}
		if _, err := inspectDocument(doc, true); err == nil {
			t.Errorf("invalid node accepted: %s", content)
		}
	}
}
