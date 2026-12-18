package auth

import (
	"context"
	"fmt"
	"testing"

	"gallerygo/internal/store"
)

func TestSecureRestoredDatabaseRevokesSessionsAndRotatesScopes(t *testing.T) {
	s, owner := testService(t)
	admin := login(t, s)
	reader := managedUser(t, s, admin, "reader", "user")
	readerSession := managedLogin(t, s, reader)
	disabled := managedUser(t, s, admin, "disabled", "user")
	updated, err := s.UpdateUser(t.Context(), admin, disabled.ID, disabled.Version, UserPatch{Active: pointer(false)})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.db.Exec(`INSERT INTO permission_groups(id,name,created_at,version) VALUES('group','Group',1,1);
		INSERT INTO libraries(id,name,is_active,created_at,updated_at,version) VALUES('library','Library',1,1,1,1);
		INSERT INTO user_groups(user_id,group_id) VALUES(?,'group');
		INSERT INTO library_access(library_id,group_id) VALUES('library','group')`, reader.ID); err != nil {
		t.Fatal(err)
	}

	result, err := SecureRestoredDatabase(t.Context(), s.db)
	if err != nil || result.Accounts != 3 || result.UnrevokedSessions != 2 {
		t.Fatalf("unexpected recovery result: %+v %v", result, err)
	}
	for _, session := range []Session{admin, readerSession} {
		_, err := s.Authenticate(t.Context(), session.Token)
		assertError(t, err, ErrUnauthenticated)
	}
	for _, before := range []User{owner, reader, updated} {
		after, err := scanUser(s.db.QueryRow(userSelect+` WHERE id=?`, before.ID))
		if err != nil || after.ScopeID == before.ScopeID || after.Version != before.Version+1 || after.Active != before.Active || after.Role != before.Role || after.DownloadOriginal != before.DownloadOriginal {
			t.Fatalf("account was not safely rotated: before=%+v after=%+v err=%v", before, after, err)
		}
	}
	var groups, grants, revokes, projections, audits, dangling int
	if err := s.db.QueryRow(`SELECT
		(SELECT COUNT(*) FROM user_groups WHERE user_id=? AND group_id='group'),
		(SELECT COUNT(*) FROM library_access WHERE library_id='library' AND group_id='group'),
		(SELECT COUNT(*) FROM change_log WHERE kind='scope' AND operation='revoke' AND json_extract(payload_json,'$.reason')='database_restored'),
		(SELECT COUNT(*) FROM change_log WHERE kind='user' AND operation='upsert' AND version>1),
		(SELECT COUNT(*) FROM audit_events WHERE event_type='restored_database_secured'),
		(SELECT COUNT(*) FROM change_log c WHERE NOT EXISTS(SELECT 1 FROM outbox_events o WHERE o.change_seq=c.seq))`, reader.ID).Scan(&groups, &grants, &revokes, &projections, &audits, &dangling); err != nil {
		t.Fatal(err)
	}
	if groups != 1 || grants != 1 || revokes != 3 || projections < 3 || audits != 1 || dangling != 0 {
		t.Fatal("restore changed grants or missed transactional events", groups, grants, revokes, projections, audits, dangling)
	}
	fresh := managedLogin(t, s, reader)
	if fresh.User.ScopeID == reader.ScopeID || fresh.User.Version != reader.Version+1 {
		t.Fatal("fresh login did not observe rotated identity", fresh.User)
	}
	_, err = s.Login(t.Context(), disabled.Username, strongPassword, "192.0.2.1", "test", "")
	assertError(t, err, ErrCredentials)
}

func TestSecureRestoredDatabaseRollsBackEveryChange(t *testing.T) {
	s, owner := testService(t)
	admin := login(t, s)
	reader := managedUser(t, s, admin, "reader", "user")
	readerSession := managedLogin(t, s, reader)
	if _, err := s.db.Exec(`CREATE TRIGGER fail_restored_projection BEFORE INSERT ON change_log
		WHEN NEW.kind='user' AND NEW.version>1 AND
		(SELECT COUNT(*) FROM change_log WHERE kind='scope' AND operation='revoke')>=2
		BEGIN SELECT RAISE(ABORT, 'injected failure'); END`); err != nil {
		t.Fatal(err)
	}
	result, err := SecureRestoredDatabase(t.Context(), s.db)
	if err == nil || result != (RestoreSecurityResult{}) {
		t.Fatal("injected failure was reported as a committed restore", result, err)
	}
	for _, session := range []Session{admin, readerSession} {
		if _, err := s.Authenticate(t.Context(), session.Token); err != nil {
			t.Fatal("failed recovery revoked a session", err)
		}
	}
	for _, before := range []User{owner, reader} {
		after, err := scanUser(s.db.QueryRow(userSelect+` WHERE id=?`, before.ID))
		if err != nil || after != before {
			t.Fatal("failed recovery changed an account", before, after, err)
		}
	}
	var revokes, audits int
	if err := s.db.QueryRow(`SELECT (SELECT COUNT(*) FROM change_log WHERE kind='scope' AND operation='revoke'),
		(SELECT COUNT(*) FROM audit_events WHERE event_type='restored_database_secured')`).Scan(&revokes, &audits); err != nil || revokes != 0 || audits != 0 {
		t.Fatal("failed recovery persisted events", revokes, audits, err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := SecureRestoredDatabase(ctx, s.db); err == nil {
		t.Fatal("cancelled recovery succeeded")
	}
}

func TestSecureRestoredDatabaseContinuesAcrossSmallPages(t *testing.T) {
	s, _ := testService(t)
	for i := range 51 {
		// Small synthetic accounts exercise the page boundary without password hashing.
		id := fmt.Sprintf("fixture-%03d", i)
		if _, err := s.db.Exec(`INSERT INTO users(id,username,password_hash,role,active,created_at,updated_at,scope_id,version,download_original)
			VALUES(?,?,?,'user',1,1,1,?,1,0)`, id, id, "unused", store.NewID()); err != nil {
			t.Fatal(err)
		}
	}
	result, err := SecureRestoredDatabase(t.Context(), s.db)
	if err != nil || result.Accounts != 52 || result.UnrevokedSessions != 0 {
		t.Fatal("recovery did not process the final page", result, err)
	}
	var changed int
	if err := s.db.QueryRow(`SELECT COUNT(*) FROM users WHERE version=2`).Scan(&changed); err != nil || changed != 52 {
		t.Fatal("recovery skipped an account", changed, err)
	}
}
