package httpapi

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestSessionCookieLogoutObservation(t *testing.T) {
	_, h := authFixture(t)
	cookie, csrf, _ := loginHTTP(t, h)
	const header = "X-GalleryGo-Session-Cookie"
	const me = "/api/v2/auth/me"
	for _, tc := range []struct {
		path        string
		cookie      *http.Cookie
		status      int
		observation string
	}{
		{me, nil, 401, "absent"},
		{me, cookie, 200, ""},
		{me, &http.Cookie{Name: sessionCookie, Value: "bad"}, 401, ""},
		{me, &http.Cookie{Name: cookie.Name, Value: "mismatch"}, 401, "conflict"},
		{"/api/v2/auth/sessions", nil, 401, ""},
	} {
		w := requestAuth(h, "GET", tc.path, "", "", "", tc.cookie)
		if w.Code != tc.status || w.Header().Get(header) != tc.observation || len(w.Result().Cookies()) != 0 {
			t.Errorf("%s: status %d observation %q, expected %d %q", tc.path, w.Code, w.Header().Get(header), tc.status, tc.observation)
		}
	}
	if w := requestAuth(h, "POST", "/api/v2/auth/logout", "", testOrigin, csrf, cookie); w.Code != 204 {
		t.Fatal(w.Code)
	}
	w := requestAuth(h, "GET", me, "", "", "", cookie)
	if w.Code != 401 || w.Header().Get(header) != "" {
		t.Fatal("revoked credential was reported absent")
	}
}

func TestSessionCookieConfirmSpecificLogout(t *testing.T) {
	db, h := authFixture(t)
	const receipt = "X-GalleryGo-Logout-Receipt"
	const confirmed = "X-GalleryGo-Logout-Confirmed"
	logout := func() (*http.Cookie, string, *http.Cookie) {
		t.Helper()
		cookie, csrf, _ := loginHTTP(t, h)
		w := requestAuth(h, "POST", "/api/v2/auth/logout", "", testOrigin, csrf, cookie)
		marker := assertLogoutCookies(t, w, cookie)
		value := w.Header().Get(receipt)
		if w.Code != 204 || len(value) != 64 || strings.Contains(marker.Name, value) || strings.Contains(value, cookie.Value) {
			t.Fatal("expected a separate non-credential logout receipt")
		}
		return marker, value, cookie
	}
	old, previous, _ := logout()
	marker, current, revoked := logout()
	check := func(want bool, values []string, cookies ...*http.Cookie) {
		t.Helper()
		r := httptest.NewRequest("GET", "/api/v2/auth/me", nil)
		for _, value := range values {
			r.Header.Add(receipt, value)
		}
		for _, cookie := range cookies {
			r.AddCookie(cookie)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != 401 || w.Header().Get(receipt) != "" || len(w.Result().Cookies()) != 0 {
			t.Fatal("check changed session or returned a receipt")
		}
		if want {
			if w.Header().Get(confirmed) != "true" || w.Header().Get("X-GalleryGo-Session-Cookie") != "absent" {
				t.Fatal("missing logout confirmation")
			}
		} else if w.Header().Get(confirmed) != "" {
			t.Fatal("unexpected logout confirmation")
		}
	}
	check(false, nil, marker)
	check(false, []string{current})
	check(false, []string{current}, old)
	check(false, []string{previous}, marker)
	check(false, []string{current, current}, marker)
	check(false, []string{current}, marker, revoked)
	check(false, []string{current}, marker, &http.Cookie{Name: conflictMarker, Value: "1"})
	check(true, []string{current}, old, marker)
	check(true, []string{current}, marker)
	if _, err := db.Exec(`DELETE FROM logout_markers`); err != nil {
		t.Fatal(err)
	}
	check(false, []string{current}, marker)
}

func assertLogoutCookies(t *testing.T, w *httptest.ResponseRecorder, old *http.Cookie) *http.Cookie {
	t.Helper()
	cookies := w.Result().Cookies()
	if len(cookies) != 2 {
		t.Fatalf("expected an expiry and a logout marker, got %d cookies", len(cookies))
	}
	checkExpiredCookie(t, cookies[0], old)
	marker := cookies[1]
	if !strings.HasPrefix(marker.Name, logoutPrefix) || marker.Value != "1" || marker.MaxAge != 30*24*3600 || !marker.Secure || !marker.HttpOnly || marker.Domain != "" || marker.Path != "/" || marker.SameSite != http.SameSiteLaxMode || strings.Contains(marker.Name, old.Value) {
		t.Fatal("unsafe logout marker")
	}
	return marker
}

func assertSessionExpiry(t *testing.T, w *httptest.ResponseRecorder, old *http.Cookie) {
	t.Helper()
	cookies := w.Result().Cookies()
	if len(cookies) != 1 {
		t.Fatalf("expected one expiry, got %d cookies", len(cookies))
	}
	checkExpiredCookie(t, cookies[0], old)
}

func checkExpiredCookie(t *testing.T, expired, old *http.Cookie) {
	t.Helper()
	if expired.Name != old.Name || expired.Value != "" || expired.MaxAge != -1 || expired.Expires.IsZero() || !expired.Expires.Before(time.Now()) || !expired.Secure || !expired.HttpOnly || expired.SameSite != http.SameSiteLaxMode || expired.Domain != "" || expired.Path != "/" {
		t.Fatal("missing or unsafe expiry for the previous credential")
	}
}

func assertCookieReplacement(t *testing.T, w *httptest.ResponseRecorder, old *http.Cookie) *http.Cookie {
	t.Helper()
	cookies := w.Result().Cookies()
	if len(cookies) != 2 {
		t.Fatalf("expected issuance and expiry, got %d cookies", len(cookies))
	}
	fresh := cookies[0]
	if fresh.Name == old.Name || fresh.Value == old.Value || fresh.Name != sessionCookieName(fresh.Value) || fresh.MaxAge <= 0 || !fresh.Secure || !fresh.HttpOnly || fresh.SameSite != http.SameSiteLaxMode || fresh.Domain != "" || fresh.Path != "/" {
		t.Fatal("replacement did not issue a distinct secure cookie")
	}
	checkExpiredCookie(t, cookies[1], old)
	return fresh
}

func TestSessionCookieUpgradeAndReplacement(t *testing.T) {
	_, h := authFixture(t)
	body, _ := json.Marshal(loginRequest{Username: "owner", Password: testPassword})
	cookie, _, _ := loginHTTP(t, h)
	cookie.Name = sessionCookie // A pre-upgrade client still has only the fixed name.
	for range 2 {
		if got := requestAuth(h, "GET", "/api/v2/auth/me", "", "", "", cookie); got.Code != 200 {
			t.Fatal("existing credential refused", got.Code)
		}
		w := requestAuth(h, "POST", "/api/v2/auth/login", string(body), testOrigin, "", cookie)
		if w.Code != 200 {
			t.Fatal("login failed", w.Code)
		}
		fresh := assertCookieReplacement(t, w, cookie)
		if got := requestAuth(h, "GET", "/api/v2/auth/me", "", "", "", cookie); got.Code != 401 {
			t.Fatal("replaced credential was not revoked")
		}
		cookie = fresh
	}
	legacy, csrf, _ := loginHTTP(t, h)
	legacy.Name = sessionCookie
	w := requestAuth(h, "POST", "/api/v2/auth/logout", "", testOrigin, csrf, legacy)
	if w.Code != 204 {
		t.Fatal("legacy logout failed", w.Code)
	}
	assertLogoutCookies(t, w, legacy)
	if got := requestAuth(h, "GET", "/api/v2/auth/me", "", "", "", cookie); got.Code != 200 {
		t.Fatal("unrelated session lost")
	}
}

func TestSessionCookieConflictNeverSelectsOrIssuesCredentials(t *testing.T) {
	db, h := authFixture(t)
	first, csrf, _ := loginHTTP(t, h)
	second, _, _ := loginHTTP(t, h)
	legacy := &http.Cookie{Name: sessionCookie, Value: first.Value}
	wrong := &http.Cookie{Name: first.Name, Value: second.Value}
	body, _ := json.Marshal(loginRequest{Username: "owner", Password: testPassword})
	for _, cookies := range [][]*http.Cookie{
		{first, second}, {second, first}, {first, first}, {legacy, second}, {second, legacy},
		{wrong}, {first, {Name: sessionCookie + "-invalid", Value: "bad"}},
	} {
		for _, op := range []string{"me", "logout", "login"} {
			method := "POST"
			if op == "me" {
				method = "GET"
			}
			r := httptest.NewRequest(method, "/api/v2/auth/"+op, strings.NewReader(string(body)))
			r.Header.Set("Content-Type", "application/json")
			r.Header.Set("Origin", testOrigin)
			r.Header.Set("X-CSRF-Token", csrf)
			for _, cookie := range cookies {
				r.AddCookie(cookie)
			}
			w := httptest.NewRecorder()
			h.ServeHTTP(w, r)
			if op == "login" {
				expectCode(t, w, 409, "SESSION_COOKIE_CONFLICT")
			} else {
				expectCode(t, w, 401, "UNAUTHENTICATED")
			}
			if len(cookies) > 1 {
				assertConflictMarker(t, w)
			} else if len(w.Header().Values("Set-Cookie")) != 0 {
				t.Fatal("single invalid cookie changed the jar")
			}
		}
	}
	var sessions, active int
	if err := db.QueryRow(`SELECT COUNT(*), COUNT(*) FILTER (WHERE revoked_at IS NULL) FROM sessions`).Scan(&sessions, &active); err != nil || sessions != 2 || active != 2 {
		t.Fatal("unexpected session mutation", err, sessions, active)
	}
}

func assertConflictMarker(t *testing.T, w *httptest.ResponseRecorder) *http.Cookie {
	t.Helper()
	cookies := w.Result().Cookies()
	if len(cookies) != 1 || len(w.Header().Values("Set-Cookie")) != 1 {
		t.Fatal("expected only a conflict marker")
	}
	m := cookies[0]
	if m.Name != "__Host-gallerygo_session-conflict" || m.Value != "1" || m.MaxAge != 30*24*3600 || !m.Secure || !m.HttpOnly || m.SameSite != http.SameSiteLaxMode || m.Path != "/" || m.Domain != "" {
		t.Fatal("unsafe conflict marker")
	}
	return m
}

func TestSessionCookieConflictSurvivesCredentialLoss(t *testing.T) {
	_, h := authFixture(t)
	first, csrf, _ := loginHTTP(t, h)
	second, _, _ := loginHTTP(t, h)
	body, _ := json.Marshal(loginRequest{Username: "owner", Password: testPassword})
	request := func(method, path string, cookies ...*http.Cookie) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, "/api/v2/"+path, strings.NewReader(string(body)))
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Origin", testOrigin)
		r.Header.Set("X-CSRF-Token", csrf)
		for _, c := range cookies {
			r.Header.Add("Cookie", c.Name+"="+c.Value)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}
	w := request("GET", "albums", first, second)
	expectCode(t, w, 401, "UNAUTHENTICATED")
	marker := assertConflictMarker(t, w)
	for _, jar := range [][]*http.Cookie{{first, marker}, {marker, second}, {marker}, {first, marker, second}} {
		w := request("GET", "auth/me", jar...)
		expectCode(t, w, 401, "UNAUTHENTICATED")
		if w.Header().Get("X-GalleryGo-Session-Cookie") != "conflict" || len(w.Result().Cookies()) != 0 {
			t.Fatal("conflict forgotten or marker renewed")
		}
		expectCode(t, request("POST", "auth/logout", jar...), 401, "UNAUTHENTICATED")
		rejected := request("POST", "auth/login", jar...)
		expectCode(t, rejected, 409, "SESSION_COOKIE_CONFLICT")
		if len(rejected.Header().Values("Set-Cookie")) != 0 {
			t.Fatal("blocked login changed cookies")
		}
	}
	for _, c := range []*http.Cookie{first, second} {
		if request("GET", "auth/me", c).Code != 200 {
			t.Fatal("conflict revoked an independent session")
		}
	}
}

func TestSessionCookieHeaderBoundaries(t *testing.T) {
	token := strings.Repeat("x", 43)
	header := sessionCookieName(token) + "=" + token
	r := httptest.NewRequest("GET", "/", nil)
	r.Header.Add("Cookie", "locale=en; "+header)
	if got, ok := readSessionCookie(r); !ok || got.Value != token {
		t.Fatal("unrelated cookie prevented authentication")
	}
	r.Header.Add("Cookie", sessionCookie+"=legacy")
	if _, ok := readSessionCookie(r); ok {
		t.Fatal("credential on second header ignored")
	}
	r.Header.Set("Cookie", header+"; "+sessionCookie+"=bad\"value")
	if _, ok := readSessionCookie(r); ok {
		t.Fatal("malformed duplicate ignored")
	}
}
