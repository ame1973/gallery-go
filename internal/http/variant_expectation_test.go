package httpapi

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
)

func TestVariantContentOptionalIdentityAndRevisionFence(t *testing.T) {
	f := protectedMedia(t)
	reader, err := f.serviceAuth(t)
	if err != nil {
		t.Fatal(err)
	}
	query := func(user, scope, revision string) string {
		return f.variantURL + "?" + (url.Values{
			"expected_user_id":     {user},
			"expected_scope_id":    {scope},
			"expected_revision_id": {revision},
		}).Encode()
	}
	matching := query(reader.User.ID, reader.User.ScopeID, "revision")
	wrong := []string{
		query("other-account", reader.User.ScopeID, "revision"),
		query(reader.User.ID, "other-scope", "revision"),
		query(reader.User.ID, reader.User.ScopeID, "other-revision"),
	}
	for _, method := range []string{http.MethodGet, http.MethodHead} {
		w := mediaRequest(f.reader, method, matching, nil)
		if w.Code != http.StatusOK || (method == http.MethodGet && !bytes.Equal(w.Body.Bytes(), f.data)) {
			t.Fatalf("matching context %s: status=%d", method, w.Code)
		}
		for _, path := range wrong {
			for _, headers := range []http.Header{nil, {"Range": {"bytes=0-1"}}, {"If-None-Match": {`"sha256-` + f.hash + `"`}}} {
				w = mediaRequest(f.reader, method, path, headers)
				expectCode(t, w, http.StatusNotFound, "NOT_FOUND")
				if w.Header().Get("ETag") != "" || w.Header().Get("Content-Range") != "" || bytes.Contains(w.Body.Bytes(), f.data) {
					t.Fatal("mismatched preview received bytes or validators", method, w.Header())
				}
			}
		}
	}
	w := mediaRequest(f.reader, http.MethodGet, matching, http.Header{"Range": {"bytes=0-1"}})
	if w.Code != http.StatusPartialContent || !bytes.Equal(w.Body.Bytes(), f.data[:2]) {
		t.Fatal("matching preview lost Range support", w.Code)
	}
	w = mediaRequest(f.reader, http.MethodHead, matching, http.Header{"If-None-Match": {`"sha256-` + f.hash + `"`}})
	if w.Code != http.StatusNotModified {
		t.Fatal("matching preview lost conditional HEAD support", w.Code)
	}
	// Another account has access as an administrator but cannot adopt the page's identity.
	expectCode(t, mediaRequest(f.admin, http.MethodGet, matching, nil), http.StatusNotFound, "NOT_FOUND")
	if mediaRequest(f.admin, http.MethodGet, f.variantURL, nil).Code != http.StatusOK {
		t.Fatal("legacy no-expectation preview became unavailable")
	}
	expectCode(t, mediaRequest(adminClient{handler: f.http}, http.MethodGet, matching, nil), http.StatusUnauthorized, "UNAUTHENTICATED")
	if _, err := f.db.Exec(`UPDATE users SET download_original=0 WHERE id=?`, f.user.ID); err != nil {
		t.Fatal(err)
	}
	if mediaRequest(f.reader, http.MethodGet, matching, nil).Code != http.StatusOK {
		t.Fatal("original-download policy incorrectly controlled preview")
	}
	if _, err := f.db.Exec(`DELETE FROM user_groups WHERE user_id=?`, f.user.ID); err != nil {
		t.Fatal(err)
	}
	expectCode(t, mediaRequest(f.reader, http.MethodGet, matching, nil), http.StatusNotFound, "NOT_FOUND")
}

func TestVariantContentRejectsPartialAndMalformedExpectations(t *testing.T) {
	f := protectedMedia(t)
	queries := []string{
		"expected_user_id=reader",
		"expected_user_id=reader&expected_scope_id=scope",
		"expected_user_id=&expected_scope_id=scope&expected_revision_id=revision",
		"expected_user_id=reader&expected_scope_id=&expected_revision_id=revision",
		"expected_user_id=reader&expected_scope_id=scope&expected_revision_id=",
		"expected_user_id=reader&expected_user_id=reader&expected_scope_id=scope&expected_revision_id=revision",
		"expected_user_id=reader&expected_scope_id=scope&expected_scope_id=scope&expected_revision_id=revision",
		"expected_user_id=reader&expected_scope_id=scope&expected_revision_id=revision&expected_revision_id=revision",
		"expected_user_id=%GG&expected_scope_id=scope&expected_revision_id=revision",
		"expected_user_id=%FF&expected_scope_id=scope&expected_revision_id=revision",
		"expected_user_id=reader&expected_scope_id=%00&expected_revision_id=revision",
		"expected_user_id=reader&expected_scope_id=scope&expected_revision_id=" + strings.Repeat("a", 129),
		"expected_user_id=reader&expected_scope_id=scope&expected_revision_id=" + url.QueryEscape(strings.Repeat("圖", 43)),
	}
	for _, raw := range queries {
		for _, method := range []string{http.MethodGet, http.MethodHead} {
			r := httptest.NewRequest(method, f.variantURL, nil)
			r.URL.RawQuery = raw
			r.Header.Set("Range", "bytes=0-1")
			r.AddCookie(f.reader.cookie)
			w := httptest.NewRecorder()
			f.http.ServeHTTP(w, r)
			expectCode(t, w, http.StatusBadRequest, "INVALID_FILTER")
			if w.Header().Get("ETag") != "" || w.Header().Get("Content-Range") != "" {
				t.Fatal("invalid preview context returned validators", raw, method)
			}
		}
	}
}
