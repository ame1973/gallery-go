package httpapi

import (
	"net/url"
	"strings"
	"testing"
)

func TestSourceFilteredPeopleAndFilesHTTP(t *testing.T) {
	f := albumSelectionHTTPFixture(t)
	if _, err := f.db.Exec(`INSERT INTO sources(id,library_id,name,root_path,mapping_json,state,created_at) VALUES
 ('second','media-library','second','/never-open-second','{}','healthy',0);
 INSERT INTO people(id,source_id,relative_path,source_name,created_at) VALUES
 ('a','second','A','Same label',0),('b','media-source','B','Same label',0);
 INSERT INTO albums(id,library_id,source_id,person_id,source_name,created_at,updated_at) VALUES
 ('second-album','media-library','second','a','Other',0,0),
 ('third-album','media-library','media-source','b','Third',0,0);
 INSERT INTO media(id,album_id,kind,file_name,created_at,updated_at) VALUES
 ('a','second-album','video','Same.mp4',0,0),
 ('b','third-album','video','Same.mp4',0,0),
 ('c','media-album','image','Same.jpg',0,0),
 ('d','selection-private-album','video','Same.mp4',0,0),
 ('e','selection-foreign-album','video','Same.mp4',0,0),
 ('f','media-album','video','Same.mp4',0,0)`); err != nil {
		t.Fatal(err)
	}
	for path, last := range map[string]string{
		"/api/v2/people?name_contains=same":               "selection-person",
		"/api/v2/media?filename_contains=same&kind=video": "f",
	} {
		t.Run(path, func(t *testing.T) {
			type result struct {
				ID string `json:"id"`
			}
			read := func(params string) listPage[result] {
				t.Helper()
				return decodeResponse[listPage[result]](t, f.reader.request("GET", path+params, nil, "", ""), 200)
			}
			for _, bad := range []string{"", "a&source_id=b", "a%2Fb", "a%5Cb", "+id", "%00", "%FF", "%E2%80%AE", strings.Repeat("a", 65)} {
				expectCode(t, f.reader.request("GET", path+"&source_id="+bad, nil, "", ""), 400, "INVALID_FILTER")
			}
			for _, hidden := range []string{"selection-foreign-source", "unknown"} {
				if p := read("&source_id=" + hidden); p.Items == nil || len(p.Items) != 0 || p.HasMore {
					t.Fatal(p)
				}
			}
			if p := read("&source_id=second"); len(p.Items) != 1 || p.Items[0].ID != "a" || p.HasMore {
				t.Fatal(p)
			}
			const filter = "&source_id=media-source&limit=1"
			first := read(filter)
			if len(first.Items) != 1 || first.Items[0].ID != "b" || !first.HasMore || first.NextCursor == nil {
				t.Fatal(first)
			}
			cursor := "&cursor=" + url.QueryEscape(*first.NextCursor)
			if p := read(filter + cursor); len(p.Items) != 1 || p.Items[0].ID != last || p.HasMore {
				t.Fatal(p)
			}
			for _, changed := range []string{"", "&source_id=second"} {
				expectCode(t, f.reader.request("GET", path+changed+cursor, nil, "", ""), 400, "INVALID_CURSOR")
			}
		})
	}
}
