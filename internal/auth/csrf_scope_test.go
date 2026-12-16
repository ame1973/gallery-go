package auth

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"testing"
)

func legacyCSRFVerifier(sessionToken string) (string, string) {
	mac := hmac.New(sha256.New, []byte(sessionToken))
	mac.Write([]byte("gallerygo:v2:csrf"))
	legacy := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	sum := sha256.Sum256([]byte(legacy))
	return legacy, hex.EncodeToString(sum[:])
}

func TestCSRFScopeRotationPreservesExistingSessionsAndVerifier(t *testing.T) {
	s, user := testService(t)
	first, second := login(t, s), login(t, s)
	firstOld, secondOld := first.CSRFToken(), second.CSRFToken()
	if firstOld == secondOld || !first.ValidCSRF(firstOld) || !second.ValidCSRF(secondOld) {
		t.Fatal("initial session CSRF tokens were not independently valid")
	}
	legacy, verifier := legacyCSRFVerifier(first.Token)
	var stored string
	if err := s.db.QueryRow(`SELECT csrf_hash FROM sessions WHERE id=?`, first.ID).Scan(&stored); err != nil || stored != verifier {
		t.Fatalf("existing session verifier is not migration-compatible: %v", err)
	}
	if first.ValidCSRF(legacy) {
		t.Fatal("unscoped legacy CSRF token was accepted")
	}
	if _, err := s.db.Exec(`UPDATE users SET scope_id=?,version=version+1 WHERE id=?`, "changed-scope", user.ID); err != nil {
		t.Fatal(err)
	}
	for _, original := range []struct {
		session Session
		old     string
	}{{first, firstOld}, {second, secondOld}} {
		current, err := s.Authenticate(t.Context(), original.session.Token)
		if err != nil || current.ID != original.session.ID || current.User.ScopeID != "changed-scope" {
			t.Fatalf("scope rotation invalidated the existing session: %+v %v", current.User, err)
		}
		fresh := current.CSRFToken()
		if !validToken(fresh) || fresh == original.old || current.ValidCSRF(original.old) || !current.ValidCSRF(fresh) {
			t.Fatal("scope change did not invalidate the old CSRF token and issue a valid new one")
		}
		if fresh != current.CSRFToken() {
			t.Fatal("unchanged session and scope did not retain a stable token")
		}
	}
	if err := s.db.QueryRow(`SELECT csrf_hash FROM sessions WHERE id=?`, first.ID).Scan(&stored); err != nil || stored != verifier {
		t.Fatalf("scope rotation changed the existing session verifier: %v", err)
	}
	current, err := s.Authenticate(t.Context(), first.Token)
	if err != nil {
		t.Fatal(err)
	}
	current.csrfHash = digest(token())
	if current.ValidCSRF(current.CSRFToken()) {
		t.Fatal("a mismatched stored CSRF verifier was accepted")
	}
}
