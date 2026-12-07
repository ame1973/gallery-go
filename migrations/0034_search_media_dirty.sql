-- Existing media is not backfilled; an empty queue does not prove completeness.
CREATE TABLE search_media_dirty (
 event_id INTEGER PRIMARY KEY AUTOINCREMENT CHECK(event_id>0),
 media_id TEXT NOT NULL UNIQUE REFERENCES media(id) ON DELETE CASCADE
);

-- Nullable media identities cannot be represented in this queue. Reject them even
-- when the outer statement uses OR IGNORE.
CREATE TRIGGER search_media_dirty_valid_insert BEFORE INSERT ON media
WHEN NEW.id IS NULL BEGIN
 SELECT RAISE(ABORT,'invalid media identity');
END;
CREATE TRIGGER search_media_dirty_valid_update BEFORE UPDATE OF id,file_name,version ON media
WHEN NEW.id IS NULL BEGIN
 SELECT RAISE(ABORT,'invalid media identity');
END;

CREATE TRIGGER search_media_dirty_insert AFTER INSERT ON media BEGIN
 INSERT INTO search_media_dirty(media_id) VALUES(NEW.id);
END;
CREATE TRIGGER search_media_dirty_update AFTER UPDATE OF id,file_name,version ON media
WHEN OLD.id IS NOT NEW.id OR OLD.file_name IS NOT NEW.file_name OR OLD.version IS NOT NEW.version BEGIN
 -- A separate delete avoids an outer OR IGNORE overriding an upsert's conflict policy.
 DELETE FROM search_media_dirty WHERE media_id=OLD.id;
 INSERT INTO search_media_dirty(media_id) VALUES(NEW.id);
END;
