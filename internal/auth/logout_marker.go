package auth

import (
	"context"
	"database/sql"
	"errors"
	"time"
)

const LogoutMarkerLifetime = 30 * 24 * time.Hour
const MaxLogoutMarkers = 8

// LogoutMarker is a denial-only browser marker, distinct from the session
// verifier and CSRF material. Never send the revoked token back to the client.
func (s Session) LogoutMarker() string {
	return digest("gallerygo:v2:logout-marker\x00" + s.Token)
}

// Called just after the session delete event, under the same SQLite writer.
func recordLogout(ctx context.Context, tx *sql.Tx, current Session, now time.Time) error {
	if _, err := tx.ExecContext(ctx, `DELETE FROM logout_markers WHERE marker_hash IN (
		SELECT marker_hash FROM logout_markers WHERE created_at < ? ORDER BY created_at LIMIT 16
	)`, now.Add(-LogoutMarkerLifetime).UnixMilli()); err != nil {
		return err
	}
	_, err := tx.ExecContext(ctx, `INSERT INTO logout_markers(marker_hash,logout_seq,created_at)
		VALUES(?,(SELECT MAX(seq) FROM change_log),?)`, digest(current.LogoutMarker()), now.UnixMilli())
	return err
}

// A delayed logout may arrive after another logout, so every observed marker
// must precede login reservation. Missing history fails closed.
func (s *Service) checkLogoutOrder(ctx context.Context, sessionID string, markers []string) error {
	if len(markers) == 0 {
		return nil
	}
	boundary, err := s.logoutBoundary(ctx, markers)
	if err != nil {
		return err
	}
	// The reservation must already have seen the logout. Equality means the
	// logout was the last event when the next login reserved its password work.
	var allowed bool
	err = s.db.QueryRowContext(ctx, `SELECT login_reserved_seq >= ? AND COALESCE((
		SELECT MIN(seq) FROM change_log WHERE kind='session' AND operation='upsert'
		AND resource_id=sessions.id
	),0) > login_reserved_seq FROM sessions WHERE id=?`, boundary, sessionID).Scan(&allowed)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrUnauthenticated
	}
	if err != nil {
		return err
	}
	if !allowed {
		return ErrUnauthenticated
	}
	return nil
}

// Refuse to issue an unusable credential after a database restore or marker loss.
func (s *Service) KnownLogoutMarkers(ctx context.Context, markers []string) (bool, error) {
	_, err := s.logoutBoundary(ctx, markers)
	if errors.Is(err, ErrUnauthenticated) {
		return false, nil
	}
	return err == nil, err
}

func (s *Service) logoutBoundary(ctx context.Context, markers []string) (int64, error) {
	if len(markers) > MaxLogoutMarkers {
		return 0, ErrUnauthenticated
	}
	var boundary int64
	for _, marker := range markers {
		var seq int64
		err := s.db.QueryRowContext(ctx, `SELECT logout_seq FROM logout_markers WHERE marker_hash=?`, digest(marker)).Scan(&seq)
		if errors.Is(err, sql.ErrNoRows) {
			return 0, ErrUnauthenticated
		}
		if err != nil {
			return 0, err
		}
		boundary = max(boundary, seq)
	}
	return boundary, nil
}
