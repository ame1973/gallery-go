-- Compare login and logout commits without trusting client clocks or exposing
-- journal positions to browsers. Markers cannot grant access to a session.
CREATE INDEX idx_session_login_order ON change_log(resource_id, seq)
    WHERE kind = 'session' AND operation = 'upsert';
CREATE TABLE logout_markers (
    marker_hash TEXT PRIMARY KEY NOT NULL,
    logout_seq INTEGER NOT NULL CHECK (logout_seq > 0),
    created_at INTEGER NOT NULL
);
CREATE INDEX idx_logout_marker_age ON logout_markers(created_at);
