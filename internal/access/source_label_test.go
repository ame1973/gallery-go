package access

import (
	"database/sql"
	"errors"
	"testing"

	"gallerygo/internal/auth"
	"gallerygo/internal/store"
)

func TestPendingLabelsBlockReadsAndReceiptReplay(t *testing.T) {
	f := indexedPeopleFixture(t)
	ctx, s := t.Context(), f.svc
	albumKey, personKey := store.NewID(), store.NewID()
	albumPatch := AlbumMetadataPatch{DisplayName: new("Saved album")}
	personPatch := PersonMetadataPatch{DisplayName: new("Saved person")}
	if _, err := s.UpdateAlbumMetadata(ctx, f.owner, "person-open", 1, albumPatch, albumKey); err != nil {
		t.Fatal(err)
	}
	if _, err := s.UpdatePersonMetadata(ctx, f.owner, "person-one", 1, personPatch, personKey); err != nil {
		t.Fatal(err)
	}
	if _, err := s.db.Exec(`UPDATE albums SET label_pending=1 WHERE id='person-open'; UPDATE people SET label_pending=1 WHERE id='person-one'`); err != nil {
		t.Fatal(err)
	}
	for _, viewer := range []auth.Session{f.owner, f.both} {
		if _, err := s.Album(ctx, viewer, "person-open"); !errors.Is(err, sql.ErrNoRows) {
			t.Fatal("pending album visible", err)
		}
		// The second visible album must not establish the person's provenance.
		if _, err := s.Person(ctx, viewer, "person-one"); !errors.Is(err, sql.ErrNoRows) {
			t.Fatal("pending person visible", err)
		}
	}
	if _, err := s.UpdateAlbumMetadata(ctx, f.owner, "person-open", 1, albumPatch, albumKey); !errors.Is(err, sql.ErrNoRows) {
		t.Fatal("album label returned in receipt", err)
	}
	if _, err := s.UpdatePersonMetadata(ctx, f.owner, "person-one", 1, personPatch, personKey); !errors.Is(err, sql.ErrNoRows) {
		t.Fatal("person label returned in receipt", err)
	}
	if _, err := s.db.Exec(`UPDATE people SET label_pending=0,relative_path='.gallerygo/variants' WHERE id='person-one'`); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Person(ctx, f.owner, "person-one"); !errors.Is(err, sql.ErrNoRows) {
		t.Fatal("reserved person label visible", err)
	}
}
