package httpapi

import (
	"database/sql"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"gallerygo/internal/access"
	"gallerygo/internal/auth"
	"gallerygo/internal/store"
)

// Rotate after middleware authentication and before the real handler's transaction.
func afterAuthenticationScopeChange(t *testing.T, db *sql.DB, service *auth.Service, handler http.HandlerFunc) http.HandlerFunc {
	t.Helper()
	return (authentication{service: service, origin: testOrigin}).protect(func(w http.ResponseWriter, r *http.Request) {
		session := currentSession(r)
		if _, err := db.ExecContext(r.Context(), `UPDATE users SET scope_id=?,version=version+1 WHERE id=?`, store.NewID(), session.User.ID); err != nil {
			t.Fatal(err)
		}
		handler(w, r)
	})
}

func TestWriteScopeChangeRejectsRatingBeforeAnyMutation(t *testing.T) {
	f := protectedMedia(t)
	const path = "/api/v2/albums/media-album/rating"
	initial := f.reader.request(http.MethodGet, path, nil, "", "")
	decodeResponse[access.AlbumRating](t, initial, http.StatusOK)
	key := store.NewID()
	service, err := auth.New(f.db, auth.DefaultPolicy())
	if err != nil {
		t.Fatal(err)
	}
	protected := afterAuthenticationScopeChange(t, f.db, service, (authorization{service: access.New(f.db, service)}).setAlbumRating)
	request := httptest.NewRequest(http.MethodPut, path, strings.NewReader(`{"rating":5}`))
	request.SetPathValue("album_id", "media-album")
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Origin", testOrigin)
	request.Header.Set("X-CSRF-Token", f.reader.csrf)
	request.Header.Set("If-Match", initial.Header().Get("ETag"))
	request.Header.Set("Idempotency-Key", key)
	request.AddCookie(f.reader.cookie)
	response := httptest.NewRecorder()
	response.Header().Set("X-Request-ID", "rating-scope-interleave")
	protected(response, request)
	expectCode(t, response, http.StatusConflict, "VERSION_CONFLICT")
	if response.Header().Get("ETag") != "" {
		t.Fatal("rejected rating returned a success validator")
	}
	var ratings, changes, audit, receipts int
	err = f.db.QueryRow(`SELECT
		(SELECT COUNT(*) FROM ratings WHERE user_id=? AND album_id='media-album'),
		(SELECT COUNT(*) FROM change_log WHERE kind='album_rating' AND resource_id='media-album'),
		(SELECT COUNT(*) FROM audit_events WHERE event_type='album_rating_changed' AND actor_user_id=?),
		(SELECT COUNT(*) FROM mutation_receipts WHERE actor_user_id=? AND request_key=?)`, f.user.ID, f.user.ID, f.user.ID, key).Scan(&ratings, &changes, &audit, &receipts)
	if err != nil || ratings != 0 || changes != 0 || audit != 0 || receipts != 0 {
		t.Fatalf("rejected rating had effects: ratings=%d changes=%d audit=%d receipts=%d err=%v", ratings, changes, audit, receipts, err)
	}
	// Refresh the scope-bound CSRF token; the same login session remains valid.
	freshClient := f.reader
	freshClient.csrf = csrfIdentity(t, f.http, freshClient.cookie)["token"]
	fresh := freshClient.request(http.MethodPut, path, map[string]int{"rating": 5}, initial.Header().Get("ETag"), key)
	if value := decodeResponse[access.AlbumRating](t, fresh, http.StatusOK); value.Rating == nil || *value.Rating != 5 {
		t.Fatal("fresh rating did not succeed", value)
	}
}

func TestWriteScopeChangeRejectsAdminCreateBeforeJournalOrReceipt(t *testing.T) {
	db, router := authFixture(t)
	admin, user := ownerClient(t, router)
	service, err := auth.New(db, auth.DefaultPolicy())
	if err != nil {
		t.Fatal(err)
	}
	key := store.NewID()
	path := "/api/v2/admin/groups"
	protected := afterAuthenticationScopeChange(t, db, service, (authorization{service: access.New(db, service)}).createGroup)
	request := httptest.NewRequest(http.MethodPost, path, strings.NewReader(`{"name":"Stale administrator group"}`))
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Origin", testOrigin)
	request.Header.Set("X-CSRF-Token", admin.csrf)
	request.Header.Set("Idempotency-Key", key)
	request.AddCookie(admin.cookie)
	response := httptest.NewRecorder()
	response.Header().Set("X-Request-ID", "admin-scope-interleave")
	protected(response, request)
	expectCode(t, response, http.StatusConflict, "VERSION_CONFLICT")
	var groups, changes, audit, receipts int
	err = db.QueryRow(`SELECT
		(SELECT COUNT(*) FROM permission_groups WHERE name='Stale administrator group'),
		(SELECT COUNT(*) FROM change_log WHERE kind='group'),
		(SELECT COUNT(*) FROM audit_events WHERE event_type='group_created'),
		(SELECT COUNT(*) FROM mutation_receipts WHERE actor_user_id=? AND request_key=?)`, user.ID, key).Scan(&groups, &changes, &audit, &receipts)
	if err != nil || groups != 0 || changes != 0 || audit != 0 || receipts != 0 {
		t.Fatalf("rejected group had effects: groups=%d changes=%d audit=%d receipts=%d err=%v", groups, changes, audit, receipts, err)
	}
	admin.csrf = csrfIdentity(t, router, admin.cookie)["token"]
	decodeResponse[access.Group](t, admin.request(http.MethodPost, path, map[string]string{"name": "Stale administrator group"}, "", key), http.StatusCreated)
}

func TestWriteScopeChangeRejectsLogoutWithoutClearingCookie(t *testing.T) {
	db, router := authFixture(t)
	admin, _ := ownerClient(t, router)
	service, err := auth.New(db, auth.DefaultPolicy())
	if err != nil {
		t.Fatal(err)
	}
	protected := afterAuthenticationScopeChange(t, db, service, (authentication{service: service}).logout)
	request := httptest.NewRequest(http.MethodPost, "/api/v2/auth/logout", nil)
	request.Header.Set("Origin", testOrigin)
	request.Header.Set("X-CSRF-Token", admin.csrf)
	request.AddCookie(admin.cookie)
	response := httptest.NewRecorder()
	response.Header().Set("X-Request-ID", "logout-scope-interleave")
	protected(response, request)
	expectCode(t, response, http.StatusConflict, "VERSION_CONFLICT")
	if len(response.Result().Cookies()) != 0 {
		t.Fatal("rejected logout cleared the session cookie")
	}
	if result := admin.request(http.MethodGet, "/api/v2/auth/me", nil, "", ""); result.Code != http.StatusOK {
		t.Fatalf("rejected logout revoked the session: %d", result.Code)
	}
	admin.csrf = csrfIdentity(t, router, admin.cookie)["token"]
	if result := admin.request(http.MethodPost, "/api/v2/auth/logout", nil, "", ""); result.Code != http.StatusNoContent {
		t.Fatalf("fresh logout returned %d", result.Code)
	}
}

func TestWriteScopeChangeRejectsRatingAfterRealMembershipRevocation(t *testing.T) {
	f := protectedMedia(t)
	const path = "/api/v2/albums/media-album/rating"
	initial := f.reader.request(http.MethodGet, path, nil, "", "")
	decodeResponse[access.AlbumRating](t, initial, http.StatusOK)
	service, err := auth.New(f.db, auth.DefaultPolicy())
	if err != nil {
		t.Fatal(err)
	}
	accessService := access.New(f.db, service)
	admin, err := service.Authenticate(t.Context(), f.admin.cookie.Value)
	if err != nil {
		t.Fatal(err)
	}
	membership, err := accessService.UserGroups(t.Context(), admin, f.user.ID)
	if err != nil {
		t.Fatal(err)
	}
	protected := (authentication{service: service, origin: testOrigin}).protect(func(w http.ResponseWriter, r *http.Request) {
		updated, err := accessService.SetUserGroups(t.Context(), admin, f.user.ID, membership.Version, []string{})
		if err != nil || updated.ScopeID == membership.ScopeID {
			t.Fatalf("membership revocation: scope changed=%v err=%v", updated.ScopeID != membership.ScopeID, err)
		}
		(authorization{service: accessService}).setAlbumRating(w, r)
	})
	key := store.NewID()
	request := httptest.NewRequest(http.MethodPut, path, strings.NewReader(`{"rating":5}`))
	request.SetPathValue("album_id", "media-album")
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Origin", testOrigin)
	request.Header.Set("X-CSRF-Token", f.reader.csrf)
	request.Header.Set("If-Match", initial.Header().Get("ETag"))
	request.Header.Set("Idempotency-Key", key)
	request.AddCookie(f.reader.cookie)
	response := httptest.NewRecorder()
	response.Header().Set("X-Request-ID", "rating-membership-interleave")
	protected(response, request)
	expectCode(t, response, http.StatusConflict, "VERSION_CONFLICT")
	var ratings, receipts int
	if err := f.db.QueryRow(`SELECT (SELECT COUNT(*) FROM ratings WHERE user_id=? AND album_id='media-album'),
		(SELECT COUNT(*) FROM mutation_receipts WHERE actor_user_id=? AND request_key=?)`, f.user.ID, f.user.ID, key).Scan(&ratings, &receipts); err != nil || ratings != 0 || receipts != 0 {
		t.Fatalf("revoked rating had effects: ratings=%d receipts=%d err=%v", ratings, receipts, err)
	}
	expectCode(t, f.reader.request(http.MethodGet, path, nil, "", ""), http.StatusNotFound, "NOT_FOUND")
}

func TestWriteScopeChangeRejectsHistoricalRatingReceiptReplay(t *testing.T) {
	f := protectedMedia(t)
	const path = "/api/v2/albums/media-album/rating"
	initial := f.reader.request(http.MethodGet, path, nil, "", "")
	decodeResponse[access.AlbumRating](t, initial, http.StatusOK)
	key := store.NewID()
	first := f.reader.request(http.MethodPut, path, map[string]int{"rating": 4}, initial.Header().Get("ETag"), key)
	decodeResponse[access.AlbumRating](t, first, http.StatusOK)
	service, err := auth.New(f.db, auth.DefaultPolicy())
	if err != nil {
		t.Fatal(err)
	}
	protected := afterAuthenticationScopeChange(t, f.db, service, (authorization{service: access.New(f.db, service)}).setAlbumRating)
	request := httptest.NewRequest(http.MethodPut, path, strings.NewReader(`{"rating":4}`))
	request.SetPathValue("album_id", "media-album")
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Origin", testOrigin)
	request.Header.Set("X-CSRF-Token", f.reader.csrf)
	request.Header.Set("If-Match", initial.Header().Get("ETag"))
	request.Header.Set("Idempotency-Key", key)
	request.AddCookie(f.reader.cookie)
	response := httptest.NewRecorder()
	response.Header().Set("X-Request-ID", "rating-replay-scope-interleave")
	protected(response, request)
	expectCode(t, response, http.StatusConflict, "VERSION_CONFLICT")
	if strings.Contains(response.Body.String(), `"rating":4`) || response.Header().Get("ETag") != "" {
		t.Fatal("scope mismatch returned the historical receipt")
	}
	// A refreshed scope-bound token can replay the same receipt.
	freshClient := f.reader
	freshClient.csrf = csrfIdentity(t, f.http, freshClient.cookie)["token"]
	replay := freshClient.request(http.MethodPut, path, map[string]int{"rating": 4}, initial.Header().Get("ETag"), key)
	value := decodeResponse[access.AlbumRating](t, replay, http.StatusOK)
	if value.Rating == nil || *value.Rating != 4 || value.Version != 2 || replay.Header().Get("ETag") != first.Header().Get("ETag") {
		t.Fatalf("fresh receipt replay returned unexpected state: %+v", value)
	}
}
