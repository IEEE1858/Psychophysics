const { S3Client, ListObjectsV2Command } = require("@aws-sdk/client-s3");
const cors = require("cors");
const express = require("express");
const {
  createParticipant,
  updateParticipant,
  markParticipantComplete,
  setContactPreferences,
  listContactInterest,
  saveParticipantTokenHash,
  getParticipantAccess,
  recordRanking,
  getParticipantWithRankings,
  getAverageGradingMs,
  getRankingCountsByCollection,
  exportAll,
  exportRankingsFlat,
  verifyAdmin,
  adminUserExists,
  createAdminUser,
  listAdminUsers,
  updateAdminPassword,
  listSubmissions,
  getSubmissionDetail,
  getRankingRowsForStats,
  getParticipantCounts,
  getImageRankingDetail,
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
} = require("./db");
const { createLimiter, createSignInGuard, addressKey, tooManyAttempts } = require("./rateLimit");
const {
  signToken,
  accountIdFromRequest,
  createParticipantToken,
  hashParticipantToken,
  participantTokenMatches,
  optionalAuth,
  requireAuth,
  googleConfigured,
  signOAuthState,
  verifyOAuthState,
  buildGoogleAuthUrl,
  exchangeCodeForProfile,
} = require("./auth");
const { summarize, welchPValue, holmAdjust, bestTrend } = require("./stats");

const app = express();

// In production Apache terminates TLS and reverse-proxies to us on 127.0.0.1, so the
// socket address is always the loopback. Trusting the loopback hop makes req.ip read
// the client address from X-Forwarded-For, which Apache's mod_proxy sets. Only the
// loopback is trusted: a wider setting would let a client forge its own address by
// sending the header itself.
app.set("trust proxy", "loopback");
const PORT = Number(process.env.PORT || 5001);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CACHE_TTL_MS = 5 * 60 * 1000;
const S3_REGION = "us-east-1";
const S3_BUCKET = "psychophysics-images";
const S3_PUBLIC_BASE_URL = "https://psychophysics-images.s3.us-east-1.amazonaws.com";

const s3 = new S3Client({
  region: S3_REGION,
});

const COLLECTIONS = [
  {
    id: "sharpness",
    label: "Sharpness",
    prefix: "images/sharpness_final/full_res_jpg/",
    publicBaseUrl: `${S3_PUBLIC_BASE_URL}/images/sharpness_final/full_res_jpg`,
    parser: parseSharpnessFile,
  },
  {
    id: "hdr",
    label: "HDR",
    prefix: "images/HDR_final/full_res_jpg/",
    publicBaseUrl: `${S3_PUBLIC_BASE_URL}/images/HDR_final/full_res_jpg`,
    parser: parseHdrFile,
  },
];

let libraryCache = {
  expiresAt: 0,
  data: null,
  promise: null,
};

app.use(cors());
app.use(express.json());

function formatLevel(level) {
  return `L${String(level).padStart(2, "0")}`;
}

function parseSharpnessFile(fileName) {
  const processedMatch = fileName.match(/^(.*)_L(\d+)_s([\d.]+)_a([\d.]+)\.jpg$/i);
  if (processedMatch) {
    const [, baseId, levelText, sigmaText, amountText] = processedMatch;
    const level = Number(levelText);

    return {
      baseId,
      level,
      fileName,
      shortLabel: formatLevel(level),
      description: `${formatLevel(level)}  sigma ${sigmaText}  amount ${amountText}`,
      params: {
        sigma: Number(sigmaText),
        amount: Number(amountText),
      },
    };
  }

  const originalMatch = fileName.match(/^(.*)\.jpg$/i);
  if (!originalMatch) {
    return null;
  }

  return {
    baseId: originalMatch[1],
    level: 0,
    fileName,
    shortLabel: "Original",
    description: "Original image",
    params: null,
  };
}

function parseHdrFile(fileName) {
  const match = fileName.match(/^(.*)_L(\d+)_P([\d.]+)_W([\d.]+)_S([\d.]+)\.jpg$/i);
  if (!match) {
    return null;
  }

  const [, baseId, levelText, pText, wText, sText] = match;
  const level = Number(levelText);

  return {
    baseId,
    level,
    fileName,
    shortLabel: level === 0 ? "Original" : formatLevel(level),
    description:
      level === 0
        ? "Original image"
        : `${formatLevel(level)}  P ${pText}  W ${wText}  S ${sText}`,
    params: {
      p: Number(pText),
      w: Number(wText),
      s: Number(sText),
    },
  };
}

async function listS3ObjectKeys(prefix) {
  const keys = [];
  let continuationToken;

  do {
    const command = new ListObjectsV2Command({
      Bucket: S3_BUCKET,
      Prefix: prefix,
      ContinuationToken: continuationToken,
    });

    const response = await s3.send(command);

    for (const item of response.Contents || []) {
      if (item.Key && item.Key.toLowerCase().endsWith(".jpg")) {
        keys.push(item.Key);
      }
    }

    continuationToken = response.IsTruncated ? response.NextContinuationToken : undefined;
  } while (continuationToken);

  return keys;
}

// EXIF is stripped from the processed JPEGs, so source-image metadata is
// supplied out-of-band as a sidecar produced from the original DNGs by
// src/extract_exif.py (issue #37). Shape: { images: { <baseId>: {…} } }.
const EXIF_METADATA_URL =
  process.env.EXIF_METADATA_URL || `${S3_PUBLIC_BASE_URL}/images/metadata/exif.json`;

// Fetch the EXIF sidecar keyed by base image id. Any failure (missing file,
// bad JSON) degrades gracefully to no metadata rather than breaking the library.
async function fetchExifMetadata() {
  try {
    const response = await fetch(EXIF_METADATA_URL);
    if (!response.ok) {
      return {};
    }
    const data = await response.json();
    return data?.images ?? {};
  } catch (error) {
    console.error("Failed to fetch EXIF metadata sidecar", error);
    return {};
  }
}

async function buildCollection({ id, label, prefix, publicBaseUrl, parser }, exifByBaseId = {}) {
  const keys = await listS3ObjectKeys(prefix);

  const images = new Map();

  for (const key of keys) {
    const fileName = key.slice(prefix.length);
    const variant = parser(fileName);
    if (!variant) {
      continue;
    }

    const image = images.get(variant.baseId) || {
      id: variant.baseId,
      label: variant.baseId,
      variants: [],
    };

    image.variants.push({
      ...variant,
      url: `${publicBaseUrl}/${encodeURIComponent(fileName)}`,
    });

    images.set(variant.baseId, image);
  }

  const sortedImages = Array.from(images.values())
    .map((image) => {
      image.variants.sort((left, right) => left.level - right.level);
      image.maxLevel = image.variants.at(-1)?.level ?? 0;
      const baseVariant = image.variants[0];
      image.thumbnailUrl = baseVariant
        ? `${S3_PUBLIC_BASE_URL}/images/thumbnails/${encodeURIComponent(baseVariant.fileName)}`
        : null;
      // Source-image EXIF summary (issue #37), or null when unavailable.
      image.exif = exifByBaseId[image.id] ?? null;
      return image;
    })
    .sort((left, right) => left.id.localeCompare(right.id, undefined, { numeric: true }));

  return {
    id,
    label,
    imageCount: sortedImages.length,
    images: sortedImages,
  };
}

async function buildLibrary() {
  const exifByBaseId = await fetchExifMetadata();
  return {
    generatedAt: new Date().toISOString(),
    collections: await Promise.all(
      COLLECTIONS.map((collection) => buildCollection(collection, exifByBaseId))
    ),
  };
}

async function getLibrary() {
  if (libraryCache.data && Date.now() < libraryCache.expiresAt) {
    return libraryCache.data;
  }

  if (!libraryCache.promise) {
    libraryCache.promise = buildLibrary()
      .then((data) => {
        libraryCache = {
          data,
          expiresAt: Date.now() + CACHE_TTL_MS,
          promise: null,
        };

        return data;
      })
      .catch((error) => {
        libraryCache = {
          data: null,
          expiresAt: 0,
          promise: null,
        };

        throw error;
      });
  }

  return libraryCache.promise;
}

app.get("/api/library", async (req, res) => {
  try {
    res.json(await getLibrary());
  } catch (error) {
    console.error("Failed to build image library", error);
    res.status(500).json({ error: "Failed to read image list from S3." });
  }
});

// --- Study data collection -------------------------------------------------

// Average time spent grading one image, used by the client to size each
// participant's image set to the time budget they reported. Returns the running
// average plus the sample size (0 before any timings have been recorded).
app.get("/api/stats/avg-grading-ms", (_req, res) => {
  try {
    res.json(getAverageGradingMs());
  } catch (error) {
    console.error("Failed to compute average grading time", error);
    res.status(500).json({ error: "Failed to compute average grading time." });
  }
});

// Rankings recorded per collection, so the client can start a new participant on
// the least-ranked category and keep the categories balanced (issue #38).
app.get("/api/stats/collection-counts", (_req, res) => {
  try {
    res.json({ counts: getRankingCountsByCollection() });
  } catch (error) {
    console.error("Failed to compute collection counts", error);
    res.status(500).json({ error: "Failed to compute collection counts." });
  }
});

// Responses about people must not be kept by browsers or by the CDN in front of
// us, which caches some file extensions (.csv included) unless told not to.
app.use(
  ["/api/participants", "/api/export", "/api/export.csv", "/api/admin", "/api/auth"],
  (_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  },
);

// Whether this request may read or change a participant: it carries either the
// token issued when that participant was created, or a session for the account
// that owns it.
function canAccessParticipant(req, participantId) {
  const access = Number.isInteger(participantId) ? getParticipantAccess(participantId) : null;
  if (!access) {
    return false;
  }
  if (participantTokenMatches(req.get("x-participant-token"), access.token_hash)) {
    return true;
  }
  const accountId = accountIdFromRequest(req);
  return accountId != null && access.account_id === accountId;
}

// An unknown id gets the same answer as someone else's, so ids can't be probed.
function denyParticipant(res) {
  return res.status(401).json({ error: "Not authorized for this participant." });
}

// Gates the /api/participants/:id routes.
function requireParticipant(req, res, next) {
  if (!canAccessParticipant(req, Number(req.params.id))) {
    return denyParticipant(res);
  }
  next();
}

// Create a participant from the demographics questionnaire. Returns the new id
// and the token that proves ownership of it; the client sends both back with
// each image ranking.
app.post("/api/participants", optionalAuth, (req, res) => {
  const demographics = req.body || {};

  if (!demographics.age && !demographics.email) {
    return res.status(400).json({ error: "Missing demographic data." });
  }

  try {
    // If the request carries a valid session, the new participant is owned by
    // that account (created while signed in). Otherwise it's anonymous.
    const accountId = req.accountId ?? null;
    // A participant with no email is a guest: no account, no password, so the
    // request address is the only handle on them. See the trust-proxy note above —
    // without it this would record the loopback address of Apache for everyone.
    const participantId = createParticipant(
      demographics,
      req.get("user-agent"),
      accountId,
      req.ip,
    );
    const participantToken = createParticipantToken();
    saveParticipantTokenHash(participantId, hashParticipantToken(participantToken));
    res.status(201).json({ participantId, participantToken });
  } catch (error) {
    console.error("Failed to create participant", error);
    res.status(500).json({ error: "Failed to save demographics." });
  }
});

// Check a submitted ranking against the image library, returning what is wrong
// with it or null. If S3 can't be reached the levels are still checked against
// the submitted maximum, rather than losing a real participant's answer.
async function findRankingProblem(ranking) {
  const { collectionId, imageId, maxLevel } = ranking;
  if (!COLLECTIONS.some((collection) => collection.id === collectionId)) {
    return "Unknown collectionId.";
  }
  if (typeof imageId !== "string" || imageId.length > 200) {
    return "Unknown imageId.";
  }

  const library = await getLibrary().catch(() => null);
  if (library) {
    const image = library.collections
      .find((collection) => collection.id === collectionId)
      .images.find((candidate) => candidate.id === imageId);
    if (!image) {
      return "Unknown imageId.";
    }
    if (maxLevel !== image.maxLevel) {
      return "maxLevel does not match this image.";
    }
  }

  const isLevel = (value) => Number.isInteger(value) && value >= 0 && value <= maxLevel;
  if (!Number.isInteger(maxLevel) || maxLevel > 100 || !isLevel(ranking.furthestVisitedLevel)) {
    return "maxLevel and furthestVisitedLevel must be valid levels.";
  }
  for (const field of ["mostRealisticLevel", "favoriteLevel"]) {
    if (ranking[field] != null && !isLevel(ranking[field])) {
      return `${field} must be a valid level.`;
    }
  }
  for (const field of ["gradingMs", "idleMs", "maxZoomScale", "maxZoomPct"]) {
    if (ranking[field] != null && !(Number.isFinite(ranking[field]) && ranking[field] >= 0)) {
      return `${field} must be a non-negative number.`;
    }
  }
  return null;
}

// Record one image's ranking: the processing level judged most realistic and
// favorite, how far the participant browsed, and how long they spent.
app.post("/api/rankings", async (req, res) => {
  const {
    participantId,
    collectionId,
    imageId,
    maxLevel,
    furthestVisitedLevel,
    mostRealisticLevel,
    favoriteLevel,
    gradingMs,
    idleMs,
    maxZoomScale,
    maxZoomPct,
    reRank,
  } = req.body || {};

  if (participantId == null || !collectionId || !imageId) {
    return res.status(400).json({ error: "participantId, collectionId and imageId are required." });
  }

  if (!canAccessParticipant(req, Number(participantId))) {
    return denyParticipant(res);
  }

  if (maxLevel == null || furthestVisitedLevel == null) {
    return res.status(400).json({ error: "maxLevel and furthestVisitedLevel are required." });
  }

  const ranking = {
    participantId,
    collectionId,
    imageId,
    maxLevel,
    furthestVisitedLevel,
    mostRealisticLevel,
    favoriteLevel,
    gradingMs,
    idleMs,
    maxZoomScale,
    maxZoomPct,
    reRank: Boolean(reRank),
  };
  const problem = await findRankingProblem(ranking);
  if (problem) {
    return res.status(400).json({ error: problem });
  }

  try {
    recordRanking(ranking);
    res.status(201).json({ ok: true });
  } catch (error) {
    console.error("Failed to record ranking", error);
    res.status(500).json({ error: "Failed to save ranking." });
  }
});

// The participant columns the client needs to resume a session. Contact details
// and technical identifiers are deliberately left out, and listing what is
// allowed (rather than what isn't) keeps future columns out by default.
const RESUMABLE_PARTICIPANT_FIELDS = [
  "id", "age", "gender", "self_description", "vision_status", "vision_details",
  "color_blind", "country_of_origin", "display_type", "lighting",
  "time_budget_minutes", "results_opt_in", "future_studies_opt_in",
];

// Retrieve a single participant and their rankings. Used to resume a session
// (restore progress) and to prefill the "edit demographics" form.
app.get("/api/participants/:id", requireParticipant, (req, res) => {
  const record = getParticipantWithRankings(Number(req.params.id));
  if (!record) {
    return res.status(404).json({ error: "Participant not found." });
  }
  res.json({
    participant: Object.fromEntries(
      RESUMABLE_PARTICIPANT_FIELDS.map((field) => [field, record.participant[field]]),
    ),
    rankings: record.rankings,
  });
});

// Update an existing participant's demographics (edit demographics flow).
app.put("/api/participants/:id", requireParticipant, (req, res) => {
  const id = Number(req.params.id);
  try {
    updateParticipant(id, req.body || {});
    res.json({ ok: true });
  } catch (error) {
    console.error("Failed to update participant", error);
    res.status(500).json({ error: "Failed to update demographics." });
  }
});

// Mark the study as completed for this participant. Unmarked rows are partial.
app.post("/api/participants/:id/complete", requireParticipant, (req, res) => {
  const id = Number(req.params.id);
  try {
    markParticipantComplete(id);
    res.json({ ok: true });
  } catch (error) {
    console.error("Failed to mark participant complete", error);
    res.status(500).json({ error: "Failed to mark complete." });
  }
});

// Agree to be contacted about the study results and/or about future studies,
// or withdraw either (issue #45). Sent from the completion screen; the address
// is stored apart from the demographics email so each opt-in stays an explicit,
// revocable choice.
app.post("/api/participants/:id/contact-preferences", requireParticipant, (req, res) => {
  const id = Number(req.params.id);

  const results = Boolean(req.body?.results);
  const futureStudies = Boolean(req.body?.futureStudies);
  const email = String(req.body?.email ?? "").trim();

  if ((results || futureStudies) && !EMAIL_RE.test(email)) {
    return res.status(400).json({ error: "A valid email is required so we can contact you." });
  }

  try {
    setContactPreferences(id, { email, results, futureStudies });
    res.json({
      ok: true,
      results,
      futureStudies,
      email: results || futureStudies ? email : null,
    });
  } catch (error) {
    console.error("Failed to save contact preferences", error);
    res.status(500).json({ error: "Failed to save your preference." });
  }
});

// Dump everything as JSON for analysis/export. Admin only: this includes
// participants' contact details.
app.get("/api/export", requireAdmin, (_req, res) => {
  res.json(exportAll());
});

function toCsvValue(value) {
  if (value == null) {
    return "";
  }
  const text = String(value);
  // Quote when the value contains a comma, quote, or newline; escape quotes.
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

// Render rows (objects keyed by column name) as a CSV document.
function toCsv(columns, rows) {
  const lines = [columns.join(",")];
  for (const row of rows) {
    lines.push(columns.map((column) => toCsvValue(row[column])).join(","));
  }
  return lines.join("\n");
}

// One CSV row per ranking with the participant's demographics joined in. Admin
// only, like the JSON export.
app.get("/api/export.csv", requireAdmin, (_req, res) => {
  const rows = exportRankingsFlat();
  const columns = [
    "ranking_id", "participant_id", "age", "gender", "email", "self_description",
    "vision_status", "vision_details", "color_blind", "country_of_origin",
    "display_type", "lighting", "time_budget_minutes", "collection_id", "image_id", "max_level",
    "furthest_visited_level", "most_realistic_level", "favorite_level",
    "grading_ms", "idle_ms", "max_zoom_scale", "max_zoom_pct", "re_ranked",
    "ranked_at", "participant_created_at", "user_agent",
  ];

  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", 'attachment; filename="imagerank-export.csv"');
  res.send(toCsv(columns, rows));
});

// --- Participant accounts / sign-in (issue #31) -----------------------------

const MIN_PASSWORD_LENGTH = 8;

// The address limits are the looser ones because a lab or classroom can share one
// address. Participant and admin sign-ins are counted separately, so failures on
// one can't lock anybody out of the other.
const SIGN_IN_LIMITS = { perAddress: 30, perName: 10, windowMs: 15 * 60 * 1000 };
const participantSignIns = createSignInGuard(SIGN_IN_LIMITS);
const adminSignIns = createSignInGuard(SIGN_IN_LIMITS);
const registrations = createLimiter({ limit: 20, windowMs: 60 * 60 * 1000 });

// Build the standard sign-in response: a session token, the safe public account
// fields, and the participant row this account should resume into (if any).
function authResponse(account) {
  return {
    token: signToken(account.id),
    account: publicAccount(account),
    participantId: getLatestParticipantForAccount(account.id),
  };
}

// Create an account with an email + password. Earlier participation under the
// same email is not adopted, because nothing here proves the address is theirs;
// a session in progress in this browser is attached through /api/auth/link.
app.post("/api/auth/register", (req, res) => {
  // Every attempt counts, because a refusal reveals whether an email has an account.
  const address = addressKey(req.ip);
  const wait = registrations.retryAfter(address);
  if (wait) {
    return tooManyAttempts(res, wait);
  }
  registrations.hit(address);

  const email = String(req.body?.email ?? "").trim();
  const password = String(req.body?.password ?? "");

  if (!EMAIL_RE.test(email)) {
    return res.status(400).json({ error: "A valid email is required." });
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    return res
      .status(400)
      .json({ error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.` });
  }
  if (getAccountByEmail(email)) {
    return res.status(409).json({ error: "An account with that email already exists." });
  }

  try {
    const accountId = createAccount({ email, password });
    res.status(201).json(authResponse(getAccountById(accountId)));
  } catch (error) {
    console.error("Failed to register account", error);
    res.status(500).json({ error: "Failed to create account." });
  }
});

// Email + password sign-in.
app.post("/api/auth/login", (req, res) => {
  const email = String(req.body?.email ?? "").trim();
  const password = String(req.body?.password ?? "");

  const wait = participantSignIns.retryAfter(req.ip, email);
  if (wait) {
    return tooManyAttempts(res, wait);
  }

  const account = verifyAccountPassword(email, password);
  if (!account) {
    participantSignIns.failed(req.ip, email);
    return res.status(401).json({ error: "Incorrect email or password." });
  }
  participantSignIns.succeeded(email);
  res.json(authResponse(account));
});

// Current signed-in account plus the participant it resumes into.
app.get("/api/auth/me", requireAuth, (req, res) => {
  const account = getAccountById(req.accountId);
  if (!account) {
    return res.status(401).json({ error: "Account no longer exists." });
  }
  res.json({
    account: publicAccount(account),
    participantId: getLatestParticipantForAccount(account.id),
  });
});

// Attach an in-progress anonymous participant (created before sign-in) to the
// signed-in account, so their current session is saved under the account. Needs
// the participant's token as well as the session: being signed in doesn't make
// someone else's participant yours.
app.post("/api/auth/link", requireAuth, (req, res) => {
  const participantId = Number(req.body?.participantId);
  if (!canAccessParticipant(req, participantId)) {
    return denyParticipant(res);
  }
  try {
    setParticipantAccount(participantId, req.accountId);
    res.json({ ok: true });
  } catch (error) {
    console.error("Failed to link participant to account", error);
    res.status(500).json({ error: "Failed to link participant." });
  }
});

// Kick off Google OAuth (full-page redirect). A signed state nonce guards the
// round-trip against CSRF.
app.get("/api/auth/google/start", (_req, res) => {
  if (!googleConfigured()) {
    return res.redirect("/signin?error=google_unavailable");
  }
  res.redirect(buildGoogleAuthUrl(signOAuthState()));
});

// Google redirects back here with an authorization code. Resolve (or create)
// the account, then hand the client a session token via the URL fragment (kept
// out of query strings / server logs).
app.get("/api/auth/google/callback", async (req, res) => {
  if (req.query.error) {
    return res.redirect("/signin?error=google_denied");
  }
  if (!verifyOAuthState(req.query.state)) {
    return res.redirect("/signin?error=bad_state");
  }

  try {
    const profile = await exchangeCodeForProfile(String(req.query.code || ""));

    let account = getAccountByGoogleSub(profile.sub);
    if (!account) {
      account = getAccountByEmail(profile.email);
      if (account && !profile.emailVerified) {
        throw new Error("Google has not verified this email; refusing to join an existing account.");
      }
      if (account) {
        // Existing (password) account on this email — link Google to it.
        attachGoogleToAccount(account.id, profile.sub);
      } else {
        const accountId = createAccount({
          email: profile.email,
          googleSub: profile.sub,
          displayName: profile.name,
        });
        account = getAccountById(accountId);
      }
    }

    // Adopt earlier participation under this email only when Google vouches for the
    // address, and never into an account that also has a password: whoever set that
    // password was not asked to prove the address was theirs.
    if (profile.emailVerified && !account.password_hash) {
      linkParticipantsByEmail(account.id, profile.email);
    }
    res.redirect(`/auth/complete#token=${encodeURIComponent(signToken(account.id))}`);
  } catch (error) {
    console.error("Google sign-in failed", error);
    res.redirect("/signin?error=google_failed");
  }
});

// --- Admin dashboard (HTTP Basic auth against admin_users) ------------------

function requireAdmin(req, res, next) {
  const header = req.get("authorization") || "";
  const match = header.match(/^Basic\s+(.+)$/i);

  if (match) {
    const decoded = Buffer.from(match[1], "base64").toString("utf8");
    const separatorIndex = decoded.indexOf(":");
    const username = separatorIndex === -1 ? decoded : decoded.slice(0, separatorIndex);
    const password = separatorIndex === -1 ? "" : decoded.slice(separatorIndex + 1);

    const wait = adminSignIns.retryAfter(req.ip, username);
    if (wait) {
      return tooManyAttempts(res, wait);
    }
    if (verifyAdmin(username, password)) {
      adminSignIns.succeeded(username);
      req.adminUsername = username;
      return next();
    }
    adminSignIns.failed(req.ip, username);
  }

  // Deliberately omit the `WWW-Authenticate: Basic` header. The admin UI has its
  // own login form and sends the Basic token via an XHR Authorization header;
  // returning that challenge header makes the browser pop its *native* credential
  // dialog on every 401 (twice, once per admin request in flight), competing with
  // our form (issue #40). A plain 401 lets the app handle auth itself.
  return res.status(401).json({ error: "Authentication required." });
}

// Lightweight endpoint the login form uses to validate credentials.
app.get("/api/admin/me", requireAdmin, (req, res) => {
  res.json({ username: req.adminUsername });
});

app.get("/api/admin/submissions", requireAdmin, (_req, res) => {
  res.json({ submissions: listSubmissions() });
});

// --- Contact list (issue #45) -----------------------------------------------

const CONTACT_LIST_COLUMNS = [
  "email", "results_opt_in", "future_studies_opt_in", "sessions", "completed_sessions",
  "first_opted_in_at", "last_opted_in_at", "participant_ids",
];

// Which consent the caller is asking for: the study results, future studies, or
// anyone who agreed to either. Anything else falls back to "all".
function contactInterest(req) {
  const requested = String(req.query.interest ?? "all");
  return ["results", "future", "all"].includes(requested) ? requested : "all";
}

// Participants who agreed to be contacted. Admin-only: unlike the anonymized
// study data, this is a list of contactable addresses.
app.get("/api/admin/contact-list", requireAdmin, (req, res) => {
  try {
    const contacts = listContactInterest(contactInterest(req));
    res.json({ count: contacts.length, contacts });
  } catch (error) {
    console.error("Failed to list contacts", error);
    res.status(500).json({ error: "Failed to list contacts." });
  }
});

// The same list as a CSV download, ready to paste into a mailing tool.
app.get("/api/admin/contact-list.csv", requireAdmin, (req, res) => {
  const interest = contactInterest(req);
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="imagerank-contacts-${interest}.csv"`);
  res.send(toCsv(CONTACT_LIST_COLUMNS, listContactInterest(interest)));
});

// --- Analytics (issue #24) --------------------------------------------------

// Processing levels differ per image (max_level varies), so a raw level isn't
// comparable across images. We report both the raw chosen level and a level
// *fraction* (level / max_level, 0..1) which normalizes scale for cross-image
// plots like the realism-vs-favorite scatter.
function levelFraction(level, maxLevel) {
  if (level == null || maxLevel == null || maxLevel <= 0) {
    return null;
  }
  return level / maxLevel;
}

// "Photographer / Imaging Expert" vs. everyone else. A missing/blank answer
// (older records, or a skipped field) falls into "layperson" — study data
// skews toward that bucket by construction, which is what we want here.
function expertiseGroup(selfDescription) {
  return selfDescription === "Photographer / Imaging Expert" ? "expert" : "layperson";
}

// "a,b,c" -> ["a","b","c"]; missing/empty -> null (meaning "no filter").
function parseListParam(value) {
  if (value == null || value === "") return null;
  const items = String(value)
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  return items.length > 0 ? items : null;
}

function parseNumberParam(value) {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

// Read the filter dimensions off the query string. Every dimension is
// optional; an unset dimension imposes no constraint.
function parseAnalyticsFilters(query) {
  return {
    ageMin: parseNumberParam(query.ageMin),
    ageMax: parseNumberParam(query.ageMax),
    genders: parseListParam(query.gender),
    countries: parseListParam(query.country),
    visionStatuses: parseListParam(query.vision),
    expertise: parseListParam(query.expertise),
    displayTypes: parseListParam(query.displayType),
    lightingConditions: parseListParam(query.lighting),
    colorBlind: parseListParam(query.colorBlind),
  };
}

// AND across dimensions, OR within a dimension's selected values (so e.g.
// gender=Female,Male keeps both, while still requiring the age range).
function filterRows(rows, filters) {
  return rows.filter((row) => {
    if (filters.ageMin != null && (row.age == null || row.age < filters.ageMin)) return false;
    if (filters.ageMax != null && (row.age == null || row.age > filters.ageMax)) return false;
    if (filters.genders && !filters.genders.includes(row.gender)) return false;
    if (filters.countries && !filters.countries.includes(row.country_of_origin)) return false;
    if (filters.visionStatuses && !filters.visionStatuses.includes(row.vision_status)) return false;
    if (filters.expertise && !filters.expertise.includes(expertiseGroup(row.self_description))) {
      return false;
    }
    if (filters.displayTypes && !filters.displayTypes.includes(row.display_type)) return false;
    if (filters.lightingConditions && !filters.lightingConditions.includes(row.lighting)) return false;
    if (filters.colorBlind && !filters.colorBlind.includes(row.color_blind)) return false;
    return true;
  });
}

// Distinct demographic values actually present in the data, for populating the
// filter dropdowns. Computed from *all* rows (not the filtered set) so picking
// one filter never hides the options for another.
function buildFilterOptions(rows) {
  const distinct = (key) => Array.from(new Set(rows.map((row) => row[key]).filter(Boolean))).sort();
  return {
    genders: distinct("gender"),
    countries: distinct("country_of_origin"),
    visionStatuses: distinct("vision_status"),
    displayTypes: distinct("display_type"),
    lightingConditions: distinct("lighting"),
    colorBlind: distinct("color_blind"),
  };
}

// Favorite/realism stats split by expert vs. layperson, per collection, plus
// how many distinct participants fall in each group overall. Built from the
// already-filtered rows, so it reflects whatever demographic/condition
// filters are active while still comparing the two expertise groups directly.
function buildExpertiseComparison(rows) {
  const participantsByGroup = { expert: new Set(), layperson: new Set() };
  for (const row of rows) {
    participantsByGroup[expertiseGroup(row.self_description)].add(row.participant_id);
  }

  const collections = COLLECTIONS.map(({ id, label }) => {
    const collectionRows = rows.filter((row) => row.collection_id === id);
    const entry = { id, label };
    for (const group of ["expert", "layperson"]) {
      const groupRows = collectionRows.filter((row) => expertiseGroup(row.self_description) === group);
      const favoriteLevels = groupRows.map((row) => row.favorite_level).filter((v) => v != null);
      const realismLevels = groupRows.map((row) => row.most_realistic_level).filter((v) => v != null);
      entry[group] = {
        n: new Set(groupRows.map((row) => row.participant_id)).size,
        favorite: summarize(favoriteLevels),
        realism: summarize(realismLevels),
        favoriteLevels,
        realismLevels,
      };
    }
    return entry;
  });

  return {
    participants: {
      expert: participantsByGroup.expert.size,
      layperson: participantsByGroup.layperson.size,
    },
    collections,
  };
}

// --- Demographic breakdown pages ---------------------------------------------

// Age ranges for the age breakdown, youngest first; `max` is inclusive.
const AGE_GROUPS = [
  { label: "Under 18", max: 17 },
  { label: "18–24", max: 24 },
  { label: "25–34", max: 34 },
  { label: "35–44", max: 44 },
  { label: "45–54", max: 54 },
  { label: "55–64", max: 64 },
  { label: "65+", max: Infinity },
];

// The age range a participant falls in, or null if age wasn't recorded (which
// leaves them out of the breakdown).
function ageGroup(age) {
  if (age == null) return null;
  return AGE_GROUPS.find((group) => Math.floor(age) <= group.max)?.label ?? null;
}

// Maps each breakdown page's URL slug to the row field it groups by and a
// display label. Every dimension's groups are the raw values found in the
// data (sorted alphabetically) and display exactly as stored, matching the
// filter dropdowns above — except age and imaging-expert, whose values are
// derived rather than a raw column, so they get a fixed order (and, for
// imaging-expert, its own labels).
const DEMOGRAPHIC_DIMENSIONS = {
  age: {
    label: "Age",
    getter: (row) => ageGroup(row.age),
    order: AGE_GROUPS.map((group) => group.label),
  },
  gender: { label: "Gender", getter: (row) => row.gender },
  lighting: { label: "Lighting condition", getter: (row) => row.lighting },
  display: { label: "Display type", getter: (row) => row.display_type },
  country: { label: "Country", getter: (row) => row.country_of_origin },
  "imaging-expert": {
    label: "Imaging expertise",
    getter: (row) => expertiseGroup(row.self_description),
    order: ["expert", "layperson"],
    labels: { expert: "Expert", layperson: "Layperson" },
  },
  "color-blindness": { label: "Color blindness", getter: (row) => row.color_blind },
  "vision-degredation": { label: "Vision degradation", getter: (row) => row.vision_status },
};

// Favorite/realism stats broken down by every distinct value of one
// demographic dimension (e.g. gender, country), per collection — the
// single-variable generalization of buildExpertiseComparison above. Built
// from already-filtered rows, like that function, so the breakdown reflects
// whatever other filters are active. Returns null for an unknown dimension.
//
// Only one dimension at a time today; cross-tabbing a second dimension is a
// planned follow-up.
function buildDimensionBreakdown(rows, dimensionKey) {
  const dimension = DEMOGRAPHIC_DIMENSIONS[dimensionKey];
  if (!dimension) {
    return null;
  }

  const participantsByValue = new Map();
  for (const row of rows) {
    const value = dimension.getter(row);
    if (!value) continue;
    if (!participantsByValue.has(value)) {
      participantsByValue.set(value, new Set());
    }
    participantsByValue.get(value).add(row.participant_id);
  }

  const values = dimension.order
    ? dimension.order.filter((value) => participantsByValue.has(value))
    : Array.from(participantsByValue.keys()).sort();

  const groups = values.map((value) => {
    const groupRows = rows.filter((row) => dimension.getter(row) === value);
    const collections = COLLECTIONS.map(({ id, label }) => {
      const collectionRows = groupRows.filter((row) => row.collection_id === id);
      const favoriteLevels = collectionRows.map((row) => row.favorite_level).filter((v) => v != null);
      const realismLevels = collectionRows.map((row) => row.most_realistic_level).filter((v) => v != null);

      // Same age-vs-level view as the age page's own 4 plots, but scoped to
      // this one group (e.g. just Female, or just Germany) — so every
      // breakdown page can show its groups' age trends, each with its own
      // best-fit curve, the way the box plots already show its groups side
      // by side.
      const favoriteAgePoints = collectionRows
        .filter((row) => row.age != null && row.favorite_level != null)
        .map((row) => ({ x: row.age, y: row.favorite_level }));
      const realismAgePoints = collectionRows
        .filter((row) => row.age != null && row.most_realistic_level != null)
        .map((row) => ({ x: row.age, y: row.most_realistic_level }));

      return {
        id,
        label,
        favorite: summarize(favoriteLevels),
        realism: summarize(realismLevels),
        favoriteLevels,
        realismLevels,
        favoriteAgePoints,
        favoriteTrend: bestTrend(favoriteAgePoints),
        realismAgePoints,
        realismTrend: bestTrend(realismAgePoints),
      };
    });
    return {
      key: value,
      label: dimension.labels?.[value] ?? value,
      n: participantsByValue.get(value).size,
      collections,
      images: buildImageStats(groupRows),
    };
  });

  const significance = buildSignificance(
    groups.map(({ key, label }) => ({
      key,
      label,
      rows: rows.filter((row) => dimension.getter(row) === key),
    }))
  );

  // The age page's box plots group subjects into age ranges, which hides any
  // finer-grained trend within a range. As a complement, give the age page
  // raw (age, selected level) pairs per collection — un-bucketed — so it can
  // also plot level directly against age (issue: age-vs-level scatter), plus
  // a best-fit trendline (linear/polynomial/exponential, picked by R²) for
  // the favorite and realism series.
  const ageScatter =
    dimensionKey === "age"
      ? COLLECTIONS.map(({ id, label }) => {
          const points = rows
            .filter((row) => row.collection_id === id && row.age != null)
            .map((row) => ({
              age: row.age,
              favorite: row.favorite_level,
              realism: row.most_realistic_level,
            }));
          return {
            id,
            label,
            points,
            favoriteTrend: bestTrend(
              points.filter((p) => p.favorite != null).map((p) => ({ x: p.age, y: p.favorite })),
            ),
            realismTrend: bestTrend(
              points.filter((p) => p.realism != null).map((p) => ({ x: p.age, y: p.realism })),
            ),
          };
        })
      : undefined;

  return { dimension: dimensionKey, label: dimension.label, groups, significance, ageScatter };
}

// A group needs this many participants before it is compared with others.
const MIN_GROUP_PARTICIPANTS = 10;
const SIGNIFICANCE_ALPHA = 0.05;

// Which groups differ significantly, per collection and selection (issue #85).
// Each participant counts once, as their mean level (% of each image's max):
// their rankings aren't independent, so testing every ranking would overstate
// the sample size. Every pair of large-enough groups gets a Welch t-test, with
// p-values Holm-adjusted across all tests in this breakdown.
function buildSignificance(groups) {
  const tests = [];
  const comparisons = COLLECTIONS.flatMap(({ id, label }) =>
    [
      { measure: "favorite", column: "favorite_level" },
      { measure: "realism", column: "most_realistic_level" },
    ].map(({ measure, column }) => {
      const samples = groups.map((group) => {
        const byParticipant = new Map();
        for (const row of group.rows) {
          const fraction = levelFraction(row[column], row.max_level);
          if (row.collection_id !== id || fraction == null) continue;
          if (!byParticipant.has(row.participant_id)) byParticipant.set(row.participant_id, []);
          byParticipant.get(row.participant_id).push(fraction * 100);
        }
        const means = Array.from(byParticipant.values(), (values) => summarize(values).mean);
        return { key: group.key, label: group.label, stats: summarize(means) };
      });

      const eligible = samples.filter((sample) => sample.stats.n >= MIN_GROUP_PARTICIPANTS);
      const pairs = [];
      eligible.forEach((a, i) => {
        for (const b of eligible.slice(i + 1)) {
          const [high, low] = a.stats.mean >= b.stats.mean ? [a, b] : [b, a];
          const side = ({ key, label: name, stats }) => ({ key, label: name, n: stats.n, mean: stats.mean });
          const pair = { high: side(high), low: side(low), p: welchPValue(a.stats, b.stats) };
          pairs.push(pair);
          tests.push(pair);
        }
      });

      return {
        collectionId: id,
        collectionLabel: label,
        measure,
        compared: eligible.map((sample) => ({ key: sample.key, label: sample.label, n: sample.stats.n })),
        // Groups with no answers for this collection/selection aren't worth listing.
        excluded: samples
          .filter((sample) => sample.stats.n > 0 && sample.stats.n < MIN_GROUP_PARTICIPANTS)
          .map((sample) => ({ key: sample.key, label: sample.label, n: sample.stats.n })),
        pairs,
      };
    })
  );

  const adjusted = holmAdjust(tests.map((pair) => pair.p));
  tests.forEach((pair, index) => {
    pair.p = adjusted[index];
  });

  return {
    minParticipants: MIN_GROUP_PARTICIPANTS,
    alpha: SIGNIFICANCE_ALPHA,
    comparisons: comparisons.map(({ pairs, ...comparison }) => ({
      ...comparison,
      differences: pairs.filter((pair) => pair.p < SIGNIFICANCE_ALPHA).sort((a, b) => a.p - b.p),
    })),
  };
}

// Per-image means (for the clickable realism-vs-favorite scatter), keyed by
// collection + image. Shared by the main dashboard (over all filtered rows)
// and each demographic breakdown group (over just that group's rows).
function buildImageStats(rows) {
  const imageMap = new Map();
  for (const row of rows) {
    const key = `${row.collection_id} ${row.image_id}`;
    let entry = imageMap.get(key);
    if (!entry) {
      entry = {
        collectionId: row.collection_id,
        imageId: row.image_id,
        maxLevel: row.max_level,
        favorite: [],
        realism: [],
        favoriteFrac: [],
        realismFrac: [],
        gradingMs: [],
        participants: new Set(),
      };
      imageMap.set(key, entry);
    }
    entry.maxLevel = Math.max(entry.maxLevel, row.max_level);
    entry.participants.add(row.participant_id);
    if (row.grading_ms != null) {
      entry.gradingMs.push(row.grading_ms);
    }
    if (row.favorite_level != null) {
      entry.favorite.push(row.favorite_level);
      const frac = levelFraction(row.favorite_level, row.max_level);
      if (frac != null) entry.favoriteFrac.push(frac);
    }
    if (row.most_realistic_level != null) {
      entry.realism.push(row.most_realistic_level);
      const frac = levelFraction(row.most_realistic_level, row.max_level);
      if (frac != null) entry.realismFrac.push(frac);
    }
  }

  return Array.from(imageMap.values()).map((entry) => {
    const favorite = summarize(entry.favorite);
    const realism = summarize(entry.realism);
    const favoriteFrac = summarize(entry.favoriteFrac);
    const realismFrac = summarize(entry.realismFrac);
    const gradingMs = summarize(entry.gradingMs);
    return {
      collectionId: entry.collectionId,
      imageId: entry.imageId,
      maxLevel: entry.maxLevel,
      // Subjects who graded this image at all, which can exceed the number who
      // made a given selection since either choice may be skipped.
      n: Math.max(favorite.n, realism.n),
      rankingCount: entry.participants.size,
      meanFavorite: favorite.mean,
      meanRealism: realism.mean,
      meanFavoriteFrac: favoriteFrac.mean,
      meanRealismFrac: realismFrac.mean,
      favorite,
      realism,
      gradingMsMean: gradingMs.mean,
      gradingMsTotal: gradingMs.n > 0 ? gradingMs.mean * gradingMs.n : null,
    };
  });
}

// Aggregate every recorded ranking into the shape the analytics dashboard
// needs: study-wide counts, per-collection summary stats + raw distributions
// (for box/whisker plots and histograms), per-image means (for the clickable
// realism-vs-favorite scatter), and an expert-vs-layperson breakdown. Accepts
// optional demographic/condition filters (age/gender/country/vision/expertise/
// displayType/lighting/colorBlind), applied
// before every aggregate below so all charts reflect the same filtered set.
function buildAnalytics(filters = {}) {
  const allRows = getRankingRowsForStats();
  const participants = getParticipantCounts();
  const filterOptions = buildFilterOptions(allRows);
  const rows = filterRows(allRows, filters);

  const collections = COLLECTIONS.map(({ id, label }) => {
    const collectionRows = rows.filter((row) => row.collection_id === id);
    const favoriteLevels = collectionRows
      .map((row) => row.favorite_level)
      .filter((value) => value != null);
    const realismLevels = collectionRows
      .map((row) => row.most_realistic_level)
      .filter((value) => value != null);

    return {
      id,
      label,
      rankedCount: collectionRows.length,
      uniqueImages: new Set(collectionRows.map((row) => row.image_id)).size,
      favorite: summarize(favoriteLevels),
      realism: summarize(realismLevels),
      // Raw selected levels — the box/whisker and histogram source data.
      favoriteLevels,
      realismLevels,
    };
  });

  return {
    generatedAt: new Date().toISOString(),
    participants: { ...participants, filtered: new Set(rows.map((row) => row.participant_id)).size },
    filterOptions,
    collections,
    images: buildImageStats(rows),
    expertise: buildExpertiseComparison(rows),
  };
}

// Study-wide summary: subject counts, per-collection min/max/mean/std for the
// favorite and realism selections, raw distributions, per-image means, and an
// expert-vs-layperson breakdown. Accepts optional filter query params:
// ageMin, ageMax, gender, country, vision, expertise, displayType, lighting,
// colorBlind (comma-separated lists).
app.get("/api/admin/analytics", requireAdmin, (req, res) => {
  try {
    res.json(buildAnalytics(parseAnalyticsFilters(req.query)));
  } catch (error) {
    console.error("Failed to build analytics", error);
    res.status(500).json({ error: "Failed to build analytics." });
  }
});

// One demographic/condition dimension (age, gender, lighting, display, country,
// imaging-expert, color-blindness, vision-degredation), broken into its
// distinct values, each with the same per-collection favorite/realism stats
// as the main dashboard. Accepts the same filter query params as
// /api/admin/analytics, applied before the breakdown so this page's own
// filters can further narrow it (e.g. gender breakdown within one country).
app.get("/api/admin/analytics/breakdown/:dimension", requireAdmin, (req, res) => {
  try {
    const allRows = getRankingRowsForStats();
    const filterOptions = buildFilterOptions(allRows);
    const rows = filterRows(allRows, parseAnalyticsFilters(req.query));
    const breakdown = buildDimensionBreakdown(rows, req.params.dimension);
    if (!breakdown) {
      return res.status(404).json({ error: "Unknown demographic dimension." });
    }
    res.json({
      generatedAt: new Date().toISOString(),
      participants: { ...getParticipantCounts(), filtered: new Set(rows.map((row) => row.participant_id)).size },
      filterOptions,
      breakdown,
    });
  } catch (error) {
    console.error("Failed to build analytics breakdown", error);
    res.status(500).json({ error: "Failed to build analytics breakdown." });
  }
});

// All rankings for a single image, with favorite/realism stats. Backs the
// shareable detail page reached by clicking a scatter point.
app.get("/api/admin/images/:collectionId/:imageId", requireAdmin, (req, res) => {
  try {
    const { collectionId, imageId } = req.params;
    const rankings = getImageRankingDetail(collectionId, imageId);
    res.json({
      collectionId,
      imageId,
      count: rankings.length,
      maxLevel: rankings.reduce((max, row) => Math.max(max, row.max_level ?? 0), 0),
      favorite: summarize(rankings.map((row) => row.favorite_level)),
      realism: summarize(rankings.map((row) => row.most_realistic_level)),
      rankings,
    });
  } catch (error) {
    console.error("Failed to load image analytics", error);
    res.status(500).json({ error: "Failed to load image analytics." });
  }
});

app.get("/api/admin/submissions/:id", requireAdmin, (req, res) => {
  const detail = getSubmissionDetail(Number(req.params.id));
  if (!detail) {
    return res.status(404).json({ error: "Submission not found." });
  }
  res.json(detail);
});

// List existing admin accounts (never returns password hashes).
app.get("/api/admin/users", requireAdmin, (_req, res) => {
  res.json({ users: listAdminUsers() });
});

// Create a new admin account.
app.post("/api/admin/users", requireAdmin, (req, res) => {
  const username = (req.body?.username ?? "").trim();
  const password = req.body?.password ?? "";

  if (!username || !password) {
    return res.status(400).json({ error: "Username and password are required." });
  }
  if (String(password).length < 8) {
    return res.status(400).json({ error: "Password must be at least 8 characters." });
  }
  if (adminUserExists(username)) {
    return res.status(409).json({ error: "That username already exists." });
  }

  try {
    createAdminUser(username, password);
    res.status(201).json({ ok: true });
  } catch (error) {
    console.error("Failed to create admin user", error);
    res.status(500).json({ error: "Failed to create admin user." });
  }
});

// Change the signed-in admin's own password. requireAdmin has already verified
// the current credentials (sent as Basic auth), so we only need the new one.
// Returns the username so the client can refresh its stored Basic token.
app.post("/api/admin/change-password", requireAdmin, (req, res) => {
  const newPassword = req.body?.newPassword ?? "";

  if (String(newPassword).length < 8) {
    return res.status(400).json({ error: "Password must be at least 8 characters." });
  }

  try {
    const updated = updateAdminPassword(req.adminUsername, newPassword);
    if (!updated) {
      return res.status(404).json({ error: "Admin account not found." });
    }
    res.json({ ok: true, username: req.adminUsername });
  } catch (error) {
    console.error("Failed to change admin password", error);
    res.status(500).json({ error: "Failed to change password." });
  }
});

// Bind to loopback only by default — the service sits behind the Apache reverse
// proxy, so port 5001 must not be reachable from outside the host. Override with
// HOST if the app is ever run without a fronting proxy.
const HOST = process.env.HOST || "127.0.0.1";
app.listen(PORT, HOST, () => {
  console.log(`Interface test server listening on http://${HOST}:${PORT}`);
});