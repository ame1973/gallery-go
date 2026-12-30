package httpapi

import (
	"net/url"
	"slices"
	"strings"
	"testing"

	"gallerygo/internal/access"
)

func TestAlbumTitleSearchHTTP(t *testing.T) {
	f := albumSelectionHTTPFixture(t)
	const path = "/api/v2/albums?title_contains="
	if _, err := f.db.Exec(`UPDATE albums SET display_name='旅遊 Straße %_&+' WHERE id='media-album';
	 UPDATE albums SET source_name='旅行 STRASSE' WHERE id='selection-unmapped-album';
	 UPDATE albums SET source_name='旅 hidden' WHERE id IN ('selection-private-album','selection-foreign-album')`); err != nil {
		t.Fatal(err)
	}
	check := func(term, selectors string, ids ...string) {
		t.Helper()
		page := decodeResponse[listPage[access.Album]](t, f.reader.request("GET", path+url.QueryEscape(term)+selectors, nil, "", ""), 200)
		got := []string{}
		for _, item := range page.Items {
			got = append(got, item.ID)
		}
		if page.HasMore || page.NextCursor != nil || page.Items == nil || !slices.Equal(got, ids) {
			t.Fatal(term, page)
		}
	}
	check("　ＳＴＲＡＳＳＥ  ", "", "media-album", "selection-unmapped-album")
	check("旅", "&source_id=media-source&sort=name_asc", "selection-unmapped-album", "media-album")
	check("旅", "&source_id=selection-foreign-source")
	check("%_&+", "", "media-album")
	check("hidden", "")
	check("旅行", "&limit=1", "selection-unmapped-album")
	if _, err := f.db.Exec(`UPDATE albums SET display_name='Renamed' WHERE id='selection-unmapped-album'`); err != nil {
		t.Fatal(err)
	}
	check("旅行", "")
	if _, err := f.db.Exec(`UPDATE albums SET display_name=NULL WHERE id='selection-unmapped-album'`); err != nil {
		t.Fatal(err)
	}
	first := path + url.QueryEscape("旅") + "&limit=1"
	expectCode(t, (adminClient{handler: f.http}).request("GET", first, nil, "", ""), 401, "UNAUTHENTICATED")
	response := f.reader.request("GET", first, nil, "", "")
	page := decodeResponse[listPage[access.Album]](t, response, 200)
	if len(page.Items) != 1 || page.Items[0].ID != "media-album" || !page.HasMore || page.NextCursor == nil || response.Header().Get("Cache-Control") != "private, no-store" {
		t.Fatal(page)
	}
	after := "&cursor=" + url.QueryEscape(*page.NextCursor)
	check("旅", after, "selection-unmapped-album")
	expectCode(t, f.reader.request("GET", path+"strasse"+after, nil, "", ""), 400, "INVALID_CURSOR")
	expectCode(t, f.admin.request("GET", first+after, nil, "", ""), 400, "INVALID_CURSOR")
	if _, err := f.db.Exec(`UPDATE users SET scope_id='fresh-search-scope',version=version+1 WHERE id=?`, f.user.ID); err != nil {
		t.Fatal(err)
	}
	expectCode(t, f.reader.request("GET", first+after, nil, "", ""), 400, "INVALID_CURSOR")
	for _, bad := range []string{"", "+", "%00", "%FF", "a&title_contains=b", strings.Repeat("x", 257)} {
		expectCode(t, f.reader.request("GET", path+bad, nil, "", ""), 400, "INVALID_FILTER")
	}
}
