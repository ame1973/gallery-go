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

// LogoutReceipt lets the UI check one marker without exposing its cookie name,
// database verifier or session identity. It cannot authorize a request.
func (s Session) LogoutReceipt() string {
	return logoutReceipt(s.LogoutMarker())
}

func logoutReceipt(marker string) string {
	return digest("gallerygo:v2:logout-receipt\x00" + marker)
}

// ConfirmLogout reports delivery only. Missing history or an unavailable
// database leaves the original unauthenticated response unconfirmed.
func (s *Service) ConfirmLogout(ctx context.Context, markers []string, receipt string) bool {
	if len(receipt) != 64 || len(markers) > MaxLogoutMarkers {
		return false
	}
	for _, marker := range markers {
		if logoutReceipt(marker) == receipt {
			_, err := s.logoutBoundary(ctx, markers)
			return err == nil
		}
	}
	return false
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
