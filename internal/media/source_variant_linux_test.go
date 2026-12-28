//go:build linux && (amd64 || arm64)

package media

import (
	"bytes"
	"database/sql"
	"errors"
	"io"
	"os"
	"path/filepath"
	"testing"

	"gallerygo/internal/auth"
	"gallerygo/internal/jobs"
	"gallerygo/internal/store"

	"golang.org/x/image/webp"
)

// Exercise publication with the real nested bind and fixed renderer. The queue,
// users and source are disposable; no application consumer is enabled by this test.
func TestSourcePublicationContainer(t *testing.T) {
	if os.Getenv("GALLERYGO_STAGE_FIXTURE") != "install" {
		t.Skip("requires a disposable source with an isolated renderer")
	}
	const root = "/fixture/source"
	if b, err := os.ReadFile(root + "/.marker"); err != nil || string(b) != "disposable stage fixture" {
		t.Fatal("wrong fixture", err)
	}
	ctx := t.Context()
	f := indexedStillFixture(t, t.TempDir(), root, "thumb_320")
	f.svc.cacheRoot = t.TempDir()
	a, err := auth.New(f.db, auth.DefaultPolicy())
	if err != nil {
		t.Fatal(err)
	}
	f.svc.auth = a
	if _, err := a.Bootstrap(ctx, "owner", fixturePassword); err != nil {
		t.Fatal(err)
	}
	owner, err := a.Login(ctx, "owner", fixturePassword, "192.0.2.1", "fixture", "")
	if err != nil {
		t.Fatal(err)
	}
	user, err := a.CreateUser(ctx, owner, auth.NewUser{Username: "reader", Password: fixturePassword, Role: "user", Active: true}, store.NewID())
	if err != nil {
		t.Fatal(err)
	}
	reader, err := a.Login(ctx, "reader", fixturePassword, "192.0.2.2", "fixture", "")
	if err != nil {
		t.Fatal(err)
	}
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := f.db.ExecContext(ctx, query, args...); err != nil {
			t.Fatal(err)
		}
	}
	input, err := f.prepare(t)
	if err != nil {
		t.Fatal(err)
	}
	defer input.Close()
	before := inputMutationCounts(t, f.db)
	// Lose ownership inside the transaction, after installing the private file.
	exec(`CREATE TRIGGER expire_publish AFTER INSERT ON media_variants BEGIN
 UPDATE jobs SET lease_expires_at=0 WHERE kind='variant_still'; END`)
	if err := f.svc.publishPreparedStill(ctx, f.queue, f.lease, input); !errors.Is(err, jobs.ErrLeaseLost) {
		t.Fatal("late lease loss did not abort publication", err)
	}
	if inputMutationCounts(t, f.db) != before {
		t.Fatal("failed publication left business rows or job progress")
	}
	exec(`DROP TRIGGER expire_publish`)
	if items, err := f.svc.Variants(ctx, owner, "input-media", "", 10); err != nil || len(items) != 0 {
		t.Fatal("unreferenced file became visible", err)
	}
	if err := f.svc.publishPreparedStill(ctx, f.queue, f.lease, input); err != nil {
		t.Fatal(err)
	}
	items, err := f.svc.Variants(ctx, owner, "input-media", "", 10)
	if err != nil || len(items) != 1 || items[0].PresetKey != "thumb_320" {
		t.Fatal("missing ready variant", err)
	}
	id := items[0].ID
	var ok bool
	err = f.db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM jobs WHERE id=? AND status='succeeded' AND total=1 AND done=1 AND succeeded=1)
 AND EXISTS(SELECT 1 FROM change_log c JOIN outbox_events o ON o.change_seq=c.seq WHERE c.kind='media_variant' AND c.resource_id=?)
 AND EXISTS(SELECT 1 FROM audit_events WHERE event_type='still_variant_ready' AND resource_id=?)`, f.lease.Job.ID, id, id).Scan(&ok)
	if err != nil || !ok {
		t.Fatal("incomplete publication transaction", err)
	}
	deny := func(want error) {
		t.Helper()
		content, err := f.svc.OpenVariant(ctx, reader, "input-media", id)
		if content != nil {
			content.Close()
			t.Fatal("unexpected preview bytes")
		}
		requireError(t, err, want)
	}
	deny(sql.ErrNoRows)
	exec(`INSERT INTO permission_groups(id,name,created_at) VALUES('group','Fixture',0)`)
	exec(`INSERT INTO user_groups(user_id,group_id) VALUES(?,'group')`, user.ID)
	exec(`INSERT INTO library_access(library_id,group_id) VALUES('input-library','group')`)
	if original, err := f.svc.OpenOriginal(ctx, reader, "input-media"); original != nil || !errors.Is(err, sql.ErrNoRows) {
		t.Fatal("preview grant exposed original", err)
	}
	expected := VariantReadExpectation{UserID: reader.User.ID, ScopeID: reader.User.ScopeID, RevisionID: "input-revision"}
	content, err := f.svc.OpenVariantForContext(ctx, reader, "input-media", id, expected)
	if err != nil {
		t.Fatal(err)
	}
	data, err := io.ReadAll(content)
	content.Close()
	if err != nil || content.MIME != "image/webp" || int64(len(data)) != items[0].SizeBytes {
		t.Fatal("incorrect preview representation", err)
	}
	if _, err := webp.Decode(bytes.NewReader(data)); err != nil {
		t.Fatal(err)
	}
	expected.RevisionID = "unrelated"
	if stale, err := f.svc.OpenVariantForContext(ctx, reader, "input-media", id, expected); stale != nil || !errors.Is(err, sql.ErrNoRows) {
		t.Fatal("stale page accepted", err)
	}
	key, err := VariantPath("input-revision", "thumb_320", 1, items[0].SHA256, "image/webp")
	if err != nil {
		t.Fatal(err)
	}
	name := filepath.Join(root, ".gallerygo", key)
	if err := os.Rename(name, name+".held"); err != nil {
		t.Fatal(err)
	}
	deny(ErrVariantUnavailable)
	if err := os.Rename(name+".held", name); err != nil {
		t.Fatal(err)
	}
	exec(`DELETE FROM library_access WHERE library_id='input-library'`)
	deny(sql.ErrNoRows)
}
