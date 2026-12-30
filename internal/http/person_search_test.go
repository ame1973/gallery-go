package httpapi

import (
	"net/url"
	"strings"
	"testing"

	"gallerygo/internal/access"
)

func TestPeopleHTTPNameSearch(t *testing.T) {
	f := personMetadataHTTPFixture(t)
	if _, err := f.db.Exec(`UPDATE people SET display_name='陳 Straße %_&+' WHERE id='metadata-person';
 INSERT INTO people(id,source_id,relative_path,source_name,created_at) VALUES
 ('person-a','media-source','A','Unrelated',0),('person-b','media-source','B','陳 Straße %_&+',0),('person-c','media-source','C','陳 hidden',0);
 INSERT INTO albums(id,library_id,source_id,person_id,source_name,access_restricted,created_at,updated_at) VALUES
 ('album-a','media-library','media-source','person-a','A',0,0,0),('album-b','media-library','media-source','person-b','B',0,0,0),
 ('album-c','media-library','media-source','person-c','C',1,0,0),('album-d','media-library','media-source','metadata-person','D',1,0,0);
 INSERT INTO media(id,album_id,kind,file_name,created_at,updated_at) VALUES('0-private','album-d','image','private.jpg',0,0)`); err != nil {
		t.Fatal(err)
	}
	const path = "/api/v2/people?name_contains="
	query := path + url.QueryEscape("陳") + "&limit=1"
	expectCode(t, (adminClient{handler: f.http}).request("GET", query, nil, "", ""), 401, "UNAUTHENTICATED")
	read := func(route string) listPage[access.Person] {
		t.Helper()
		response := f.reader.request("GET", route, nil, "", "")
		if response.Header().Get("Cache-Control") != "private, no-store" || strings.Contains(response.Body.String(), "hidden") {
			t.Fatal("nonprivate search result")
		}
		return decodeResponse[listPage[access.Person]](t, response, 200)
	}
	first := read(query)
	if !first.HasMore || first.NextCursor == nil || len(first.Items) != 1 {
		t.Fatal(first)
	}
	p := first.Items[0]
	if p.ID != "metadata-person" || p.AlbumCount != 1 || p.CoverMediaID == nil || *p.CoverMediaID != "protected" {
		t.Fatal(p)
	}
	after := "&cursor=" + url.QueryEscape(*first.NextCursor)
	last := read(query + after)
	if last.HasMore || len(last.Items) != 1 || last.Items[0].ID != "person-b" || last.Items[0].Name != p.Name {
		t.Fatal(last)
	}
	if both := read(path + url.QueryEscape("ＳＴＲＡＳＳＥ %_&+")); len(both.Items) != 2 {
		t.Fatal(both)
	}
	for _, term := range []string{"Folder creator", "hidden", "Private/Creator"} {
		if page := read(path + url.QueryEscape(term)); len(page.Items) != 0 || page.HasMore {
			t.Fatal(page)
		}
	}
	expectCode(t, f.reader.request("GET", path+"changed"+after, nil, "", ""), 400, "INVALID_CURSOR")
	expectCode(t, f.admin.request("GET", query+after, nil, "", ""), 400, "INVALID_CURSOR")
	for _, bad := range []string{"", "+", "%00", "%ff", "a&name_contains=b", strings.Repeat("x", 257)} {
		expectCode(t, f.reader.request("GET", path+bad, nil, "", ""), 400, "INVALID_FILTER")
	}
	expectCode(t, f.reader.request("GET", "/api/v2/people/metadata-person/albums?name_contains=x", nil, "", ""), 400, "INVALID_FILTER")
	if _, err := f.db.Exec(`UPDATE people SET label_pending=1 WHERE id='person-b'`); err != nil {
		t.Fatal(err)
	}
	if page := read(query + after); len(page.Items) != 0 || page.HasMore {
		t.Fatal(page)
	}
	if _, err := f.db.Exec(`UPDATE users SET scope_id='fresh-person-search',version=version+1 WHERE id=?`, f.user.ID); err != nil {
		t.Fatal(err)
	}
	expectCode(t, f.reader.request("GET", query+after, nil, "", ""), 400, "INVALID_CURSOR")
}
