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
