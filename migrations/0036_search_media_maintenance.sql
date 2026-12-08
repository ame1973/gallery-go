-- The pointer fences automatic scheduling and preserves terminal failure for review.
-- Migration itself never creates or starts a job.
CREATE TABLE search_media_maintenance (
 id INTEGER PRIMARY KEY CHECK(id=1),
 job_id TEXT REFERENCES jobs(id)
);
INSERT INTO search_media_maintenance(id) VALUES(1);
