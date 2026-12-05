-- Per-user Terminal display settings: the font size (Ctrl +/-/0) and the
-- colour palette ("theme" follows the desktop theme's tokens).
--
-- Keyed on the account id with no foreign key: a convenience table, read and
-- written best-effort. Idempotent (PLUGINS.md §17).

CREATE TABLE IF NOT EXISTS terminal_settings (
    user_id    TEXT PRIMARY KEY,
    font_size  INTEGER NOT NULL DEFAULT 13,
    palette    TEXT NOT NULL DEFAULT 'theme',
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
