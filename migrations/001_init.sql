-- 001: core schema. All timestamps are ISO-8601 UTC strings unless named *_local.

CREATE TABLE users (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,               -- sha256 of the cookie token
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE brands (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  is_demo INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'setup',   -- setup | active | paused
  profile TEXT NOT NULL DEFAULT '{}',     -- brand & campaign fields (json)
  prefs TEXT NOT NULL DEFAULT '{}',       -- editorial preferences (json)
  options TEXT NOT NULL DEFAULT '{}',     -- feature switches (json)
  x_handle TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE user_brands (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  brand_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'editor',    -- editor | reviewer | viewer
  PRIMARY KEY (user_id, brand_id)
);

CREATE TABLE brand_secrets (
  brand_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,                     -- chat_webhook | x_bearer | drive_api_key
  ciphertext TEXT NOT NULL,
  hint TEXT,                              -- masked display hint, never the secret
  updated_at TEXT NOT NULL,
  PRIMARY KEY (brand_id, kind)
);

CREATE TABLE sources (
  id INTEGER PRIMARY KEY,
  brand_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,           -- website | page | sitemap | brochure | approved_copy | spec | certification | case_study | pricing | asset_note | guidelines
  title TEXT,
  url TEXT,
  file_path TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  discovered INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'new',   -- new | fetched | error | disabled
  error TEXT,
  valid_until TEXT,                     -- e.g. pricing validity
  notes TEXT,
  created_at TEXT NOT NULL
);

-- Immutable raw inputs: every fetch/upload of a source is a new version.
CREATE TABLE source_versions (
  id INTEGER PRIMARY KEY,
  source_id INTEGER NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  fetched_at TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  text TEXT NOT NULL,
  raw_path TEXT,
  meta TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE items (
  id INTEGER PRIMARY KEY,
  brand_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  ext_id TEXT NOT NULL,                  -- canonical product/service ID
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'product',  -- product | service
  aliases TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'proposed', -- proposed | approved | disabled
  page_url TEXT,
  audience TEXT,
  features TEXT NOT NULL DEFAULT '[]',
  tags TEXT NOT NULL DEFAULT '[]',       -- context relevance tags (e.g. rain, heat, winter)
  position INTEGER NOT NULL DEFAULT 0,   -- catalog order for rotation
  priority INTEGER NOT NULL DEFAULT 0,
  excluded INTEGER NOT NULL DEFAULT 0,
  regulated INTEGER NOT NULL DEFAULT 0,
  source_id INTEGER REFERENCES sources(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (brand_id, ext_id)
);

CREATE TABLE assets (
  id INTEGER PRIMARY KEY,
  brand_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,                     -- image | video | logo | document
  variant TEXT,                           -- logo: primary | light | dark
  filename TEXT NOT NULL,
  stored_path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  dhash TEXT,
  mime TEXT NOT NULL,
  width INTEGER, height INTEGER,
  duration REAL, has_audio INTEGER, has_speech INTEGER NOT NULL DEFAULT 0,
  transcript_path TEXT,
  origin TEXT NOT NULL,                   -- upload | mount | url | drive | fixture | site
  origin_ref TEXT,
  commercial_ok INTEGER NOT NULL DEFAULT 0,
  audio_authorized INTEGER NOT NULL DEFAULT 0,
  restricted INTEGER NOT NULL DEFAULT 0,
  restriction_note TEXT,
  contains_people INTEGER NOT NULL DEFAULT 0,
  release_on_file INTEGER NOT NULL DEFAULT 0,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'active',  -- active | rejected | broken
  probe TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  UNIQUE (brand_id, sha256)
);

CREATE TABLE item_assets (
  item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  asset_id INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  match_status TEXT NOT NULL DEFAULT 'suggested', -- suggested | confirmed | rejected
  match_reason TEXT,
  confirmed_by INTEGER REFERENCES users(id),
  confirmed_at TEXT,
  PRIMARY KEY (item_id, asset_id)
);

CREATE TABLE evidence (
  id INTEGER PRIMARY KEY,
  brand_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  item_id INTEGER REFERENCES items(id) ON DELETE CASCADE, -- NULL = brand/category level
  claim TEXT NOT NULL,
  claim_type TEXT NOT NULL DEFAULT 'feature', -- feature | spec | certification | rating | protection_limit | medical | quantified_outcome | guarantee | pricing | general | case_study
  risk TEXT NOT NULL DEFAULT 'low',            -- low | high
  scope TEXT NOT NULL DEFAULT 'model',         -- model | category | brand
  model_ref TEXT,                              -- exact model/service named by the source
  excerpt TEXT NOT NULL,
  source_id INTEGER REFERENCES sources(id) ON DELETE SET NULL,
  source_version_id INTEGER REFERENCES source_versions(id) ON DELETE SET NULL,
  source_ref TEXT,                             -- URL or file#page
  status TEXT NOT NULL DEFAULT 'pending',      -- pending | approved | rejected | conflict | stale
  status_note TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  supersedes_id INTEGER REFERENCES evidence(id),
  fetched_at TEXT,
  approved_at TEXT,
  approved_by INTEGER REFERENCES users(id),
  valid_until TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE stylesheets (
  id INTEGER PRIMARY KEY,
  brand_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  data TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'proposed', -- proposed | approved | superseded
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL,
  UNIQUE (brand_id, version)
);

CREATE TABLE history_posts (
  id INTEGER PRIMARY KEY,
  brand_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  post_id TEXT NOT NULL,
  text TEXT NOT NULL DEFAULT '',
  url TEXT,
  posted_at TEXT,
  source TEXT NOT NULL,          -- api | csv | json | manual | published_draft | fixture
  draft_id INTEGER,
  item_id INTEGER,
  angle TEXT,
  media_hashes TEXT NOT NULL DEFAULT '[]',
  metrics TEXT NOT NULL DEFAULT '{}',  -- missing keys = unknown, never zero
  imported_at TEXT NOT NULL,
  UNIQUE (brand_id, post_id)
);

CREATE TABLE history_syncs (
  id INTEGER PRIMARY KEY,
  brand_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL,          -- ok | partial | rate_limited | error | skipped
  posts_added INTEGER NOT NULL DEFAULT 0,
  coverage_start TEXT,
  coverage_end TEXT,
  error TEXT
);

CREATE TABLE context_signals (
  id INTEGER PRIMARY KEY,
  brand_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  market TEXT NOT NULL,
  kind TEXT NOT NULL,          -- weather | holiday | event | news | season | incident
  title TEXT NOT NULL,
  detail TEXT,
  tags TEXT NOT NULL DEFAULT '[]',
  source_name TEXT,
  source_url TEXT,
  observed_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  verified INTEGER NOT NULL DEFAULT 0,
  sensitive INTEGER NOT NULL DEFAULT 0,  -- sensitive local incident: pause promotional treatment
  provider TEXT NOT NULL DEFAULT 'manual',
  created_at TEXT NOT NULL
);

CREATE TABLE schedules (
  id INTEGER PRIMARY KEY,
  brand_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  interval_days INTEGER NOT NULL CHECK (interval_days >= 1),
  local_time TEXT NOT NULL,       -- HH:MM
  timezone TEXT NOT NULL,
  start_date TEXT NOT NULL,       -- YYYY-MM-DD local
  created_at TEXT NOT NULL,
  UNIQUE (brand_id, version)
);

CREATE TABLE jobs (
  id INTEGER PRIMARY KEY,
  brand_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,              -- scheduled | manual | test | regenerate
  schedule_version INTEGER,
  slot_key TEXT,                   -- local date of the slot for scheduled jobs
  slot_utc TEXT,
  payload TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending', -- pending | running | done | failed | missed | cancelled
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_owner TEXT,
  lease_expires_at TEXT,
  not_before TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT
);
CREATE UNIQUE INDEX jobs_slot_unique ON jobs(brand_id, schedule_version, slot_key) WHERE kind = 'scheduled';

CREATE TABLE runs (
  id INTEGER PRIMARY KEY,
  brand_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  job_id INTEGER REFERENCES jobs(id) ON DELETE SET NULL,
  kind TEXT NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL,            -- Scheduled | Researching | Rendering | Needs review | Ready | Blocked | Failed | Published manually
  item_id INTEGER,
  draft_id INTEGER,
  planner TEXT,
  summary TEXT,
  error TEXT,
  usage TEXT NOT NULL DEFAULT '{}',
  started_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE TABLE run_events (
  id INTEGER PRIMARY KEY,
  run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  ts TEXT NOT NULL,
  level TEXT NOT NULL,
  message TEXT NOT NULL,
  data TEXT
);

CREATE TABLE drafts (
  id INTEGER PRIMARY KEY,
  brand_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  job_id INTEGER REFERENCES jobs(id) ON DELETE SET NULL,
  run_id INTEGER,
  kind TEXT NOT NULL,              -- scheduled | manual | test
  slot_key TEXT,
  item_id INTEGER REFERENCES items(id) ON DELETE SET NULL,
  status TEXT NOT NULL,            -- Needs review | Ready | Rejected | Published manually | Expired
  current_rev INTEGER NOT NULL DEFAULT 1,
  angle TEXT,
  format TEXT,                     -- image | video | gif
  history_check_needed INTEGER NOT NULL DEFAULT 0,
  counts_for_rotation INTEGER NOT NULL DEFAULT 0,
  approved_by INTEGER REFERENCES users(id),
  approved_at TEXT,
  rejected_by INTEGER REFERENCES users(id),
  rejected_at TEXT,
  published_url TEXT,
  published_at TEXT,
  published_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
-- A scheduled job can produce at most one draft.
CREATE UNIQUE INDEX drafts_one_per_scheduled_job ON drafts(job_id) WHERE kind = 'scheduled';

CREATE TABLE draft_revisions (
  id INTEGER PRIMARY KEY,
  draft_id INTEGER NOT NULL REFERENCES drafts(id) ON DELETE CASCADE,
  rev INTEGER NOT NULL,
  caption TEXT NOT NULL,
  first_reply TEXT,
  skip_reply INTEGER NOT NULL DEFAULT 0,
  alt_text TEXT,
  headline TEXT,
  cta_url TEXT,
  plan TEXT NOT NULL DEFAULT '{}',
  media TEXT NOT NULL DEFAULT '{}',
  checks TEXT NOT NULL DEFAULT '{}',
  review TEXT NOT NULL DEFAULT '{}',
  reason TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL,
  UNIQUE (draft_id, rev)
);

CREATE TABLE rotation_cycles (
  brand_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  cycle INTEGER NOT NULL,
  started_at TEXT NOT NULL,
  PRIMARY KEY (brand_id, cycle)
);

CREATE TABLE rotation_coverage (
  brand_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  cycle INTEGER NOT NULL,
  item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  draft_id INTEGER NOT NULL,
  covered_at TEXT NOT NULL,
  exception_reason TEXT,
  PRIMARY KEY (brand_id, cycle, item_id)
);

CREATE TABLE reservations (
  id INTEGER PRIMARY KEY,
  brand_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  draft_id INTEGER NOT NULL,
  cycle INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', -- pending | consumed | released
  reason TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE notifications (
  id INTEGER PRIMARY KEY,
  brand_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  draft_id INTEGER,
  run_id INTEGER,
  rev INTEGER,
  kind TEXT NOT NULL,                 -- ready | failure | test
  dedupe_key TEXT NOT NULL UNIQUE,    -- e.g. ready:draft:dest  (one Ready notification per package)
  destination_hash TEXT NOT NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', -- pending | sending | sent | failed | uncertain
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  last_error TEXT,
  requested_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL,
  sent_at TEXT
);

CREATE TABLE policy_rules (
  id INTEGER PRIMARY KEY,
  version TEXT NOT NULL UNIQUE,
  data TEXT NOT NULL,
  last_reviewed TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY,
  ts TEXT NOT NULL,
  user_id INTEGER,
  brand_id INTEGER,
  action TEXT NOT NULL,
  target TEXT,
  detail TEXT
);

CREATE INDEX idx_items_brand ON items(brand_id, position);
CREATE INDEX idx_evidence_item ON evidence(brand_id, item_id, status);
CREATE INDEX idx_history_brand ON history_posts(brand_id, posted_at);
CREATE INDEX idx_drafts_brand ON drafts(brand_id, status, created_at);
CREATE INDEX idx_jobs_status ON jobs(status, not_before);
CREATE INDEX idx_runs_brand ON runs(brand_id, started_at);
CREATE INDEX idx_notifications_status ON notifications(status, next_attempt_at);
CREATE INDEX idx_reservations ON reservations(brand_id, status);
