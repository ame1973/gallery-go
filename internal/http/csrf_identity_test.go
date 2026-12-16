package httpapi

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"gallerygo/internal/access"
	"gallerygo/internal/auth"
)

type identityTestUser struct {
	auth.User
	SessionID string `json:"session_id"`
}

func assertAuthenticatedUserFields(t *testing.T, response *httptest.ResponseRecorder) {
	t.Helper()
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(response.Body.Bytes(), &fields); err != nil {
		t.Fatal(err)
	}
	expected := []string{"id", "username", "role", "active", "scope_id", "version", "download_original", "session_id"}
	if len(fields) != len(expected) {
		t.Fatalf("unexpected authenticated-user field count: %d", len(fields))
	}
	for _, name := range expected {
		if _, ok := fields[name]; !ok {
			t.Fatalf("missing authenticated-user field %q", name)
		}
	}
}

func csrfIdentity(t *testing.T, handler http.Handler, cookie *http.Cookie) map[string]string {
	t.Helper()
	w := requestAuth(handler, "GET", "/api/v2/auth/csrf", "", "", "", cookie)
	if w.Code != http.StatusOK || w.Header().Get("Cache-Control") != "private, no-store" {
		t.Fatalf("CSRF response status or privacy header: %d %v", w.Code, w.Header())
	}
	var result map[string]string
	if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	if len(result) != 4 || result["token"] == "" || result["user_id"] == "" || result["scope_id"] == "" || result["session_id"] == "" {
		t.Fatal("CSRF response lacks its token-bound account and session identity")
	}
	for _, secret := range []string{cookie.Value, testPassword, "password_hash", "csrf_hash", "id_hash"} {
		if strings.Contains(w.Body.String(), secret) {
			t.Fatal("CSRF response leaked another credential")
		}
	}
	return result
}

func TestCSRFResponseBindsIdentityAndSession(t *testing.T) {
	_, handler := authFixture(t)
	ownerClient, owner := ownerClient(t, handler)
	other := createHTTPUser(t, ownerClient, "csrf-other", "user")
	otherClient := accountClient(t, handler, "csrf-other", testPassword)
	first := csrfIdentity(t, handler, ownerClient.cookie)
	second := csrfIdentity(t, handler, otherClient.cookie)
	ownerResponse := ownerClient.request("GET", "/api/v2/auth/me", nil, "", "")
	otherResponse := otherClient.request("GET", "/api/v2/auth/me", nil, "", "")
	assertAuthenticatedUserFields(t, ownerResponse)
	assertAuthenticatedUserFields(t, otherResponse)
	ownerState := decodeResponse[identityTestUser](t, ownerResponse, 200)
	otherState := decodeResponse[identityTestUser](t, otherResponse, 200)
	if first["user_id"] != owner.ID || first["scope_id"] != owner.ScopeID || first["token"] != ownerClient.csrf || first["session_id"] != ownerState.SessionID {
		t.Fatal("owner token and identity do not come from the same authenticated session")
	}
	if second["user_id"] != other.ID || second["scope_id"] != other.ScopeID || second["token"] != otherClient.csrf || second["token"] == first["token"] || second["session_id"] != otherState.SessionID || second["session_id"] == first["session_id"] {
		t.Fatal("other token and identity do not come from the same authenticated session")
	}
	credentials, err := json.Marshal(loginRequest{Username: "owner", Password: testPassword})
	if err != nil {
		t.Fatal(err)
	}
	login := requestAuth(handler, "POST", "/api/v2/auth/login", string(credentials), testOrigin, "", nil)
	assertAuthenticatedUserFields(t, login)
	sameAccount := decodeResponse[identityTestUser](t, login, 200)
	if len(login.Result().Cookies()) != 1 {
		t.Fatal("same-account login did not set one session cookie")
	}
	sameCookie := login.Result().Cookies()[0]
	sameCSRF := csrfIdentity(t, handler, sameCookie)
	if sameAccount.ID != owner.ID || sameAccount.ScopeID != owner.ScopeID || sameAccount.SessionID == first["session_id"] || sameAccount.SessionID != sameCSRF["session_id"] || sameCSRF["token"] == first["token"] {
		t.Fatal("different sessions of one account did not retain distinct identities")
	}
	if strings.Contains(login.Body.String(), sameCookie.Value) || strings.Contains(login.Body.String(), sameCSRF["token"]) {
		t.Fatal("login response exposed a session credential")
	}
	adminRead := ownerClient.request("GET", "/api/v2/admin/users/"+owner.ID, nil, "", "")
	if adminRead.Code != 200 || strings.Contains(adminRead.Body.String(), `"session_id"`) {
		t.Fatal("general administrator User response exposed a session identity")
	}
	group := createHTTPGroup(t, ownerClient, "CSRF scope group")
	membership := decodeResponse[access.UserGroups](t, ownerClient.request(
		"PUT", "/api/v2/admin/users/"+other.ID+"/groups",
		map[string]any{"group_ids": []string{group.ID}}, userETag(other), "",
	), 200)
	changedScope := csrfIdentity(t, handler, otherClient.cookie)
	if membership.ScopeID == other.ScopeID || changedScope["user_id"] != other.ID ||
		changedScope["scope_id"] != membership.ScopeID || changedScope["token"] == second["token"] ||
		changedScope["session_id"] != second["session_id"] {
		t.Fatal("CSRF response did not reflect a live-session scope change")
	}
	for _, mismatch := range []struct {
		cookie *http.Cookie
		token  string
	}{
		{ownerClient.cookie, second["token"]},
		{otherClient.cookie, first["token"]},
		{ownerClient.cookie, sameCSRF["token"]},
		{sameCookie, first["token"]},
	} {
		w := requestAuth(handler, "POST", "/api/v2/auth/logout", "", testOrigin, mismatch.token, mismatch.cookie)
		if w.Code != http.StatusForbidden {
			t.Fatalf("cross-session CSRF accepted: %d", w.Code)
		}
		if w = requestAuth(handler, "GET", "/api/v2/auth/me", "", "", "", mismatch.cookie); w.Code != http.StatusOK {
			t.Fatalf("cross-session CSRF changed a session: %d", w.Code)
		}
	}
	input, err := json.Marshal(passwordRequest{OldPassword: testPassword, NewPassword: "a different safe gallery passphrase"})
	if err != nil {
		t.Fatal(err)
	}
	w := requestAuth(handler, "POST", "/api/v2/auth/password", string(input), testOrigin, first["token"], ownerClient.cookie)
	if w.Code != http.StatusOK || len(w.Result().Cookies()) != 1 {
		t.Fatalf("password rotation: %d %s", w.Code, w.Body.String())
	}
	assertAuthenticatedUserFields(t, w)
	var updated identityTestUser
	if err := json.Unmarshal(w.Body.Bytes(), &updated); err != nil {
		t.Fatal(err)
	}
	rotated := csrfIdentity(t, handler, w.Result().Cookies()[0])
	if updated.ID != owner.ID || updated.ScopeID == owner.ScopeID || updated.SessionID != first["session_id"] || rotated["session_id"] != updated.SessionID || rotated["user_id"] != updated.ID || rotated["scope_id"] != updated.ScopeID || rotated["token"] == first["token"] {
		t.Fatal("password rotation did not update token-bound account and session identity")
	}
	if strings.Contains(w.Body.String(), w.Result().Cookies()[0].Value) || strings.Contains(w.Body.String(), rotated["token"]) {
		t.Fatal("password response exposed a session credential")
	}
	for _, oldCookie := range []*http.Cookie{ownerClient.cookie, sameCookie} {
		if old := requestAuth(handler, "GET", "/api/v2/auth/me", "", "", "", oldCookie); old.Code != http.StatusUnauthorized {
			t.Fatalf("password rotation retained an old session: %d", old.Code)
		}
	}
	current := decodeResponse[identityTestUser](t, requestAuth(handler, "GET", "/api/v2/auth/me", "", "", "", w.Result().Cookies()[0]), 200)
	if current.SessionID != updated.SessionID || current.ScopeID != updated.ScopeID {
		t.Fatal("rotated cookie did not authenticate the expected current session")
	}
}
