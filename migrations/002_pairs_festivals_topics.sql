-- 002: combo (pair) posts, festival calendar posts, topic/blog posts, manual topic posts.

ALTER TABLE drafts ADD COLUMN post_type TEXT NOT NULL DEFAULT 'single'; -- single | combo | festival | topic
ALTER TABLE drafts ADD COLUMN extra_item_ids TEXT NOT NULL DEFAULT '[]';
ALTER TABLE drafts ADD COLUMN festival_key TEXT;
ALTER TABLE drafts ADD COLUMN title TEXT;

ALTER TABLE rotation_cycles ADD COLUMN mode TEXT NOT NULL DEFAULT 'single'; -- single | combo
ALTER TABLE reservations ADD COLUMN extra_item_ids TEXT NOT NULL DEFAULT '[]';

ALTER TABLE items ADD COLUMN manual_only INTEGER NOT NULL DEFAULT 0; -- user-created topic posts: never in rotation

-- Cached public holiday / festival calendars (Google public holiday ICS feeds).
CREATE TABLE festivals (
  id INTEGER PRIMARY KEY,
  calendar TEXT NOT NULL,          -- e.g. en.indian
  date TEXT NOT NULL,              -- YYYY-MM-DD
  name TEXT NOT NULL,
  kind TEXT NOT NULL,              -- public | observance
  tentative INTEGER NOT NULL DEFAULT 0,
  fetched_at TEXT NOT NULL,
  UNIQUE (calendar, date, name)
);
CREATE TABLE festival_fetches (
  calendar TEXT PRIMARY KEY,
  fetched_at TEXT NOT NULL,
  status TEXT NOT NULL,
  error TEXT
);
CREATE INDEX idx_festivals_date ON festivals(calendar, date);
CREATE INDEX idx_drafts_festival ON drafts(brand_id, festival_key);
