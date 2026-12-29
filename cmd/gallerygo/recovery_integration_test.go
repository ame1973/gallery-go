package main

import (
	"bytes"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"gallerygo/internal/access"
	"gallerygo/internal/auth"
	"gallerygo/internal/store"
)

func TestSecureRestoredDBRequiresConfirmationAndExistingDatabase(t *testing.T) {
	base := t.TempDir()
	config := filepath.Join(base, "config.yaml")
	if err := os.WriteFile(config, []byte("sources: []\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	for _, args := range [][]string{
		{"secure-restored-db", "--config", config},
		{"secure-restored-db", "--config", config, "--confirm-offline"},
		{"secure-restored-db", "--config", config, "--confirm-offline=false"},
	} {
		if err := run(t.Context(), args, &out); err == nil {
			t.Fatal("unsafe or missing database was accepted", args)
		}
		if _, err := os.Stat(filepath.Join(base, "data", "gallerygo.db")); !os.IsNotExist(err) {
			t.Fatal("failed restore command created a database", err)
		}
	}
}

func TestSecureRestoredDBRejectsMismatchedSchema(t *testing.T) {
	base := t.TempDir()
	config := filepath.Join(base, "config.yaml")
	if err := os.WriteFile(config, []byte("sources: []\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	if err := run(t.Context(), []string{"migrate", "--config", config}, &out); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(base, "data", "gallerygo.db")
	db, err := store.Open(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO users(id,username,password_hash,role,active,created_at,updated_at,scope_id,version,download_original)
		VALUES('test','test','unused','user',1,1,1,'before',1,0);
		UPDATE schema_migrations SET checksum='invalid' WHERE version=(SELECT MIN(version) FROM schema_migrations)`); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	if err := run(t.Context(), []string{"secure-restored-db", "--config", config, "--confirm-offline"}, &out); err == nil {
		t.Fatal("mismatched migration history was accepted")
	}
	db, err = store.Open(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var scope string
	var version, audits int
	if err := db.QueryRow(`SELECT scope_id,version,(SELECT COUNT(*) FROM audit_events WHERE event_type='restored_database_secured') FROM users WHERE id='test'`).Scan(&scope, &version, &audits); err != nil || scope != "before" || version != 1 || audits != 0 {
		t.Fatal("schema refusal changed restored accounts", scope, version, audits, err)
	}
}

func TestRecoveryWALWriterChild(t *testing.T) {
	path := os.Getenv("GALLERYGO_TEST_WAL_DB")
	id := os.Getenv("GALLERYGO_TEST_WAL_LIBRARY")
	if path == "" || id == "" {
		return
	}
	db, err := store.Open(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	result, err := db.ExecContext(t.Context(), `UPDATE libraries SET name='Holiday WAL' WHERE id=?`, id)
	if err != nil {
		t.Fatal(err)
	}
	if n, err := result.RowsAffected(); err != nil || n != 1 {
		t.Fatal("WAL fixture did not update the expected library", n, err)
	}
	// Model a stopped/crashed writer without a last-connection SQLite checkpoint.
	// This child is used only with its parent's disposable test database.
	os.Exit(0)
}

// Exercise the documented stopped-process copies with a real compiled CLI and
// a private disposable metadata directory. No live application or production storage is touched.
func TestCompiledOfflineBackupRestore(t *testing.T) {
	base := t.TempDir()
	live := filepath.Join(base, "live")
	backup := filepath.Join(base, "backup")
	restore := filepath.Join(base, "restore")
	source := filepath.Join(base, "source")
	for _, dir := range []string{live, backup, restore, source} {
		if err := os.Mkdir(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	original := filepath.Join(source, "original.png")
	if err := os.WriteFile(original, []byte("disposable original bytes"), 0o400); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(source, ".marker"), []byte("source marker"), 0o400); err != nil {
		t.Fatal(err)
	}
	before, err := os.Stat(original)
	if err != nil {
		t.Fatal(err)
	}
	writeConfig := func(dir string) string {
		t.Helper()
		config := filepath.Join(dir, "config.yaml")
		data, err := json.Marshal(map[string]any{
			"database":   filepath.Join(dir, "metadata", "gallerygo.db"),
			"cache_root": filepath.Join(dir, "cache"), "web_root": filepath.Join(dir, "web"),
			"sources": []map[string]string{{"name": "demo", "root": source, "marker": ".marker"}},
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(config, data, 0o600); err != nil {
			t.Fatal(err)
		}
		return config
	}
	liveConfig := writeConfig(live)
	binary := filepath.Join(base, "gallerygo")
	command := func(name string, args ...string) []byte {
		t.Helper()
		output, err := exec.CommandContext(t.Context(), name, args...).CombinedOutput()
		if err != nil {
			t.Fatalf("command %s failed: %v\n%s", filepath.Base(name), err, output)
		}
		return output
	}
	command("go", "build", "-o", binary, ".")
	command(binary, "migrate", "--config", liveConfig)
	ctx := t.Context()
	database := filepath.Join(live, "metadata", "gallerygo.db")
	db, err := store.Open(ctx, database)
	if err != nil {
		t.Fatal(err)
	}
	s, err := auth.New(db, auth.DefaultPolicy())
	if err != nil {
		t.Fatal(err)
	}
	const password = "test-only recovery password"
	if _, err := s.Bootstrap(ctx, "owner", password); err != nil {
		t.Fatal(err)
	}
	admin, err := s.Login(ctx, "owner", password, "127.0.0.1", "fixture", "")
	if err != nil {
		t.Fatal(err)
	}
	adminContext := auth.WithRequestSnapshot(ctx, admin)
	reader, err := s.CreateUser(adminContext, admin, auth.NewUser{Username: "reader", Password: password, Role: "user", Active: true}, store.NewID())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.CreateUser(adminContext, admin, auth.NewUser{Username: "outsider", Password: password, Role: "user", Active: true}, store.NewID()); err != nil {
		t.Fatal(err)
	}
	a := access.New(db, s)
	group, err := a.CreateGroup(adminContext, admin, "Readers", store.NewID())
	if err != nil {
		t.Fatal(err)
	}
	library, err := a.CreateLibrary(adminContext, admin, "Holiday", true, store.NewID())
	if err != nil {
		t.Fatal(err)
	}
	membership, err := a.SetUserGroups(adminContext, admin, reader.ID, reader.Version, []string{group.ID})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := a.SetLibraryPolicy(adminContext, admin, library.ID, library.Version, []string{group.ID}); err != nil {
		t.Fatal(err)
	}
	readerSession, err := s.Login(ctx, "reader", password, "127.0.0.1", "fixture", "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := a.Library(auth.WithRequestSnapshot(ctx, readerSession), readerSession, library.ID); err != nil {
		t.Fatal("fixture grant was not applied", err)
	}
	if _, err := db.Exec(`INSERT INTO albums(id,library_id,source_name,relative_path,created_at,updated_at) VALUES('album',?,'Holiday','holiday',1,1)`, library.ID); err != nil {
		t.Fatal(err)
	}
	rating := 4
	if _, err := a.SetAlbumRating(auth.WithRequestSnapshot(ctx, readerSession), readerSession, "album", 1, &rating, store.NewID()); err != nil {
		t.Fatal("fixture rating failed", err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	writer := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestRecoveryWALWriterChild$")
	writer.Env = append(os.Environ(), "GALLERYGO_TEST_WAL_DB="+database, "GALLERYGO_TEST_WAL_LIBRARY="+library.ID)
	if output, err := writer.CombinedOutput(); err != nil {
		t.Fatalf("disposable WAL writer failed: %v\n%s", err, output)
	}
	if info, err := os.Stat(database + "-wal"); err != nil || info.Size() <= 32 {
		t.Fatal("fixture did not retain committed WAL frames", err)
	}

	// As documented: copy the entire stopped metadata directory and config.
	for _, dir := range []string{filepath.Join(backup, "metadata"), filepath.Join(restore, "metadata")} {
		if err := os.Mkdir(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	command("cp", "-a", "--", filepath.Join(live, "metadata")+string(os.PathSeparator)+".", filepath.Join(backup, "metadata"))
	command("cp", "-p", "--", liveConfig, filepath.Join(backup, "config.yaml"))
	backupDB := filepath.Join(backup, "metadata", "gallerygo.db")
	backupBytes, err := os.ReadFile(backupDB)
	if err != nil {
		t.Fatal(err)
	}
	backupSum := sha256.Sum256(backupBytes)
	backupWAL, err := os.ReadFile(backupDB + "-wal")
	if err != nil || len(backupWAL) <= 32 {
		t.Fatal("backup omitted committed WAL frames", err)
	}
	walSum := sha256.Sum256(backupWAL)
	mainOnly := filepath.Join(base, "main-only")
	if err := os.Mkdir(mainOnly, 0o700); err != nil {
		t.Fatal(err)
	}
	command("cp", "-p", "--", backupDB, filepath.Join(mainOnly, "gallerygo.db"))
	mainDB, err := store.Open(ctx, filepath.Join(mainOnly, "gallerygo.db"))
	if err != nil {
		t.Fatal(err)
	}
	var mainOnlyName string
	if err := mainDB.QueryRow(`SELECT name FROM libraries WHERE id=?`, library.ID).Scan(&mainOnlyName); err != nil || mainOnlyName != "Holiday" {
		t.Fatal("main-only fixture unexpectedly contains WAL state", mainOnlyName, err)
	}
	if err := mainDB.Close(); err != nil {
		t.Fatal(err)
	}

	// A revocation after the backup is deliberately absent from a historical copy.
	db, err = store.Open(ctx, database)
	if err != nil {
		t.Fatal(err)
	}
	s, err = auth.New(db, auth.DefaultPolicy())
	if err != nil {
		t.Fatal(err)
	}
	inactive := false
	if _, err := s.UpdateUser(adminContext, admin, reader.ID, membership.Version+1, auth.UserPatch{Active: &inactive}); err != nil {
		t.Fatal("post-backup account disable failed", err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	command("cp", "-a", "--", filepath.Join(backup, "metadata")+string(os.PathSeparator)+".", filepath.Join(restore, "metadata"))
	command("cp", "-p", "--", filepath.Join(backup, "config.yaml"), filepath.Join(restore, "config.yaml"))
	restoreConfig := writeConfig(restore)
	command(binary, "doctor", "--config", restoreConfig)

	// Prove that the old token would otherwise be reactivated by the snapshot.
	restoredPath := filepath.Join(restore, "metadata", "gallerygo.db")
	db, err = store.Open(ctx, restoredPath)
	if err != nil {
		t.Fatal(err)
	}
	s, err = auth.New(db, auth.DefaultPolicy())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Authenticate(ctx, readerSession.Token); err != nil {
		t.Fatal("fixture did not demonstrate restored old token", err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	output, err := exec.CommandContext(ctx, binary, "secure-restored-db", "--config", restoreConfig).CombinedOutput()
	if err == nil || !strings.Contains(string(output), "requires --confirm-offline") {
		t.Fatalf("missing confirmation was accepted: %s %v", output, err)
	}
	db, err = store.Open(ctx, restoredPath)
	if err != nil {
		t.Fatal(err)
	}
	s, err = auth.New(db, auth.DefaultPolicy())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Authenticate(ctx, readerSession.Token); err != nil {
		t.Fatal("command without confirmation changed the database", err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	output = command(binary, "secure-restored-db", "--config", restoreConfig, "--confirm-offline")
	var result auth.RestoreSecurityResult
	if err := json.Unmarshal(output, &result); err != nil || result.Accounts != 3 || result.UnrevokedSessions != 2 {
		t.Fatalf("invalid security report: %s %v", output, err)
	}
	command(binary, "doctor", "--config", restoreConfig)
	db, err = store.Open(ctx, restoredPath)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	s, err = auth.New(db, auth.DefaultPolicy())
	if err != nil {
		t.Fatal(err)
	}
	for _, old := range []auth.Session{admin, readerSession} {
		if _, err := s.Authenticate(ctx, old.Token); !errors.Is(err, auth.ErrUnauthenticated) {
			t.Fatal("a restored session remained usable", err)
		}
	}
	fresh, err := s.Login(ctx, "reader", password, "127.0.0.1", "fixture", "")
	if err != nil {
		t.Fatal("historical account could not sign in for isolated reconciliation", err)
	}
	if fresh.User.ScopeID == readerSession.User.ScopeID || fresh.User.Version != readerSession.User.Version+1 {
		t.Fatal("restored account scope or version did not rotate", fresh.User)
	}
	restoredAccess := access.New(db, s)
	restoredLibrary, err := restoredAccess.Library(auth.WithRequestSnapshot(ctx, fresh), fresh, library.ID)
	if err != nil || restoredLibrary.Name != "Holiday WAL" {
		t.Fatal("backup lost its historical grant or committed WAL state", restoredLibrary, err)
	}
	vote, err := restoredAccess.AlbumRating(auth.WithRequestSnapshot(ctx, fresh), fresh, "album")
	if err != nil || vote.Rating == nil || *vote.Rating != rating {
		t.Fatal("backup lost its personal rating", vote, err)
	}
	outsider, err := s.Login(ctx, "outsider", password, "127.0.0.1", "fixture", "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := restoredAccess.Library(auth.WithRequestSnapshot(ctx, outsider), outsider, library.ID); !errors.Is(err, sql.ErrNoRows) {
		t.Fatal("restored ungranted account could read the library", err)
	}
	// Authentication is invalidated, but the post-backup disabled state is lost.
	if !fresh.User.Active {
		t.Fatal("test did not expose the historical account-state limitation")
	}
	afterBackup, err := os.ReadFile(backupDB)
	if err != nil || sha256.Sum256(afterBackup) != backupSum {
		t.Fatal("working restore modified the retained backup", err)
	}
	afterWAL, err := os.ReadFile(backupDB + "-wal")
	if err != nil || sha256.Sum256(afterWAL) != walSum {
		t.Fatal("working restore modified the retained backup WAL", err)
	}
	after, err := os.Stat(original)
	data, readErr := os.ReadFile(original)
	if err != nil || readErr != nil || !os.SameFile(before, after) || before.Mode() != after.Mode() || !before.ModTime().Equal(after.ModTime()) || string(data) != "disposable original bytes" {
		t.Fatal("backup or restore changed the original fixture", err, readErr)
	}
}
