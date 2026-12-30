package httpapi

import (
	"net/url"
	"strings"
	"testing"
)

func TestSearchSourcesHTTP(t *testing.T) {
	f := albumSelectionHTTPFixture(t)
	const path = "/api/v2/search/sources"
	expectCode(t, (adminClient{handler: f.http}).request("GET", path, nil, "", ""), 401, "UNAUTHENTICATED")
	expectCode(t, f.reader.request("GET", path+"?root_name=x", nil, "", ""), 400, "INVALID_FILTER")
	expectCode(t, f.reader.request("GET", path+"?cursor=", nil, "", ""), 400, "INVALID_CURSOR")
	if _, err := f.db.Exec(`UPDATE albums SET display_name='Visible title' WHERE id='media-album';
 INSERT INTO sources(id,library_id,name,root_path,mapping_json,state,created_at) VALUES
 ('a-private','media-library','secret-one','/secret-one','{}','healthy',0),
 ('b-pending','media-library','secret-two','/secret-two','{}','healthy',0),
 ('z-other','media-library','secret-three','/secret-three','{}','unavailable',0);
 INSERT INTO albums(id,library_id,source_id,source_name,access_restricted,label_pending,created_at,updated_at) VALUES
 ('a-first','media-library','media-source','secret-restricted',1,0,0,0),
 ('a-private','media-library','a-private','secret-private',1,0,0,0),
 ('b-pending','media-library','b-pending','secret-pending',0,1,0,0),
 ('z-other','media-library','z-other','旅行',0,0,0,0)`); err != nil {
		t.Fatal(err)
	}
	read := func(query string) listPage[map[string]string] {
		t.Helper()
		r := f.reader.request("GET", path+query, nil, "", "")
		page := decodeResponse[listPage[map[string]string]](t, r, 200)
		if r.Header().Get("Cache-Control") != "private, no-store" || strings.Contains(r.Body.String(), "secret") || strings.Contains(r.Body.String(), f.source) {
			t.Fatal("source choices must be private and omit configuration")
		}
		return page
	}
	first := read("?limit=1")
	if len(first.Items) != 1 || len(first.Items[0]) != 3 || first.Items[0]["id"] != "media-source" || first.Items[0]["library_name"] != "Media fixture" || first.Items[0]["example_title"] != "Visible title" || !first.HasMore || first.NextCursor == nil {
		t.Fatal(first)
	}
	after := "?cursor=" + url.QueryEscape(*first.NextCursor)
	if last := read(after); len(last.Items) != 1 || last.Items[0]["id"] != "z-other" || last.Items[0]["example_title"] != "旅行" || last.HasMore {
		t.Fatal(last)
	}
	expectCode(t, f.admin.request("GET", path+after, nil, "", ""), 400, "INVALID_CURSOR")
	if _, err := f.db.Exec(`UPDATE sources SET is_active=0 WHERE id='z-other'`); err != nil {
		t.Fatal(err)
	}
	if last := read(after); len(last.Items) != 0 || last.HasMore {
		t.Fatal(last)
	}
	if _, err := f.db.Exec(`DELETE FROM library_access WHERE library_id='media-library'; UPDATE users SET scope_id='changed',version=version+1 WHERE id=?`, f.user.ID); err != nil {
		t.Fatal(err)
	}
	expectCode(t, f.reader.request("GET", path+after, nil, "", ""), 400, "INVALID_CURSOR")
	if page := read(""); page.Items == nil || len(page.Items) != 0 || page.HasMore {
		t.Fatal(page)
	}
}
