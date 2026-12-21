package media

import (
	"database/sql"
	"testing"
)

func TestVariantContextCannotGrantOrSwitchIdentity(t *testing.T) {
	f := fixture(t)
	expected := VariantReadExpectation{UserID: f.reader.User.ID, ScopeID: f.reader.User.ScopeID, RevisionID: "revision"}
	content, err := f.svc.OpenVariantForContext(t.Context(), f.reader, f.mediaID, "variant", expected)
	if err != nil {
		t.Fatal("matching context lost preview", err)
	}
	content.Close()
	for _, bad := range []VariantReadExpectation{
		{},
		{UserID: f.owner.User.ID, ScopeID: expected.ScopeID, RevisionID: expected.RevisionID},
		{UserID: expected.UserID, ScopeID: "other-scope", RevisionID: expected.RevisionID},
		{UserID: expected.UserID, ScopeID: expected.ScopeID, RevisionID: "other-revision"},
	} {
		content, err := f.svc.OpenVariantForContext(t.Context(), f.reader, f.mediaID, "variant", bad)
		if content != nil {
			content.Close()
		}
		requireError(t, err, sql.ErrNoRows)
	}
	// Even another authorized account cannot use a page bound to the reader.
	content, err = f.svc.OpenVariantForContext(t.Context(), f.owner, f.mediaID, "variant", expected)
	if content != nil {
		content.Close()
	}
	requireError(t, err, sql.ErrNoRows)
	if _, err := f.db.Exec(`DELETE FROM user_groups WHERE user_id=?`, f.reader.User.ID); err != nil {
		t.Fatal(err)
	}
	content, err = f.svc.OpenVariantForContext(t.Context(), f.reader, f.mediaID, "variant", expected)
	if content != nil {
		content.Close()
	}
	requireError(t, err, sql.ErrNoRows)
}

func TestVariantContextRechecksScopeAndRevisionAfterSnapshot(t *testing.T) {
	for _, mutation := range []string{"scope", "revision"} {
		t.Run(mutation, func(t *testing.T) {
			f := fixture(t)
			expected := VariantReadExpectation{UserID: f.reader.User.ID, ScopeID: f.reader.User.ScopeID, RevisionID: "revision"}
			state, err := f.svc.variantContentStateFor(t.Context(), f.reader, f.mediaID, "variant", &expected)
			if err != nil {
				t.Fatal(err)
			}
			if mutation == "scope" {
				_, err = f.db.Exec(`UPDATE users SET scope_id='changed-scope' WHERE id=?`, f.reader.User.ID)
			} else {
				_, err = f.db.Exec(`INSERT INTO media_revisions(id,media_id,source_sha256,source_size,source_mtime_ns,version,created_at) SELECT 'new-revision',media_id,source_sha256,source_size,source_mtime_ns,version+1,created_at FROM media_revisions WHERE id='revision'; UPDATE media SET current_revision_id='new-revision' WHERE id='media'`)
			}
			if err != nil {
				t.Fatal(err)
			}
			err = f.svc.requireVariantContentStateFor(t.Context(), f.reader, f.mediaID, "variant", state, &expected)
			requireError(t, err, sql.ErrNoRows)
		})
	}
}
