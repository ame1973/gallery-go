package httpapi

import (
	"net/url"
	"strings"
	"testing"

	"gallerygo/internal/media"
	"gallerygo/internal/search"
)

func TestFilenameSearchHTTP(t *testing.T) {
	f := albumSelectionHTTPFixture(t)
	const path = "/api/v2/media?filename_contains="
	expectCode(t, (adminClient{handler: f.http}).request("GET", path+"png", nil, "", ""), 401, "UNAUTHENTICATED")
	for _, raw := range []string{"", "filename_contains=", "filename_contains=+", "filename_contains=%00", "filename_contains=%FF", "filename_contains=x&filename_contains=y", "filename_contains=a&unsupported=y", "filename_contains=" + strings.Repeat("a", 257)} {
		expectCode(t, f.reader.request("GET", "/api/v2/media?"+raw, nil, "", ""), 400, "INVALID_FILTER")
	}
	if _, err := f.db.Exec(`INSERT INTO media(id,album_id,kind,file_name,availability,created_at,updated_at) VALUES
 ('a','media-album','image','private-dir/Before.png','available',0,0),
 ('b','selection-other-album','image','private-dir\旅行 %_&+.png','available',0,0),
 ('c','selection-private-album','image','hidden.png','available',0,0),
 ('d','selection-foreign-album','image','hidden.png','available',0,0),
 ('e','media-album','image','hidden.png','archived',0,0)`); err != nil {
		t.Fatal(err)
	}
	tx, err := f.db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	if err := search.IndexMediaTx(t.Context(), tx, "a"); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	if _, err := f.db.Exec(`UPDATE media SET file_name='private-dir/After.png',version=version+1 WHERE id='a'`); err != nil {
		t.Fatal(err)
	}
	read := func(term, params string) listPage[media.Metadata] {
		t.Helper()
		r := f.reader.request("GET", path+url.QueryEscape(term)+params, nil, "", "")
		if r.Header().Get("Cache-Control") != "private, no-store" || strings.Contains(r.Body.String(), "private-dir") {
			t.Fatal("private filename search response")
		}
		return decodeResponse[listPage[media.Metadata]](t, r, 200)
	}
	for _, term := range []string{"hidden", "private-dir", "Before"} {
		if result := read(term, ""); len(result.Items) != 0 || result.HasMore {
			t.Fatal(result)
		}
	}
	if page := read("ＡＦＴＥＲ", ""); len(page.Items) != 1 || page.Items[0].FileName != "After.png" {
		t.Fatal(page)
	}
	if page := read("旅行 %_&+", ""); len(page.Items) != 1 || page.Items[0].ID != "b" {
		t.Fatal(page)
	}
	first := read(".png", "&limit=2")
	if len(first.Items) != 2 || first.Items[0].ID != "a" || first.Items[1].ID != "b" || !first.HasMore || first.NextCursor == nil {
		t.Fatal(first)
	}
	after := "&cursor=" + url.QueryEscape(*first.NextCursor)
	if page := read(".png", after); len(page.Items) != 1 || page.Items[0].ID != "protected" || page.Items[0].Revision == nil || page.HasMore {
		t.Fatal(page)
	}
	expectCode(t, f.reader.request("GET", path+"png"+after, nil, "", ""), 400, "INVALID_CURSOR")
	expectCode(t, f.admin.request("GET", path+".png"+after, nil, "", ""), 400, "INVALID_CURSOR")
	if _, err := f.db.Exec(`UPDATE source_entries SET source_verified=0 WHERE id='media-entry'`); err != nil {
		t.Fatal(err)
	}
	if page := read(".png", after); len(page.Items) != 0 {
		t.Fatal(page)
	}
	if _, err := f.db.Exec(`UPDATE users SET scope_id='file-search-scope',version=version+1 WHERE id=?`, f.user.ID); err != nil {
		t.Fatal(err)
	}
	expectCode(t, f.reader.request("GET", path+".png"+after, nil, "", ""), 400, "INVALID_CURSOR")
}
