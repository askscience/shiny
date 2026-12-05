-- Pictures placed on slides are stored with the deck (one row per picture,
-- referenced from a slide element as `media:<id>`), so the slides JSON stays
-- small and the deck list never has to read it.

CREATE TABLE IF NOT EXISTS presentation_media (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    deck_id TEXT NOT NULL,
    mime TEXT NOT NULL,
    width INTEGER NOT NULL DEFAULT 0,
    height INTEGER NOT NULL DEFAULT 0,
    name TEXT NOT NULL DEFAULT '',
    bytes BLOB NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_presentation_media_deck ON presentation_media(deck_id);

-- List metadata: the slide count and the first slide (without its notes),
-- which the deck menu draws as a thumbnail. Kept current by triggers, so
-- every writer (routes, AI tools, older code) maintains it.
ALTER TABLE presentations ADD COLUMN slide_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE presentations ADD COLUMN cover TEXT NOT NULL DEFAULT '';

UPDATE presentations SET
    slide_count = CASE WHEN json_valid(slides) AND json_type(slides) = 'array' THEN json_array_length(slides) ELSE 0 END,
    cover = CASE WHEN json_valid(slides) AND json_type(slides) = 'array' AND json_array_length(slides) > 0
                 THEN json_remove(json_extract(slides, '$[0]'), '$.notes') ELSE '' END;

CREATE TRIGGER IF NOT EXISTS presentations_meta_insert AFTER INSERT ON presentations
BEGIN
    UPDATE presentations SET
        slide_count = CASE WHEN json_valid(NEW.slides) AND json_type(NEW.slides) = 'array' THEN json_array_length(NEW.slides) ELSE 0 END,
        cover = CASE WHEN json_valid(NEW.slides) AND json_type(NEW.slides) = 'array' AND json_array_length(NEW.slides) > 0
                     THEN json_remove(json_extract(NEW.slides, '$[0]'), '$.notes') ELSE '' END
    WHERE id = NEW.id;
END;

CREATE TRIGGER IF NOT EXISTS presentations_meta_update AFTER UPDATE OF slides ON presentations
BEGIN
    UPDATE presentations SET
        slide_count = CASE WHEN json_valid(NEW.slides) AND json_type(NEW.slides) = 'array' THEN json_array_length(NEW.slides) ELSE 0 END,
        cover = CASE WHEN json_valid(NEW.slides) AND json_type(NEW.slides) = 'array' AND json_array_length(NEW.slides) > 0
                     THEN json_remove(json_extract(NEW.slides, '$[0]'), '$.notes') ELSE '' END
    WHERE id = NEW.id;
END;

-- A deleted deck takes its pictures along, unless another deck of the same
-- user still shows one (a slide copied between decks).
CREATE TRIGGER IF NOT EXISTS presentations_media_cleanup AFTER DELETE ON presentations
BEGIN
    DELETE FROM presentation_media
    WHERE deck_id = OLD.id
      AND NOT EXISTS (
          SELECT 1 FROM presentations p
          WHERE p.user_id = OLD.user_id AND instr(p.slides, 'media:' || presentation_media.id) > 0
      );
END;
