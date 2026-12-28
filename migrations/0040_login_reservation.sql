-- Older sessions lack pre-verification ordering evidence. Zero cannot pass a
-- positive logout boundary; browsers without markers retain normal expiry.
ALTER TABLE sessions ADD COLUMN login_reserved_seq INTEGER NOT NULL DEFAULT 0
    CHECK (login_reserved_seq >= 0);
