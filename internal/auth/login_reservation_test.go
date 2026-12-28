package auth

import (
	"io/fs"
	"path/filepath"
	"testing"
	"testing/fstest"
	"time"

	"gallerygo/internal/store"
	"gallerygo/migrations"
)

func TestLoginReservationUpgradePreservesUnmarkedSessions(t *testing.T) {
	ctx := t.Context()
	previous := fstest.MapFS{}
	names, err := fs.Glob(migrations.Files, "*.sql")
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range names {
		if name >= "0040_" {
			continue
		}
		data, err := migrations.Files.ReadFile(name)
		if err != nil {
			t.Fatal(err)
		}
		previous[name] = &fstest.MapFile{Data: data}
	}
	db, err := store.Open(ctx, filepath.Join(t.TempDir(), "legacy.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	if err := store.Migrate(ctx, db, previous); err != nil {
		t.Fatal(err)
	}
	s, err := New(db, DefaultPolicy())
	if err != nil {
		t.Fatal(err)
	}
	owner, err := s.Bootstrap(ctx, "owner", strongPassword)
	if err != nil {
		t.Fatal(err)
	}
	// A 0039 login committed after logout, but its reservation order is unknown.
	now := time.Now().UTC()
	id, secret, marker := store.NewID(), token(), token()
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	if err := store.Change(ctx, tx, owner.ScopeID, "session", store.NewID(), "delete", 1, nil, now); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(`INSERT INTO logout_markers(marker_hash,logout_seq,created_at) VALUES(?,(SELECT MAX(seq) FROM change_log),?)`, digest(marker), now.UnixMilli()); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(`INSERT INTO sessions(id,id_hash,user_id,csrf_hash,created_at,last_seen_at,expires_at) VALUES(?,?,?,?,?,?,?)`, id, digest(secret), owner.ID, digest(csrfRootToken(secret)), now.UnixMilli(), now.UnixMilli(), now.Add(time.Hour).UnixMilli()); err != nil {
		t.Fatal(err)
	}
	if err := store.Change(ctx, tx, owner.ScopeID, "session", id, "upsert", 1, nil, now); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := store.Migrate(ctx, db, migrations.Files); err != nil {
			t.Fatal(err)
		}
	}
	markers := []string{marker}
	_, err = s.AuthenticateAfterLogout(ctx, secret, markers)
	assertError(t, err, ErrUnauthenticated)
	if old, err := s.Authenticate(ctx, secret); err != nil || old.ID != id || !old.ValidCSRF(old.CSRFToken()) {
		t.Fatal("migration lost the unmarked session", err)
	}
	fresh, err := s.Login(ctx, owner.Username, strongPassword, "192.0.2.1", "upgrade", secret)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.AuthenticateAfterLogout(ctx, fresh.Token, markers); err != nil {
		t.Fatal("fresh login failed after upgrade", err)
	}
	_, err = s.Authenticate(ctx, secret)
	assertError(t, err, ErrUnauthenticated)
}
