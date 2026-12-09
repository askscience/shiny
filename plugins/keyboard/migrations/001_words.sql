-- Words the keyboard learned from this user's typing, per layout language.
-- Only words the user committed (a space or a picked suggestion) outside
-- password fields; they raise the word in the suggestion strip.

CREATE TABLE IF NOT EXISTS keyboard_words (
    user_id TEXT NOT NULL,
    lang TEXT NOT NULL,
    word TEXT NOT NULL,
    uses INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (user_id, lang, word)
);
