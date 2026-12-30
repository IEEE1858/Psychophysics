const fs = require("node:fs");
const path = require("node:path");
const { scryptSync, randomBytes, timingSafeEqual } = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");

// DB lives next to the server by default; override with DB_PATH in production
// (e.g. a path under the deploy dir on atlas).
const DB_PATH = process.env.DB_PATH || path.join(__dirname, "data", "psychophysics.db");
const SCHEMA_PATH = path.join(__dirname, "schema.sql");

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new DatabaseSync(DB_PATH);
db.exec("PRAGMA journal_mode = WAL;");
db.exec("PRAGMA foreign_keys = ON;");
db.exec(fs.readFileSync(SCHEMA_PATH, "utf8"));

// Migration for databases created before completed_at existed. ALTER TABLE
// throws if the column is already present, which is the no-op we want.
try {
  db.exec("ALTER TABLE participants ADD COLUMN completed_at TEXT");
} catch {
  // column already exists
}

// Migration for databases created before the time-budget question existed.
try {
  db.exec("ALTER TABLE participants ADD COLUMN time_budget_minutes INTEGER");
} catch {
  // column already exists
}

// Migration for databases created before re-ranking (issue #23) existed.
try {
  db.exec("ALTER TABLE image_rankings ADD COLUMN re_ranked INTEGER NOT NULL DEFAULT 0");
} catch {
  // column already exists
}

// Migration for databases created before "highest quality" was renamed to
// "favorite" (issue #26). RENAME COLUMN preserves every existing value; on a
// fresh DB (where schema.sql already created favorite_level) and on a second
// boot after migrating, the column no longer exists and the ALTER throws,
// which is the no-op we want.
try {
  db.exec("ALTER TABLE image_rankings RENAME COLUMN highest_quality_level TO favorite_level");
} catch {
  // column already renamed (or never existed under the old name)
}

// Migration for databases created before optional participant accounts (issue
// #31). The accounts table is created by schema.sql above; this links existing
// participant rows to an account once they sign in.
try {
  db.exec("ALTER TABLE participants ADD COLUMN account_id INTEGER REFERENCES accounts(id)");
} catch {
  // column already exists
}

// Migration for databases created before idle-time tracking (issue #28).
try {
  db.exec("ALTER TABLE image_rankings ADD COLUMN idle_ms INTEGER");
} catch {
  // column already exists
}

// Migration for databases created before guest participants were identified by
// address rather than email.
try {
  db.exec("ALTER TABLE participants ADD COLUMN ip_address TEXT");
} catch {
  // column already exists
}

// Migration for databases created before zoom tracking (issue #33).
try {
  db.exec("ALTER TABLE image_rankings ADD COLUMN max_zoom_scale REAL");
} catch {
  // column already exists
}
try {
  db.exec("ALTER TABLE image_rankings ADD COLUMN max_zoom_pct REAL");
} catch {
  // column already exists
}

// Migrations for databases created before the contact opt-ins (issue #45).
// The address column started life as results_opt_in_email, before the same
// address came to serve the future-studies opt-in too; the rename is a no-op
// unless a database was created while that earlier name was in use.
try {
  db.exec("ALTER TABLE participants RENAME COLUMN results_opt_in_email TO contact_email");
} catch {
  // column already renamed (or never existed under the old name)
}
try {
  db.exec("ALTER TABLE participants ADD COLUMN contact_email TEXT");
} catch {
  // column already exists
}
try {
  db.exec("ALTER TABLE participants ADD COLUMN results_opt_in INTEGER NOT NULL DEFAULT 0");
} catch {
  // column already exists
}
try {
  db.exec("ALTER TABLE participants ADD COLUMN results_opt_in_at TEXT");
} catch {
  // column already exists
}
try {
  db.exec("ALTER TABLE participants ADD COLUMN future_studies_opt_in INTEGER NOT NULL DEFAULT 0");
} catch {
  // column already exists
}
try {
  db.exec("ALTER TABLE participants ADD COLUMN future_studies_opt_in_at TEXT");
} catch {
  // column already exists
}

const insertParticipantStmt = db.prepare(`
  INSERT INTO participants (
    account_id, age, gender, email, self_description, vision_status, vision_details,
    color_blind, country_of_origin, display_type, lighting, time_budget_minutes,
    user_agent, ip_address
  ) VALUES (
    :accountId, :age, :gender, :email, :selfDescription, :visionStatus, :visionDetails,
    :colorBlind, :countryOfOrigin, :displayType, :lighting, :timeBudgetMinutes,
    :userAgent, :ipAddress
  )
`);

// Upsert so a participant re-submitting the same image overwrites the prior row
// (e.g. if they navigate back and change a selection).
const upsertRankingStmt = db.prepare(`
  INSERT INTO image_rankings (
    participant_id, collection_id, image_id, max_level, furthest_visited_level,
    most_realistic_level, favorite_level, grading_ms, idle_ms, max_zoom_scale, max_zoom_pct
  ) VALUES (
    :participantId, :collectionId, :imageId, :maxLevel, :furthestVisitedLevel,
    :mostRealisticLevel, :favoriteLevel, :gradingMs, :idleMs, :maxZoomScale, :maxZoomPct
  )
  ON CONFLICT (participant_id, collection_id, image_id) DO UPDATE SET
    max_level = excluded.max_level,
    furthest_visited_level = excluded.furthest_visited_level,
    most_realistic_level = excluded.most_realistic_level,
    favorite_level = excluded.favorite_level,
    grading_ms = excluded.grading_ms,
    idle_ms = excluded.idle_ms,
    max_zoom_scale = excluded.max_zoom_scale,
    max_zoom_pct = excluded.max_zoom_pct,
    created_at = datetime('now')
`);

// Re-rank upsert (issue #23): the participant revisited an already-ranked image
// from the /rankings page and revised it. Unlike the normal upsert, the time
// they just spent is *added* to the existing grading time rather than replacing
// it, the row is flagged re_ranked, and furthest_visited_level only grows.
const reRankRankingStmt = db.prepare(`
  INSERT INTO image_rankings (
    participant_id, collection_id, image_id, max_level, furthest_visited_level,
    most_realistic_level, favorite_level, grading_ms, idle_ms, max_zoom_scale, max_zoom_pct, re_ranked
  ) VALUES (
    :participantId, :collectionId, :imageId, :maxLevel, :furthestVisitedLevel,
    :mostRealisticLevel, :favoriteLevel, :gradingMs, :idleMs, :maxZoomScale, :maxZoomPct, 1
  )
  ON CONFLICT (participant_id, collection_id, image_id) DO UPDATE SET
    max_level = excluded.max_level,
    furthest_visited_level = max(image_rankings.furthest_visited_level, excluded.furthest_visited_level),
    most_realistic_level = excluded.most_realistic_level,
    favorite_level = excluded.favorite_level,
    grading_ms = COALESCE(image_rankings.grading_ms, 0) + COALESCE(excluded.grading_ms, 0),
    idle_ms = COALESCE(image_rankings.idle_ms, 0) + COALESCE(excluded.idle_ms, 0),
    max_zoom_scale = max(COALESCE(image_rankings.max_zoom_scale, 0), COALESCE(excluded.max_zoom_scale, 0)),
    max_zoom_pct = max(COALESCE(image_rankings.max_zoom_pct, 0), COALESCE(excluded.max_zoom_pct, 0)),
    re_ranked = 1,
    created_at = datetime('now')
`);

function toIntOrNull(value) {
  return value != null && value !== "" && Number.isFinite(Number(value)) ? Number(value) : null;
}

// Blank means "no email": participants may skip the field entirely (#49).
function normalizeEmail(value) {
  const trimmed = value == null ? "" : String(value).trim();
  return trimmed === "" ? null : trimmed;
}

function createParticipant(demographics, userAgent, accountId = null, ipAddress = null) {
  const result = insertParticipantStmt.run({
    accountId: accountId == null ? null : Number(accountId),
    age: demographics.age != null && demographics.age !== "" ? Number(demographics.age) : null,
    gender: demographics.gender ?? null,
    email: normalizeEmail(demographics.email),
    selfDescription: demographics.selfDescription ?? null,
    visionStatus: demographics.visionStatus ?? null,
    visionDetails: demographics.visionDetails ?? null,
    colorBlind: demographics.colorBlind ?? null,
    countryOfOrigin: demographics.countryOfOrigin ?? null,
    displayType: demographics.displayType ?? null,
    lighting: demographics.lighting ?? null,
    timeBudgetMinutes: toIntOrNull(demographics.timeBudgetMinutes),
    userAgent: userAgent ?? null,
    ipAddress: ipAddress ?? null,
  });

  return Number(result.lastInsertRowid);
}

function saveParticipantTokenHash(participantId, tokenHash) {
  db.prepare("INSERT INTO participant_tokens (participant_id, token_hash) VALUES (?, ?)").run(
    Number(participantId),
    tokenHash
  );
}

// What decides who may act on a participant: the account that owns it (if any)
// and the hash of its token (if it has one). Null when there's no such row.
function getParticipantAccess(participantId) {
  return (
    db
      .prepare(
        `SELECT p.account_id, t.token_hash
         FROM participants p LEFT JOIN participant_tokens t ON t.participant_id = p.id
         WHERE p.id = ?`
      )
      .get(Number(participantId)) ?? null
  );
}

const updateParticipantStmt = db.prepare(`
  UPDATE participants SET
    age = :age, gender = :gender,
    email = CASE WHEN :keepEmail = 1 THEN email ELSE :email END,
    self_description = :selfDescription,
    vision_status = :visionStatus, vision_details = :visionDetails, color_blind = :colorBlind,
    country_of_origin = :countryOfOrigin, display_type = :displayType, lighting = :lighting,
    time_budget_minutes = :timeBudgetMinutes
  WHERE id = :id
`);

// Update an existing participant's demographics (the "edit demographics" flow).
// A missing email leaves the stored one alone, since a form prefilled from the
// server is never told it; an empty one clears it.
function updateParticipant(participantId, demographics) {
  updateParticipantStmt.run({
    id: Number(participantId),
    keepEmail: demographics.email === undefined ? 1 : 0,
    age: demographics.age != null && demographics.age !== "" ? Number(demographics.age) : null,
    gender: demographics.gender ?? null,
    email: normalizeEmail(demographics.email),
    selfDescription: demographics.selfDescription ?? null,
    visionStatus: demographics.visionStatus ?? null,
    visionDetails: demographics.visionDetails ?? null,
    colorBlind: demographics.colorBlind ?? null,
    countryOfOrigin: demographics.countryOfOrigin ?? null,
    displayType: demographics.displayType ?? null,
    lighting: demographics.lighting ?? null,
    timeBudgetMinutes: toIntOrNull(demographics.timeBudgetMinutes),
  });
}

// Mark a participant as having completed the study. Until this is set the row
// represents a partial submission.
function markParticipantComplete(participantId) {
  db.prepare("UPDATE participants SET completed_at = datetime('now') WHERE id = ?").run(
    Number(participantId)
  );
}

// Record (or withdraw) the participant's consent to be contacted about the
// study results and about future studies (issue #45). Withdrawing clears the
// matching timestamp, and dropping both clears the address too, so nothing
// lingers for someone who changed their mind. COALESCE keeps the original
// opt-in date when they only edit the address later.
const setContactPreferencesStmt = db.prepare(`
  UPDATE participants SET
    contact_email = :email,
    results_opt_in = :results,
    results_opt_in_at = CASE
      WHEN :results = 1 THEN COALESCE(results_opt_in_at, datetime('now')) ELSE NULL END,
    future_studies_opt_in = :futureStudies,
    future_studies_opt_in_at = CASE
      WHEN :futureStudies = 1 THEN COALESCE(future_studies_opt_in_at, datetime('now')) ELSE NULL END
  WHERE id = :id
`);

function setContactPreferences(participantId, { email, results, futureStudies }) {
  const anyOptIn = Boolean(results) || Boolean(futureStudies);
  const info = setContactPreferencesStmt.run({
    id: Number(participantId),
    results: results ? 1 : 0,
    futureStudies: futureStudies ? 1 : 0,
    email: anyOptIn && email ? String(email).trim() : null,
  });
  return info.changes > 0;
}

// Everyone who agreed to be contacted, optionally narrowed to one of the two
// consents. One row per address, not per participant row: a participant row is
// a session, one person may take the study more than once, and this list is for
// emailing people. `interest` is 'results', 'future' or 'all'.
const CONTACT_INTEREST_FILTERS = {
  results: "results_opt_in = 1",
  future: "future_studies_opt_in = 1",
  all: "(results_opt_in = 1 OR future_studies_opt_in = 1)",
};

function listContactInterest(interest = "all") {
  const filter = CONTACT_INTEREST_FILTERS[interest] ?? CONTACT_INTEREST_FILTERS.all;
  return db
    .prepare(
      `SELECT
         email,
         MAX(results_opt_in)        AS results_opt_in,
         MAX(future_studies_opt_in) AS future_studies_opt_in,
         COUNT(*)                   AS sessions,
         SUM(CASE WHEN completed_at IS NOT NULL THEN 1 ELSE 0 END) AS completed_sessions,
         MIN(opted_in_at)           AS first_opted_in_at,
         MAX(opted_in_at)           AS last_opted_in_at,
         GROUP_CONCAT(id)           AS participant_ids
       FROM (
         SELECT
           id, completed_at, results_opt_in, future_studies_opt_in,
           contact_email AS email,
           -- Earliest of the two consents on this row; the two-argument MIN is
           -- the scalar function, which returns NULL if either side is NULL.
           CASE
             WHEN results_opt_in_at IS NULL THEN future_studies_opt_in_at
             WHEN future_studies_opt_in_at IS NULL THEN results_opt_in_at
             ELSE MIN(results_opt_in_at, future_studies_opt_in_at)
           END AS opted_in_at
         FROM participants
         WHERE ${filter}
           AND contact_email IS NOT NULL
           AND TRIM(contact_email) <> ''
       )
       GROUP BY email COLLATE NOCASE
       ORDER BY MAX(opted_in_at) DESC`
    )
    .all();
}

function recordRanking(ranking) {
  const statement = ranking.reRank ? reRankRankingStmt : upsertRankingStmt;
  statement.run({
    participantId: Number(ranking.participantId),
    collectionId: String(ranking.collectionId),
    imageId: String(ranking.imageId),
    maxLevel: Number(ranking.maxLevel),
    furthestVisitedLevel: Number(ranking.furthestVisitedLevel),
    mostRealisticLevel: ranking.mostRealisticLevel == null ? null : Number(ranking.mostRealisticLevel),
    favoriteLevel: ranking.favoriteLevel == null ? null : Number(ranking.favoriteLevel),
    gradingMs: ranking.gradingMs == null ? null : Number(ranking.gradingMs),
    idleMs: ranking.idleMs == null ? null : Number(ranking.idleMs),
    maxZoomScale: ranking.maxZoomScale == null ? null : Number(ranking.maxZoomScale),
    maxZoomPct: ranking.maxZoomPct == null ? null : Number(ranking.maxZoomPct),
  });
}

// Typical time participants have spent grading a single image, across all recorded
// rankings. Used to size each new participant's image set to their time budget;
// ignores rows without a usable timing (NULL or <= 0). A median, because grading
// time runs on while a tab sits open: one image left up for days dragged the mean
// to 26 minutes, which cut new participants down to a single image.
function getMedianGradingMs() {
  const times = db
    .prepare("SELECT grading_ms FROM image_rankings WHERE grading_ms > 0 ORDER BY grading_ms")
    .all()
    .map((row) => Number(row.grading_ms));
  const middle = times.length / 2;
  return {
    medianMs: times.length
      ? (times[Math.ceil(middle) - 1] + times[Math.floor(middle)]) / 2
      : null,
    sampleCount: times.length,
  };
}

// Number of recorded rankings per collection, e.g. { hdr: 12, sharpness: 40 }.
// Used to start each participant on the least-ranked category so data collection
// stays balanced across categories (issue #38).
function getRankingCountsByCollection() {
  const rows = db
    .prepare("SELECT collection_id, COUNT(*) AS count FROM image_rankings GROUP BY collection_id")
    .all();
  const counts = {};
  for (const row of rows) {
    counts[row.collection_id] = Number(row.count);
  }
  return counts;
}

function getParticipantWithRankings(participantId) {
  const participant = db.prepare("SELECT * FROM participants WHERE id = ?").get(participantId);
  if (!participant) {
    return null;
  }

  const rankings = db
    .prepare("SELECT * FROM image_rankings WHERE participant_id = ? ORDER BY id")
    .all(participantId);

  return { participant, rankings };
}

function exportAll() {
  return {
    participants: db.prepare("SELECT * FROM participants ORDER BY id").all(),
    rankings: db.prepare("SELECT * FROM image_rankings ORDER BY id").all(),
  };
}

// One denormalized row per ranking, with the participant's demographics joined
// in — the convenient shape for analysis / CSV export.
function exportRankingsFlat() {
  return db
    .prepare(
      `SELECT
         r.id                AS ranking_id,
         p.id                AS participant_id,
         p.age, p.gender, p.email, p.self_description, p.vision_status,
         p.vision_details, p.color_blind, p.country_of_origin, p.display_type,
         p.lighting, p.time_budget_minutes,
         r.collection_id, r.image_id, r.max_level, r.furthest_visited_level,
         r.most_realistic_level, r.favorite_level, r.grading_ms, r.idle_ms,
         r.max_zoom_scale, r.max_zoom_pct, r.re_ranked,
         r.created_at        AS ranked_at,
         p.created_at        AS participant_created_at,
         p.user_agent
       FROM image_rankings r
       JOIN participants p ON p.id = r.participant_id
       ORDER BY r.id`
    )
    .all();
}

// --- Admin auth -----------------------------------------------------------

function hashPassword(password, salt = randomBytes(16).toString("hex")) {
  const hash = scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  const [salt, hashHex] = String(stored).split(":");
  if (!salt || !hashHex) {
    return false;
  }
  const expected = Buffer.from(hashHex, "hex");
  const actual = scryptSync(password, salt, expected.length);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function adminUserExists(username) {
  return Boolean(db.prepare("SELECT id FROM admin_users WHERE username = ?").get(username));
}

function createAdminUser(username, password) {
  db.prepare("INSERT INTO admin_users (username, password_hash) VALUES (?, ?)").run(
    username,
    hashPassword(password)
  );
}

// Idempotently create an admin account (no-op if the username already exists).
function ensureAdminUser(username, password) {
  if (!adminUserExists(username)) {
    createAdminUser(username, password);
  }
}

function listAdminUsers() {
  return db.prepare("SELECT id, username, created_at FROM admin_users ORDER BY username").all();
}

// Change an existing admin's password. Returns true if a row was updated.
function updateAdminPassword(username, newPassword) {
  const info = db
    .prepare("UPDATE admin_users SET password_hash = ? WHERE username = ?")
    .run(hashPassword(newPassword), username);
  return info.changes > 0;
}

function verifyAdmin(username, password) {
  if (!username || !password) {
    return false;
  }
  const row = db.prepare("SELECT password_hash FROM admin_users WHERE username = ?").get(username);
  if (!row) {
    return false;
  }
  return verifyPassword(password, row.password_hash);
}

// Seed an admin account from env vars on startup (no credentials in source).
// Set ADMIN_SEED_USERNAME and ADMIN_SEED_PASSWORD (e.g. via server/.env in dev,
// or the process environment in production). Idempotent — safe to leave set.
if (process.env.ADMIN_SEED_USERNAME && process.env.ADMIN_SEED_PASSWORD) {
  ensureAdminUser(process.env.ADMIN_SEED_USERNAME, process.env.ADMIN_SEED_PASSWORD);
}

// --- Participant accounts (issue #31) ---------------------------------------

// Row shape returned to callers; never includes password_hash.
function publicAccount(row) {
  if (!row) {
    return null;
  }
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name ?? null,
    hasPassword: Boolean(row.password_hash),
    hasGoogle: Boolean(row.google_sub),
  };
}

function getAccountById(id) {
  return db.prepare("SELECT * FROM accounts WHERE id = ?").get(Number(id)) ?? null;
}

function getAccountByEmail(email) {
  if (!email) {
    return null;
  }
  return db.prepare("SELECT * FROM accounts WHERE email = ? COLLATE NOCASE").get(String(email)) ?? null;
}

function getAccountByGoogleSub(sub) {
  if (!sub) {
    return null;
  }
  return db.prepare("SELECT * FROM accounts WHERE google_sub = ?").get(String(sub)) ?? null;
}

// Create an account. `password` is optional (Google-only accounts have none);
// `googleSub` is optional (password-only accounts have none). Returns the new
// account id.
function createAccount({ email, password = null, googleSub = null, displayName = null }) {
  const result = db
    .prepare(
      "INSERT INTO accounts (email, password_hash, google_sub, display_name) VALUES (?, ?, ?, ?)"
    )
    .run(
      String(email),
      password ? hashPassword(password) : null,
      googleSub ? String(googleSub) : null,
      displayName ?? null
    );
  return Number(result.lastInsertRowid);
}

// Verify an email+password login. Returns the account row on success, else null.
function verifyAccountPassword(email, password) {
  if (!email || !password) {
    return null;
  }
  const account = getAccountByEmail(email);
  if (!account || !account.password_hash || !verifyPassword(password, account.password_hash)) {
    return null;
  }
  return account;
}

// Link a Google identity to an existing (password) account, so a participant
// who signed up with a password can later sign in with Google on the same email.
function attachGoogleToAccount(accountId, googleSub) {
  db.prepare("UPDATE accounts SET google_sub = ? WHERE id = ? AND google_sub IS NULL").run(
    String(googleSub),
    Number(accountId)
  );
}

// Adopt every anonymous (unlinked) participant row whose email matches the
// account's, keying prior anonymous progress to the account (issue #31).
function linkParticipantsByEmail(accountId, email) {
  if (!email) {
    return;
  }
  db.prepare(
    "UPDATE participants SET account_id = ? WHERE account_id IS NULL AND email = ? COLLATE NOCASE"
  ).run(Number(accountId), String(email));
}

// Link one specific participant row to an account (the "I'm mid-study and just
// signed in" case). No-op if it already belongs to a different account.
function setParticipantAccount(participantId, accountId) {
  db.prepare(
    "UPDATE participants SET account_id = ? WHERE id = ? AND (account_id IS NULL OR account_id = ?)"
  ).run(Number(accountId), Number(participantId), Number(accountId));
}

// The participant row an account should resume into: prefer an unfinished
// session, otherwise the most recently active one. Returns the id or null.
function getLatestParticipantForAccount(accountId) {
  const row = db
    .prepare(
      `SELECT id FROM participants
       WHERE account_id = ?
       ORDER BY (completed_at IS NULL) DESC, created_at DESC, id DESC
       LIMIT 1`
    )
    .get(Number(accountId));
  return row ? Number(row.id) : null;
}

// --- Admin reporting --------------------------------------------------------

// One row per participant with the aggregates the admin dashboard needs.
// AVG(...) ignores NULLs, so unanswered selections don't skew the averages.
function listSubmissions() {
  return db
    .prepare(
      `SELECT
         p.id,
         p.email,
         p.ip_address,
         p.created_at AS started_at,
         p.completed_at,
         COALESCE(SUM(r.grading_ms), 0) AS total_test_time_ms,
         SUM(CASE WHEN r.collection_id = 'hdr' THEN 1 ELSE 0 END) AS hdr_count,
         SUM(CASE WHEN r.collection_id = 'sharpness' THEN 1 ELSE 0 END) AS sharpness_count,
         AVG(CASE WHEN r.collection_id = 'hdr' THEN r.favorite_level END) AS hdr_favorite_avg,
         AVG(CASE WHEN r.collection_id = 'hdr' THEN r.most_realistic_level END) AS hdr_realism_avg,
         AVG(CASE WHEN r.collection_id = 'sharpness' THEN r.favorite_level END) AS sharpness_favorite_avg,
         AVG(CASE WHEN r.collection_id = 'sharpness' THEN r.most_realistic_level END) AS sharpness_realism_avg
       FROM participants p
       LEFT JOIN image_rankings r ON r.participant_id = p.id
       GROUP BY p.id
       ORDER BY p.created_at DESC, p.id DESC`
    )
    .all();
}

// Raw rows for the analytics dashboard (issue #24). Aggregation/normalization
// happens in the route layer (server/stats.js) — study datasets are small, so
// computing in JS keeps the SQL simple and the stats logic in one place.
// Joined with the participant's demographics so the dashboard can filter and
// group (e.g. expert vs. layperson) without a second round trip.
function getRankingRowsForStats() {
  return db
    .prepare(
      `SELECT r.collection_id, r.image_id, r.max_level, r.most_realistic_level, r.favorite_level,
              r.participant_id, r.grading_ms,
              p.age, p.gender, p.self_description, p.vision_status, p.country_of_origin,
              p.display_type, p.lighting, p.color_blind
       FROM image_rankings r
       JOIN participants p ON p.id = r.participant_id`
    )
    .all();
}

// Total participants and how many have finished (completed_at set).
function getParticipantCounts() {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN completed_at IS NOT NULL THEN 1 ELSE 0 END) AS completed
       FROM participants`
    )
    .get();
  return { total: Number(row?.total ?? 0), completed: Number(row?.completed ?? 0) };
}

// Every ranking recorded for one image, with the participant's email joined in.
// Backs the shareable per-image detail page (/admin/images/:collection/:image).
function getImageRankingDetail(collectionId, imageId) {
  return db
    .prepare(
      `SELECT r.id, r.participant_id, p.email, p.age, p.ip_address, p.self_description,
              r.max_level, r.furthest_visited_level,
              r.most_realistic_level, r.favorite_level,
              r.grading_ms, r.idle_ms, r.max_zoom_scale, r.max_zoom_pct, r.re_ranked, r.created_at
       FROM image_rankings r
       JOIN participants p ON p.id = r.participant_id
       WHERE r.collection_id = ? AND r.image_id = ?
       ORDER BY r.created_at`
    )
    .all(String(collectionId), String(imageId));
}

function getSubmissionDetail(participantId) {
  const participant = db.prepare("SELECT * FROM participants WHERE id = ?").get(participantId);
  if (!participant) {
    return null;
  }
  const rankings = db
    .prepare(
      "SELECT * FROM image_rankings WHERE participant_id = ? ORDER BY collection_id, image_id"
    )
    .all(participantId);
  return { participant, rankings };
}

module.exports = {
  db,
  DB_PATH,
  verifyAdmin,
  adminUserExists,
  createAdminUser,
  listAdminUsers,
  updateAdminPassword,
  publicAccount,
  getAccountById,
  getAccountByEmail,
  getAccountByGoogleSub,
  createAccount,
  verifyAccountPassword,
  attachGoogleToAccount,
  linkParticipantsByEmail,
  setParticipantAccount,
  getLatestParticipantForAccount,
  listSubmissions,
  getSubmissionDetail,
  getRankingRowsForStats,
  getParticipantCounts,
  getImageRankingDetail,
  createParticipant,
  updateParticipant,
  markParticipantComplete,
  setContactPreferences,
  listContactInterest,
  saveParticipantTokenHash,
  getParticipantAccess,
  recordRanking,
  getParticipantWithRankings,
  getMedianGradingMs,
  getRankingCountsByCollection,
  exportAll,
  exportRankingsFlat,
};
