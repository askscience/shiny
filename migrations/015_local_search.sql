-- The desktop search: one index per user over the home's files and what the
-- plugins offer (notes, mails, documents). The launcher searches it as the
-- user types; Settings > Launcher decides what goes in (search.settings).
--
-- search_items: one findable thing.
--   source   'files' or the plugin's name
--   item_key the file's path in the home, or the plugin's own id
--   kind     file, folder, note, mail, document, event...
--   body     searchable text, empty unless the user allows contents
--   open     JSON hand-off for the window that opens it
--   stamp    last change (Unix seconds): incremental scans, recency ties
-- search_fts: the full-text index over title, subtitle and body.
-- search_sources: what each source was last indexed with (plugin version and
--   the user's choice for it); a different fingerprint rebuilds the source.
CREATE TABLE IF NOT EXISTS search_items (
    id INTEGER PRIMARY KEY,
    user_id TEXT NOT NULL,
    source TEXT NOT NULL,
    item_key TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL,
    subtitle TEXT NOT NULL DEFAULT '',
    body TEXT NOT NULL DEFAULT '',
    open TEXT NOT NULL DEFAULT '{}',
    stamp INTEGER NOT NULL DEFAULT 0,
    UNIQUE (user_id, source, item_key)
);

CREATE INDEX IF NOT EXISTS idx_search_items_source ON search_items (user_id, source);

CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
    title, subtitle, body,
    content = 'search_items',
    content_rowid = 'id',
    tokenize = 'unicode61 remove_diacritics 2',
    prefix = '2 3'
);

CREATE TRIGGER IF NOT EXISTS search_items_ai AFTER INSERT ON search_items BEGIN
    INSERT INTO search_fts (rowid, title, subtitle, body)
    VALUES (new.id, new.title, new.subtitle, new.body);
END;

CREATE TRIGGER IF NOT EXISTS search_items_ad AFTER DELETE ON search_items BEGIN
    INSERT INTO search_fts (search_fts, rowid, title, subtitle, body)
    VALUES ('delete', old.id, old.title, old.subtitle, old.body);
END;

CREATE TRIGGER IF NOT EXISTS search_items_au AFTER UPDATE ON search_items BEGIN
    INSERT INTO search_fts (search_fts, rowid, title, subtitle, body)
    VALUES ('delete', old.id, old.title, old.subtitle, old.body);
    INSERT INTO search_fts (rowid, title, subtitle, body)
    VALUES (new.id, new.title, new.subtitle, new.body);
END;

CREATE TABLE IF NOT EXISTS search_sources (
    user_id TEXT NOT NULL,
    source TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    indexed_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, source)
);
