package httpapi

import (
	"net/url"
	"strings"
	"testing"

	"gallerygo/internal/access"
)

func TestAlbumTagSearchHTTP(t *testing.T) {
	f := albumSelectionHTTPFixture(t)
	if _, err := f.db.Exec(`INSERT INTO tags(id,name) VALUES ('a','旅行 %_&+'),('b','旅 Travel'),('c','hidden'),('d','unused');
 INSERT INTO album_tags(album_id,tag_id) VALUES ('media-album','a'),('media-album','b'),('selection-other-album','b'),('selection-private-album','c'),('selection-foreign-album','c')`); err != nil {
		t.Fatal(err)
	}
	const path = "/api/v2/albums?tag_contains="
	read := func(term, params string) listPage[access.Album] {
		t.Helper()
		response := f.reader.request("GET", path+url.QueryEscape(term)+params, nil, "", "")
		if response.Header().Get("Cache-Control") != "private, no-store" || strings.Contains(response.Body.String(), "Travel") {
			t.Fatal("nonprivate response or tag labels in cards")
		}
		return decodeResponse[listPage[access.Album]](t, response, 200)
	}
	expectCode(t, (adminClient{handler: f.http}).request("GET", path+"travel", nil, "", ""), 401, "UNAUTHENTICATED")
	for _, term := range []string{"hidden", "unused", "+旅"} {
		if page := read(term, ""); len(page.Items) != 0 || page.HasMore || page.NextCursor != nil {
			t.Fatal(page)
		}
	}
	if page := read("%_&+", ""); len(page.Items) != 1 || page.Items[0].ID != "media-album" || page.Items[0].MediaCount != 1 {
		t.Fatal(page)
	}
	if page := read("ＴＲＡＶＥＬ", "&source_id=media-source&sort=latest"); len(page.Items) != 2 || page.HasMore {
		t.Fatal(page)
	}
	if page := read("旅", "&source_id=selection-foreign-source"); len(page.Items) != 0 {
		t.Fatal(page)
	}
	first := read("旅", "&limit=1")
	if len(first.Items) != 1 || first.Items[0].ID != "media-album" || !first.HasMore || first.NextCursor == nil {
		t.Fatal(first)
	}
	suffix := "&limit=1&cursor=" + url.QueryEscape(*first.NextCursor)
	if page := read("旅", suffix); len(page.Items) != 1 || page.Items[0].ID != "selection-other-album" || page.HasMore {
		t.Fatal(page)
	}
	expectCode(t, f.reader.request("GET", path+"travel"+suffix, nil, "", ""), 400, "INVALID_CURSOR")
	expectCode(t, f.admin.request("GET", path+url.QueryEscape("旅")+suffix, nil, "", ""), 400, "INVALID_CURSOR")
	for _, bad := range []string{"", "+", "%FF", "%00", "a&tag_contains=b", "a&title_contains=b", "a&tag_id=b", strings.Repeat("x", 257)} {
		expectCode(t, f.reader.request("GET", path+bad, nil, "", ""), 400, "INVALID_FILTER")
	}
	if _, err := f.db.Exec(`UPDATE tags SET name='Renamed' WHERE id='b'`); err != nil {
		t.Fatal(err)
	}
	if page := read("旅", suffix); len(page.Items) != 0 || page.HasMore {
		t.Fatal(page)
	}
	if page := read("renamed", ""); len(page.Items) != 2 {
		t.Fatal(page)
	}
	if _, err := f.db.Exec(`UPDATE users SET scope_id='renew-tag-search',version=version+1 WHERE id=?`, f.user.ID); err != nil {
		t.Fatal(err)
	}
	expectCode(t, f.reader.request("GET", path+url.QueryEscape("旅")+suffix, nil, "", ""), 400, "INVALID_CURSOR")
}
