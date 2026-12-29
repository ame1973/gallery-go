//go:build linux && (amd64 || arm64)

package media

import (
	"bytes"
	"database/sql"
	"encoding/binary"
	"errors"
	"io"
	"os"
	"path/filepath"
	"testing"

	"gallerygo/internal/auth"
	"gallerygo/internal/jobs"
	"gallerygo/internal/store"

	"golang.org/x/image/webp"
	"golang.org/x/sys/unix"
)

// Observe the publisher itself, without pausing it or adding a production hook.
// The harness supplies empty directories with no other writers. Read the queued
// events only after the synchronous publisher returns, never waiting for a move.
func watchFirstInstall(t *testing.T, tmp, dest string) func() string {
	t.Helper()
	fd, err := unix.InotifyInit1(unix.IN_NONBLOCK | unix.IN_CLOEXEC)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { unix.Close(fd) })
	watch := func(dir string) int32 {
		t.Helper()
		if entries, err := os.ReadDir(dir); err != nil || len(entries) != 0 {
			t.Fatal("expected empty installation directory", err)
		}
		wd, err := unix.InotifyAddWatch(fd, dir, unix.IN_CREATE|unix.IN_MOVE|unix.IN_DELETE|unix.IN_ONLYDIR|unix.IN_DONT_FOLLOW)
		if err != nil {
			t.Fatal(err)
		}
		return int32(wd)
	}
	from, to := watch(tmp), watch(dest)
	return func() string {
		t.Helper()
		buf := make([]byte, 4096)
		n, err := unix.Read(fd, buf)
		if err != nil {
			t.Fatal("missing installation events", err)
		}
		buf = buf[:n]
		next := func(wd int32, mask uint32) (string, uint32) {
			t.Helper()
			var event unix.InotifyEvent
			size, err := binary.Decode(buf, binary.NativeEndian, &event)
			if err != nil || event.Wd != wd || event.Mask != mask || int(event.Len) > len(buf)-size {
				t.Fatalf("expected watch %d mask %#x, got %+v: %v", wd, mask, event, err)
			}
			end := size + int(event.Len)
			name := string(bytes.TrimRight(buf[size:end], "\x00"))
			buf = buf[end:]
			return name, event.Cookie
		}
		created, _ := next(from, unix.IN_CREATE)
		moved, out := next(from, unix.IN_MOVED_FROM)
		installed, in := next(to, unix.IN_MOVED_TO)
		if len(buf) != 0 || filepath.Ext(created) != ".tmp" || created != moved || out == 0 || in != out {
			t.Fatal("expected one paired rename from the new temporary file")
		}
		return installed
	}
}

// Exercise publication with the real nested bind and fixed renderer. The queue,
// users and source are disposable; no application consumer is enabled by this test.
func TestSourcePublicationContainer(t *testing.T) {
	if os.Getenv("GALLERYGO_STAGE_FIXTURE") != "publish" {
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
	tmp := root + "/.gallerygo/tmp"
	dest := root + "/.gallerygo/variants/input-revision/thumb_320/1"
	firstInstall := watchFirstInstall(t, tmp, dest)
	// Lose ownership inside the transaction, after installing the private file.
	exec(`CREATE TRIGGER expire_publish AFTER INSERT ON media_variants BEGIN
 UPDATE jobs SET lease_expires_at=0 WHERE kind='variant_still'; END`)
	if err := f.svc.publishPreparedStill(ctx, f.queue, f.lease, input); !errors.Is(err, jobs.ErrLeaseLost) {
		t.Fatal("late lease loss did not abort publication", err)
	}
	if inputMutationCounts(t, f.db) != before {
		t.Fatal("failed publication left business rows or job progress")
	}
	installed := firstInstall()
	if entries, err := os.ReadDir(tmp); err != nil || len(entries) != 0 {
		t.Fatal("rollback left temporary data", err)
	}
	if entries, err := os.ReadDir(dest); err != nil || len(entries) != 1 || entries[0].Name() != installed {
		t.Fatal("expected one unreferenced file after rollback", err)
	}
	// Pin the orphan through retry so inode reuse cannot mask a replacement.
	orphan, err := os.Open(filepath.Join(dest, installed))
	if err != nil {
		t.Fatal(err)
	}
	defer orphan.Close()
	info, err := orphan.Stat()
	if err != nil || !artifactTempPrivate(info, input.input.rootInfo, false) || info.Size() == 0 || info.Size() > 1<<20 {
		t.Fatal("unsafe orphan", err)
	}
	staged, err := io.ReadAll(orphan)
	if err != nil {
		t.Fatal(err)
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
	if current, err := os.Lstat(name); err != nil || !os.SameFile(info, current) || !bytes.Equal(data, staged) {
		t.Fatal("retry did not reuse the installed inode and bytes", err)
	}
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
