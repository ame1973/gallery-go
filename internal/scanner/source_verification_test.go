//go:build linux && (amd64 || arm64)

package scanner

import (
	"bytes"
	"database/sql"
	"io/fs"
	"os"
	"path/filepath"
	"testing"
	"testing/fstest"

	"gallerygo/internal/access"
	"gallerygo/internal/library"
	"gallerygo/internal/media"
	"gallerygo/internal/store"
	"gallerygo/migrations"
)

func inventorySetupBefore(t *testing.T, version string) inventoryFixture {
	t.Helper()
	previous := fstest.MapFS{}
	names, err := fs.Glob(migrations.Files, "*.sql")
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range names {
		if name >= version {
			continue
		}
		data, err := fs.ReadFile(migrations.Files, name)
		if err != nil {
			t.Fatal(err)
		}
		previous[name] = &fstest.MapFile{Data: data}
	}
	return inventorySetupWithSchema(t, previous)
}

func TestSourceLabelUpgradeRequiresSafeMapping(t *testing.T) {
	testSourceLabelUpgrade(t, false)
}

func TestSourceLabelUpgradeWithHiddenCreatorPreference(t *testing.T) {
	testSourceLabelUpgrade(t, true)
}

func testSourceLabelUpgrade(t *testing.T, override bool) {
	t.Helper()
	ctx := t.Context()
	f := inventorySetupBefore(t, "0038_")
	mapping := library.Mapping{AlbumDepth: 2, PersonDepth: 1}
	var err error
	f.source, err = f.sources.Update(ctx, f.owner, f.source.ID, f.source.Version, library.SourcePatch{Mapping: &mapping})
	if err != nil {
		t.Fatal(err)
	}
	root := media.SourceRoot{Path: f.rootPath, Marker: ".mounted"}
	writeInput(t, root, "Safe/Trip/photo.png", publicationPNG(t, 12))
	writeInput(t, root, ".gallerygo/variants/Trip/private.png", publicationPNG(t, 11))
	if err := os.Symlink(".gallerygo/variants", filepath.Join(f.rootPath, "Alias")); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"Safe", "Alias"} {
		if _, err := f.db.Exec(`INSERT INTO people(id,source_id,relative_path,source_name,display_name,created_at) VALUES(?,?,?,?,?,0)`, name, f.source.ID, name, name, name+" override"); err != nil {
			t.Fatal(err)
		}
		if _, err := f.db.Exec(`INSERT INTO albums(id,library_id,source_id,relative_path,source_name,person_id,mapped_person_id,created_at,updated_at) VALUES(?,?,?,?,'Trip',?,?,0,0)`, name, f.source.LibraryID, f.source.ID, name+"/Trip", name, name); err != nil {
			t.Fatal(err)
		}
	}
	if override {
		if _, err := f.db.Exec(`UPDATE albums SET person_mode='person',person_override_id='Alias',person_id='Alias' WHERE id='Safe'`); err != nil {
			t.Fatal(err)
		}
	}
	if err := store.Migrate(ctx, f.db, migrations.Files); err != nil {
		t.Fatal(err)
	}
	acl := access.New(f.db, f.auth)
	for _, name := range []string{"Safe", "Alias"} {
		_, err := acl.Album(ctx, f.owner, name)
		walkError(t, err, sql.ErrNoRows)
		_, err = acl.Person(ctx, f.owner, name)
		walkError(t, err, sql.ErrNoRows)
	}
	f.publish(t, "full", ".")
	if override {
		creator, err := acl.AdminAlbumCreator(ctx, f.owner, "Safe")
		if err != nil || creator.Mode != "person" || creator.OverridePersonID != nil || creator.PersonID != nil || creator.MappedPersonID == nil || *creator.MappedPersonID != "Safe" {
			t.Fatal("expected only the verified creator mapping", creator, err)
		}
		var stored string
		if err := f.db.QueryRow(`SELECT person_override_id FROM albums WHERE id='Safe'`).Scan(&stored); err != nil || stored != "Alias" {
			t.Fatal("lost the hidden preference", stored, err)
		}
		_, err = acl.Person(ctx, f.owner, "Alias")
		walkError(t, err, sql.ErrNoRows)
		return
	}
	people, err := acl.People(ctx, f.owner, "", 10)
	if err != nil || len(people) != 1 || people[0].ID != "Safe" || people[0].Name != "Safe override" {
		t.Fatal("unexpected creator projection", people, err)
	}
	albums, err := acl.Albums(ctx, f.owner, access.AlbumFilter{}, access.AlbumPosition{}, 10)
	if err != nil || len(albums) != 1 || albums[0].ID != "Safe" {
		t.Fatal("unexpected album projection", albums, err)
	}
}

func TestLegacyPreviewUpgradeKeepsCacheHiddenAfterRescan(t *testing.T) {
	ctx := t.Context()
	f := inventorySetupBefore(t, "0041_")
	root := media.SourceRoot{Path: f.rootPath, Marker: ".mounted"}
	data := publicationPNG(t, 12)
	original := writeInput(t, root, "Album/safe.png", data)
	f.publish(t, "full", ".")
	var id, revision string
	if err := f.db.QueryRow(`SELECT id,current_revision_id FROM media`).Scan(&id, &revision); err != nil {
		t.Fatal(err)
	}
	// A verified original does not attest to the origin of an old cached image.
	for _, row := range []struct {
		id, key, mime, preset string
		version               int
	}{
		{"a-cache", "variants/legacy.webp", "IMAGE/WEBP; test=1", "thumb_320", 2},
		{"b-local", ".gallerygo/variants/local.webp", "image/webp", "thumb_320", 1},
		{"d-cache", "variants/legacy-display.webp", "image/webp", "display_1920", 1},
		{"c-video", "variants/video.mp4", "video/mp4", "movie", 1},
	} {
		if _, err := f.db.Exec(`INSERT INTO media_variants(id,revision_id,preset_key,preset_version,storage_path,mime,size_bytes,sha256,status,created_at)
		 VALUES(?,?,?,?,?,?,1,?,'ready',0)`, row.id, revision, row.preset, row.version, row.key, row.mime, hashForTest()); err != nil {
			t.Fatal(err)
		}
	}
	service := media.New(f.db, f.auth, t.TempDir(), map[string]media.SourceRoot{"fixture": root})
	for pass := 0; pass < 2; pass++ {
		if err := store.Migrate(ctx, f.db, migrations.Files); err != nil {
			t.Fatal(err)
		}
		if pass == 1 {
			f.publish(t, "full", ".")
		}
		review, err := media.CheckLegacyImageReview(ctx, f.db)
		if err != nil || review.HeldRows != 2 || review.CurrentPresetConflicts != 1 {
			t.Fatal("incorrect reservations after migration or rescan", review, err)
		}
		items, err := service.Variants(ctx, f.owner, id, "", 1)
		if err != nil || len(items) != 1 || items[0].ID != "b-local" || items[0].RevisionID != revision {
			t.Fatal("old cache displaced the source-local preset", items, err)
		}
		items, err = service.Variants(ctx, f.owner, id, "b-local", 1)
		if err != nil || len(items) != 1 || items[0].ID != "c-video" {
			t.Fatal("unrelated video record changed", items, err)
		}
		_, err = service.OpenVariant(ctx, f.owner, id, "a-cache")
		walkError(t, err, sql.ErrNoRows)
	}
	var retained int
	if err := f.db.QueryRow(`SELECT count(*) FROM media_variants WHERE status='ready' AND revision_id=?`, revision).Scan(&retained); err != nil || retained != 4 {
		t.Fatal("lost historical rows", retained, err)
	}
	if got, err := os.ReadFile(original); err != nil || !bytes.Equal(got, data) {
		t.Fatal("original changed", err)
	}
}

func TestSourceVerificationUpgradeAndRecovery(t *testing.T) {
	ctx := t.Context()
	f := inventorySetupBefore(t, "0037_")
	root := media.SourceRoot{Path: f.rootPath, Marker: ".mounted"}
	data := publicationPNG(t, 12)
	original := writeInput(t, root, "Album/safe.png", data)
	private := writeInput(t, root, ".gallerygo/variants/private.png", data)
	if err := os.Symlink("../.gallerygo/variants/private.png", filepath.Join(f.rootPath, "Album", "alias.png")); err != nil {
		t.Fatal(err)
	}
	if _, err := f.db.Exec(`INSERT INTO albums(id,library_id,source_id,relative_path,source_name,display_name,created_at,updated_at) VALUES('album',?,?,'Album','Album','My album',0,0)`, f.source.LibraryID, f.source.ID); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"safe", "alias"} {
		if _, err := f.db.Exec(`INSERT INTO source_entries(id,source_id,relative_path,size_bytes,mtime_ns,updated_at) VALUES(?,?,?,1,0,0)`, id, f.source.ID, "Album/"+id+".png"); err != nil {
			t.Fatal(err)
		}
		if _, err := f.db.Exec(`INSERT INTO media(id,album_id,source_entry_id,kind,file_name,current_revision_id,created_at,updated_at) VALUES(?,'album',?,'image',?,?,0,0)`, id, id, id+".png", id); err != nil {
			t.Fatal(err)
		}
		if _, err := f.db.Exec(`INSERT INTO media_revisions(id,media_id,source_sha256,source_size,source_mtime_ns,version,created_at) VALUES(?,?,?,1,0,1,0)`, id, id, hashForTest()); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := f.db.Exec(`INSERT INTO media_variants(id,revision_id,preset_key,preset_version,storage_path,mime,size_bytes,sha256,status,created_at) VALUES('old','alias','thumb_320',1,'private','image/webp',1,?,'ready',0)`, hashForTest()); err != nil {
		t.Fatal(err)
	}
	if _, err := f.db.Exec(`UPDATE albums SET cover_media_id='alias',cover_override_id='alias' WHERE id='album'`); err != nil {
		t.Fatal(err)
	}
	if _, err := f.db.Exec(`INSERT INTO ratings(user_id,album_id,rating,updated_at) VALUES(?,'album',4,0)`, f.owner.User.ID); err != nil {
		t.Fatal(err)
	}
	if err := store.Migrate(ctx, f.db, migrations.Files); err != nil {
		t.Fatal(err)
	}
	if err := store.VerifySchema(ctx, f.db, migrations.Files); err != nil {
		t.Fatal(err)
	}
	service := media.New(f.db, f.auth, t.TempDir(), map[string]media.SourceRoot{"fixture": root})
	acl := access.New(f.db, f.auth)
	check := func(safe bool) {
		t.Helper()
		album, err := acl.Album(ctx, f.owner, "album")
		if err != nil || album.Title != "My album" {
			t.Fatal(album, err)
		}
		items, err := service.AlbumMedia(ctx, f.owner, "album", media.AlbumMediaFilter{}, media.AlbumMediaPosition{}, 10)
		if err != nil || int64(len(items)) != album.MediaCount {
			t.Fatal(items, album, err)
		}
		if safe {
			if len(items) != 1 || items[0].ID != "safe" || album.CoverMediaID == nil || *album.CoverMediaID != "safe" {
				t.Fatal("wrong verified projection", items, album)
			}
		} else if len(items) != 0 || album.CoverMediaID != nil {
			t.Fatal("unverified cover or count", items, album)
		}
		for _, id := range []string{"safe", "alias"} {
			if id == "safe" && safe {
				continue
			}
			_, err := service.Get(ctx, f.owner, id)
			walkError(t, err, sql.ErrNoRows)
			_, err = service.Variants(ctx, f.owner, id, "", 10)
			walkError(t, err, sql.ErrNoRows)
		}
	}
	checkPending := func() {
		t.Helper()
		_, err := acl.Album(ctx, f.owner, "album")
		walkError(t, err, sql.ErrNoRows)
		_, err = acl.AdminAlbumMetadata(ctx, f.owner, "album")
		walkError(t, err, sql.ErrNoRows)
		_, err = service.Variants(ctx, f.owner, "alias", "", 10)
		walkError(t, err, sql.ErrNoRows)
	}
	checkPending()
	lease, g := f.preparePublication(t, "full", ".")
	if _, err := f.db.Exec(`CREATE TRIGGER abort_publish BEFORE UPDATE OF state ON inventory_generations WHEN NEW.state='published' BEGIN SELECT RAISE(ABORT,'test rollback'); END`); err != nil {
		t.Fatal(err)
	}
	if _, err := f.inventory.Publish(ctx, lease, g.ID); err == nil {
		t.Fatal("expected publication rollback")
	}
	checkPending()
	if _, err := f.db.Exec(`DROP TRIGGER abort_publish`); err != nil {
		t.Fatal(err)
	}
	if _, err := f.inventory.Publish(ctx, lease, g.ID); err != nil {
		t.Fatal(err)
	}
	check(true)
	link := filepath.Join(filepath.Dir(private), "linked.png")
	if err := os.Link(original, link); err != nil {
		t.Fatal(err)
	}
	g = f.publish(t, "full", ".")
	check(false)
	job, err := f.queue.Get(ctx, g.JobID)
	if err != nil || job.Status != "failed" || job.Failed != 1 {
		t.Fatal("ambiguous input not reported", job, err)
	}
	var issues int
	if err := f.db.QueryRow(`SELECT COUNT(*) FROM job_issues WHERE job_id=? AND error_code='UNSAFE_ENTRY'`, g.JobID).Scan(&issues); err != nil || issues != 1 {
		t.Fatal(issues, err)
	}
	if err := os.Remove(link); err != nil {
		t.Fatal(err)
	}
	f.publish(t, "full", ".")
	check(true)
	var retained bool
	if err := f.db.QueryRow(`SELECT EXISTS(SELECT 1 FROM ratings WHERE album_id='album' AND rating=4) AND EXISTS(SELECT 1 FROM albums WHERE cover_override_id='alias') AND EXISTS(SELECT 1 FROM media_variants WHERE id='old' AND status='ready')`).Scan(&retained); err != nil || !retained {
		t.Fatal("lost retained data", err)
	}
	for _, file := range []string{original, private} {
		if got, err := os.ReadFile(file); err != nil || !bytes.Equal(got, data) {
			t.Fatal("fixture changed", err)
		}
	}
}
