package httpapi

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"gallerygo/internal/auth"
)

func TestLogoutMarkerCommitOrder(t *testing.T) {
	db, h := authFixture(t)
	logout := func() *http.Cookie {
		cookie, csrf, _ := loginHTTP(t, h)
		w := requestAuth(h, "POST", "/api/v2/auth/logout", "", testOrigin, csrf, cookie)
		if w.Code != 204 {
			t.Fatal(w.Code)
		}
		return assertLogoutCookies(t, w, cookie)
	}
	first := logout()
	middle, csrf, _ := loginHTTP(t, h)
	last := logout()
	fresh, _, _ := loginHTTP(t, h)
	if first.Name == last.Name {
		t.Fatal("older logout could overwrite a later boundary")
	}
	// Timestamps cannot determine this order. Denied reads must not extend idle time.
	if _, err := db.Exec(`UPDATE sessions SET created_at=1, last_seen_at=last_seen_at-1000`); err != nil {
		t.Fatal(err)
	}
	check := func(status int, cookies ...*http.Cookie) {
		t.Helper()
		r := httptest.NewRequest("GET", "/api/v2/auth/me", nil)
		for _, cookie := range cookies {
			r.AddCookie(cookie)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != status || len(w.Result().Cookies()) != 0 {
			t.Fatalf("expected %d, got %d", status, w.Code)
		}
	}
	lastSeen := func() int64 {
		var total int64
		if err := db.QueryRow(`SELECT SUM(last_seen_at) FROM sessions`).Scan(&total); err != nil {
			t.Fatal(err)
		}
		return total
	}
	before := lastSeen()
	check(401, middle, first, last)
	check(401, last, middle, first)
	check(401, fresh, &http.Cookie{Name: logoutPrefix + strings.Repeat("a", 64), Value: "1"})
	check(401, fresh, &http.Cookie{Name: logoutPrefix + "bad", Value: "1"})
	check(401, first)
	many := []*http.Cookie{fresh}
	for range auth.MaxLogoutMarkers + 1 {
		many = append(many, first)
	}
	check(401, many...)
	r := httptest.NewRequest("POST", "/api/v2/auth/logout", nil)
	r.Header.Set("Origin", testOrigin)
	r.Header.Set("X-CSRF-Token", csrf)
	r.AddCookie(middle)
	r.AddCookie(last)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 401 || len(w.Result().Cookies()) != 0 || lastSeen() != before {
		t.Fatal("denied session was used or refreshed")
	}
	check(200, middle, first)
	check(200, fresh, last, first)
	check(200, middle) // A separate browser was not revoked.
	if _, err := db.Exec(`DELETE FROM logout_markers`); err != nil {
		t.Fatal(err)
	}
	check(401, fresh, last)
	body, _ := json.Marshal(loginRequest{Username: "owner", Password: testPassword})
	lost := requestAuth(h, "POST", "/api/v2/auth/login", string(body), testOrigin, "", last)
	expectCode(t, lost, 409, "SESSION_COOKIE_CONFLICT")
	if len(lost.Result().Cookies()) != 0 {
		t.Fatal("unknown marker issued a credential")
	}
}

func TestLogoutMarkerRollback(t *testing.T) {
	db, h := authFixture(t)
	cookie, csrf, _ := loginHTTP(t, h)
	if _, err := db.Exec(`CREATE TRIGGER fail_marker BEFORE INSERT ON logout_markers BEGIN SELECT RAISE(ABORT,'failed marker'); END`); err != nil {
		t.Fatal(err)
	}
	w := requestAuth(h, "POST", "/api/v2/auth/logout", "", testOrigin, csrf, cookie)
	if w.Code != 500 || len(w.Result().Cookies()) != 0 {
		t.Fatal("failed logout changed browser state", w.Code)
	}
	if got := requestAuth(h, "GET", "/api/v2/auth/me", "", "", "", cookie); got.Code != 200 {
		t.Fatal("failed marker write did not roll back revocation")
	}
	var changes int
	if err := db.QueryRow(`SELECT COUNT(*) FROM change_log WHERE kind='session' AND operation='delete'`).Scan(&changes); err != nil || changes != 0 {
		t.Fatal("partial logout event", err)
	}
}

func TestLogoutMarkerLoginIntent(t *testing.T) {
	_, h := authFixture(t)
	prepare := func() string {
		t.Helper()
		w := requestAuth(h, "GET", "/api/v2/auth/login-intent", "", "", "", nil)
		var fields map[string]string
		if w.Code != 200 || w.Header().Get("Cache-Control") != "private, no-store" || len(w.Result().Cookies()) != 0 || json.Unmarshal(w.Body.Bytes(), &fields) != nil || len(fields) != 1 || len(fields["intent"]) != 59 {
			t.Fatal("expected only a private form snapshot")
		}
		return fields["intent"]
	}
	before := prepare()
	cookie, csrf, _ := loginHTTP(t, h)
	logout := requestAuth(h, "POST", "/api/v2/auth/logout", "", testOrigin, csrf, cookie)
	if logout.Code != 204 {
		t.Fatal(logout.Code)
	}
	marker := assertLogoutCookies(t, logout, cookie)
	after := prepare()
	submit := func(value string, attached *http.Cookie, status int) *http.Cookie {
		t.Helper()
		body, _ := json.Marshal(loginRequest{Username: "owner", Password: testPassword, Intent: &value})
		w := requestAuth(h, "POST", "/api/v2/auth/login", string(body), testOrigin, "", attached)
		if w.Code != status {
			t.Fatalf("expected login %d, got %d", status, w.Code)
		}
		cookies := w.Result().Cookies()
		if status == 409 {
			if len(cookies) != 0 || !strings.Contains(w.Body.String(), "VERSION_CONFLICT") {
				t.Fatal("expected a conflict without cookies")
			}
			return nil
		}
		if len(cookies) != 1 {
			t.Fatal("expected one session")
		}
		return cookies[0]
	}
	for _, v := range []string{"", strings.Repeat("a", 59), before} {
		submit(v, marker, 409)
	}
	// The credential POST was sent without the later marker. Authentication
	// must still compare the earlier form snapshot when the marker is present.
	late := submit(before, nil, 200)
	fresh := submit(after, marker, 200)
	for _, tc := range []struct {
		cookie *http.Cookie
		status int
	}{{late, 401}, {fresh, 200}} {
		r := httptest.NewRequest("GET", "/api/v2/auth/me", nil)
		r.AddCookie(marker)
		r.AddCookie(tc.cookie)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != tc.status {
			t.Fatalf("expected session status %d, got %d", tc.status, w.Code)
		}
	}
}
