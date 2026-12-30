-- SQLite schema for the imagerank psychophysics study.
-- Loosely based on webapp/schema.sql (PostgreSQL), adapted to imagerank's model:
-- participants do not give a 1-5 rating; instead they pick the *processing level*
-- they judge favorite and most realistic for each image.

PRAGMA foreign_keys = ON;

-- Optional participant accounts (issue #31). Sign-in is optional; anonymous
-- participation still works. An account is keyed to a unique email and can own
-- one or more participant rows, which is how a participant who took the study
-- anonymously and later creates an account with the same email has their prior
-- progress adopted. Passwords are stored as a salted scrypt hash, same format
-- as admin_users; google_sub is Google's stable per-user id for OAuth sign-in.
CREATE TABLE IF NOT EXISTS accounts (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT,                                 -- NULL for Google-only accounts
  google_sub    TEXT UNIQUE,                          -- NULL for password-only accounts
  display_name  TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

-- One row per participant, capturing the demographics questionnaire.
CREATE TABLE IF NOT EXISTS participants (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id         INTEGER REFERENCES accounts(id), -- NULL for anonymous participants (issue #31)
  age                INTEGER,
  gender             TEXT,
  email              TEXT,
  self_description   TEXT,
  vision_status      TEXT,
  vision_details     TEXT,
  color_blind        TEXT,
  country_of_origin  TEXT,
  display_type       TEXT,
  lighting           TEXT,
  time_budget_minutes INTEGER,                          -- how long the participant said they could spend
  user_agent         TEXT,
  -- How a guest participant is identified (no email, so no account). Note this is
  -- personal data in most jurisdictions, and it is a weak identifier: NAT and mobile
  -- carriers put many people behind one address, so it groups rather than identifies.
  ip_address         TEXT,
  created_at         TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at       TEXT,                             -- NULL until the study is finished (partial otherwise)
  -- Consent to be contacted (issue #45): about the results of this study, and
  -- about taking part in future ones. The address is kept separately from the
  -- demographics email because these are distinct, revocable permissions, and
  -- the participant may want to be reached at a different address. One address
  -- serves both; each opt-in carries its own timestamp and is cleared on
  -- withdrawal.
  contact_email            TEXT,
  results_opt_in           INTEGER NOT NULL DEFAULT 0,
  results_opt_in_at        TEXT,
  future_studies_opt_in    INTEGER NOT NULL DEFAULT 0,
  future_studies_opt_in_at TEXT
);

-- Proof that a browser owns a participant row: the hash of a random token handed
-- out once, when the participant is created. Kept out of the participants table so
-- it never rides along in exports. Participants from before this table existed have
-- no row here and are reachable only through the account that owns them.
CREATE TABLE IF NOT EXISTS participant_tokens (
  participant_id INTEGER PRIMARY KEY REFERENCES participants(id) ON DELETE CASCADE,
  token_hash     TEXT NOT NULL
);

-- One row per image a participant graded.
CREATE TABLE IF NOT EXISTS image_rankings (
  id                      INTEGER PRIMARY KEY AUTOINCREMENT,
  participant_id          INTEGER NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
  collection_id           TEXT NOT NULL,                 -- 'hdr' | 'sharpness'
  image_id                TEXT NOT NULL,
  max_level               INTEGER NOT NULL,              -- highest processing level available
  furthest_visited_level  INTEGER NOT NULL,              -- how far into processing they browsed
  most_realistic_level    INTEGER,                       -- chosen level (nullable if skipped)
  favorite_level          INTEGER,                       -- chosen level (nullable if skipped)
  grading_ms              INTEGER,                        -- time spent grading this image (incl. any re-ranking)
  idle_ms                 INTEGER,                        -- portion of grading_ms the participant was inactive (issue #28)
  max_zoom_scale          REAL,                           -- peak zoom multiplier reached (issue #33)
  max_zoom_pct            REAL,                           -- peak on-screen image width as % of browser width (issue #33)
  re_ranked               INTEGER NOT NULL DEFAULT 0,     -- 1 if revisited and revised from the /rankings page
  created_at              TEXT NOT NULL DEFAULT (datetime('now')),
  -- A participant grades each image at most once per collection.
  UNIQUE (participant_id, collection_id, image_id)
);

CREATE INDEX IF NOT EXISTS idx_rankings_participant ON image_rankings(participant_id);
CREATE INDEX IF NOT EXISTS idx_rankings_image ON image_rankings(collection_id, image_id);

-- Admin accounts for the /admin dashboard. Passwords are stored as a salted
-- scrypt hash ("<saltHex>:<hashHex>"), never in plaintext.
CREATE TABLE IF NOT EXISTS admin_users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
