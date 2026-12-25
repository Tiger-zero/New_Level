package server

import (
	"github.com/google/uuid"
	"testing"
)

func TestSnippetLibrary(t *testing.T) {
	a := testApp(t)
	c, other := newPagesClient(t, a), newPagesClient(t, a)
	get := func(c pagesClient) listLibrary {
		return parsePageResult[listLibrary](t, c.call(t, "GET", "snippets", nil, 200))
	}
	original := get(c)
	if len(original.Lists) != 0 || !validUUID(original.Revision) {
		t.Fatal(original)
	}
	body := M{"revision": original.Revision, "lists": []savedList{{
		ID: uuid.NewString(), Title: "采购", Doc: []byte(`{"type":"doc","content":[{"type":"taskList","content":[{"type":"taskItem","content":[{"type":"paragraph"}]}]}]}`),
	}}}
	other.call(t, "PUT", "snippets", body, 409)
	c.call(t, "PUT", "snippets", body, 200)
	c.call(t, "PUT", "snippets", body, 409)
	saved := get(c)
	if len(saved.Lists) != 1 || saved.Lists[0].Title != "采购" || saved.Revision == original.Revision || len(get(other).Lists) != 0 {
		t.Fatal(saved)
	}
	malformed := saved.Lists[0]
	malformed.Doc = []byte(defaultDoc)
	c.call(t, "PUT", "snippets", M{"revision": saved.Revision, "lists": []savedList{malformed}}, 400)
	malformed.Doc = []byte(`{"type":"doc","content":[{"type":"bulletList","content":[{"type":"listItem","content":[{"type":"paragraph","content":[{"type":"text","text":"文件","marks":[{"type":"link","attrs":{"href":"/api/assets/` + uuid.NewString() + `"}}]}]}]}]}]}`)
	c.call(t, "PUT", "snippets", M{"revision": saved.Revision, "lists": []savedList{malformed}}, 400)
	c.call(t, "PUT", "snippets", M{"revision": saved.Revision, "lists": []savedList{}}, 200)
	if len(get(c).Lists) != 0 {
		t.Fatal("missing deletion")
	}
}
