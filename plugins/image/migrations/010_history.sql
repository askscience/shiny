-- Non-destructive edit history.
--
-- A picture is now a base plus an ordered list of edits (`history`, JSON:
-- base live state, entries, the undo position and the live state at that
-- position). `bytes` becomes the base the edits replay over, with its own
-- size in `base_width`/`base_height`; `head` caches the pixels at the undo
-- position (NULL = the base itself), and `width`/`height` are its size.
-- Text, strokes and shapes live in the history as objects, never as pixel
-- layers (see 003 to 006: per-layer pixel buffers multiplied the storage
-- and the code; vector objects are a few bytes each).
--
-- Existing rows keep working: their pixels become the base, their dials and
-- look become the base state when the history is first read (NULL here).
--
-- The table is rebuilt so the new text column sits before the buffers, and
-- `head` (read by every render) is the first buffer: SQLite walks a blob's
-- overflow pages to reach the columns after it (see 009).
CREATE TABLE images_new (
    id          TEXT PRIMARY KEY,
    user_id     TEXT NOT NULL,
    title       TEXT NOT NULL DEFAULT 'Untitled',
    width       INTEGER NOT NULL DEFAULT 0,
    height      INTEGER NOT NULL DEFAULT 0,
    created_at  TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at  TEXT NOT NULL DEFAULT (datetime('now')),
    format      TEXT NOT NULL DEFAULT 'png',
    orig_width  INTEGER NOT NULL DEFAULT 0,
    orig_height INTEGER NOT NULL DEFAULT 0,
    look        TEXT,
    adjust      TEXT,
    history     TEXT,
    base_width  INTEGER NOT NULL DEFAULT 0,
    base_height INTEGER NOT NULL DEFAULT 0,
    head        BLOB,
    bytes       BLOB NOT NULL,
    original    BLOB NOT NULL
);

INSERT INTO images_new
    (id, user_id, title, width, height, created_at, updated_at, format, orig_width, orig_height,
     look, adjust, history, base_width, base_height, head, bytes, original)
SELECT
    id, user_id, title, width, height, created_at, updated_at, format, orig_width, orig_height,
    look, adjust, NULL, width, height, NULL, bytes, original
FROM images;

DROP TABLE images;
ALTER TABLE images_new RENAME TO images;
CREATE INDEX IF NOT EXISTS idx_images_user ON images(user_id, updated_at DESC);
