package httpapi

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"net/http"
	"testing"

	"gallerygo/internal/access"
	"gallerygo/internal/auth"
	"gallerygo/internal/store"
)

func TestCSRFScopeChangeRejectsPriorTokensWithoutRevokingSessions(t *testing.T) {
	f := protectedMedia(t)
	second := accountClient(t, f.http, f.user.Username, testPassword)
	firstOld, secondOld := csrfIdentity(t, f.http, f.reader.cookie), csrfIdentity(t, f.http, second.cookie)
	const path = "/api/v2/albums/media-album/rating"
	initial := f.reader.request(http.MethodGet, path, nil, "", "")
	decodeResponse[access.AlbumRating](t, initial, http.StatusOK)
	service, err := auth.New(f.db, auth.DefaultPolicy())
	if err != nil {
		t.Fatal(err)
	}
	actor, err := service.Authenticate(t.Context(), f.admin.cookie.Value)
	if err != nil {
		t.Fatal(err)
	}
	acl := access.New(f.db, service)
	membership, err := acl.UserGroups(t.Context(), actor, f.user.ID)
	if err != nil {
		t.Fatal(err)
	}
	unchanged, err := acl.SetUserGroups(t.Context(), actor, f.user.ID, membership.Version, membership.GroupIDs)
	if err != nil || unchanged.ScopeID != membership.ScopeID || csrfIdentity(t, f.http, f.reader.cookie)["token"] != firstOld["token"] {
		t.Fatalf("no-op membership changed the scope or token: %v", err)
	}
	group, err := acl.CreateGroup(t.Context(), actor, "additional scope group", store.NewID())
	if err != nil {
		t.Fatal(err)
	}
	updated, err := acl.SetUserGroups(t.Context(), actor, f.user.ID, membership.Version, []string{"media-group", group.ID})
	if err != nil || updated.ScopeID == membership.ScopeID {
		t.Fatalf("membership did not rotate scope: %v", err)
	}
	for _, pair := range []struct {
		client adminClient
		old    map[string]string
	}{{f.reader, firstOld}, {second, secondOld}} {
		fresh := csrfIdentity(t, f.http, pair.client.cookie)
		if fresh["scope_id"] != updated.ScopeID || fresh["token"] == pair.old["token"] || fresh["session_id"] != pair.old["session_id"] {
			t.Fatal("scope change did not rotate this session's CSRF token")
		}
		stale := pair.client.request(http.MethodPut, path, map[string]int{"rating": 5}, initial.Header().Get("ETag"), store.NewID())
		expectCode(t, stale, http.StatusForbidden, "CSRF_REJECTED")
		if len(stale.Result().Cookies()) != 0 {
			t.Fatal("stale CSRF changed the cookie")
		}
		if result := pair.client.request(http.MethodGet, "/api/v2/auth/me", nil, "", ""); result.Code != http.StatusOK {
			t.Fatalf("scope change revoked an existing session: %d", result.Code)
		}
	}
	var ratings, changes, audit int
	if err := f.db.QueryRow(`SELECT (SELECT COUNT(*) FROM ratings WHERE user_id=? AND album_id='media-album'),
		(SELECT COUNT(*) FROM change_log WHERE kind='album_rating' AND resource_id='media-album'),
		(SELECT COUNT(*) FROM audit_events WHERE event_type='album_rating_changed' AND actor_user_id=?)`, f.user.ID, f.user.ID).Scan(&ratings, &changes, &audit); err != nil || ratings != 0 || changes != 0 || audit != 0 {
		t.Fatalf("stale tokens changed rating state: ratings=%d changes=%d audit=%d err=%v", ratings, changes, audit, err)
	}
	fresh := f.reader
	fresh.csrf = csrfIdentity(t, f.http, fresh.cookie)["token"]
	result := fresh.request(http.MethodPut, path, map[string]int{"rating": 5}, initial.Header().Get("ETag"), store.NewID())
	if vote := decodeResponse[access.AlbumRating](t, result, http.StatusOK); vote.Rating == nil || *vote.Rating != 5 {
		t.Fatal("fresh scope-bound token could not write", vote)
	}
}

func TestCSRFLegacyTokenRejectedWithoutInvalidatingSession(t *testing.T) {
	_, handler := authFixture(t)
	cookie, fresh, _ := loginHTTP(t, handler)
	mac := hmac.New(sha256.New, []byte(cookie.Value))
	mac.Write([]byte("gallerygo:v2:csrf"))
	legacy := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	if legacy == fresh {
		t.Fatal("scoped token was identical to the previous unscoped format")
	}
	stale := requestAuth(handler, http.MethodPost, "/api/v2/auth/logout", "", testOrigin, legacy, cookie)
	expectCode(t, stale, http.StatusForbidden, "CSRF_REJECTED")
	if len(stale.Result().Cookies()) != 0 {
		t.Fatal("legacy token changed the session cookie")
	}
	if current := requestAuth(handler, http.MethodGet, "/api/v2/auth/me", "", "", "", cookie); current.Code != http.StatusOK {
		t.Fatalf("legacy token invalidated an existing session: %d", current.Code)
	}
	current := csrfIdentity(t, handler, cookie)
	if result := requestAuth(handler, http.MethodPost, "/api/v2/auth/logout", "", testOrigin, current["token"], cookie); result.Code != http.StatusNoContent {
		t.Fatalf("refreshed token could not log out: %d", result.Code)
	}
}
