// Access rules for participant records, and limits on repeated sign-in attempts. Runs the real server against a throwaway
// database, with no usable AWS credentials, so nothing outside is touched.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { addressKey, createLimiter } = require("../rateLimit");

const PORT = 5099;
const BASE = `http://127.0.0.1:${PORT}`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "imagerank-test-"));
const DB_PATH = path.join(dir, "test.db");
let server;

// `ip` stands in for the client address that Apache reports in production.
async function call(method, url, { body, token, session, ip, basic } = {}) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers["X-Participant-Token"] = token;
  if (session) headers.Authorization = `Bearer ${session}`;
  if (basic) headers.Authorization = `Basic ${Buffer.from(basic).toString("base64")}`;
  if (ip) headers["X-Forwarded-For"] = ip;
  const response = await fetch(BASE + url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let data = text;
  try {
    data = JSON.parse(text);
  } catch {
    // not JSON (the CSV export)
  }
  return { status: response.status, data, retryAfter: response.headers.get("retry-after") };
}

const DEMOGRAPHICS = { age: 40, gender: "female", email: "owner@example.com" };

async function newParticipant(demographics = DEMOGRAPHICS) {
  const { status, data } = await call("POST", "/api/participants", { body: demographics });
  assert.equal(status, 201);
  assert.ok(data.participantToken);
  return { id: data.participantId, token: data.participantToken };
}

let accounts = 0;
async function newAccount(email = `account${++accounts}@example.com`) {
  const { status, data } = await call("POST", "/api/auth/register", {
    body: { email, password: "test-password" },
  });
  assert.equal(status, 201);
  return data;
}

function ranking(participantId, changes = {}) {
  return {
    participantId,
    collectionId: "sharpness",
    imageId: "example",
    maxLevel: 18,
    furthestVisitedLevel: 9,
    mostRealisticLevel: 3,
    favoriteLevel: 5,
    gradingMs: 1200,
    idleMs: 0,
    ...changes,
  };
}

before(async () => {
  server = spawn(process.execPath, ["index.js"], {
    cwd: path.join(__dirname, ".."),
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      PORT: String(PORT),
      DB_PATH,
      AUTH_TOKEN_SECRET: "test-secret",
      ADMIN_SEED_USERNAME: "admin",
      ADMIN_SEED_PASSWORD: "admin-test-password",
      AWS_ACCESS_KEY_ID: "invalid",
      AWS_SECRET_ACCESS_KEY: "invalid",
      AWS_ENDPOINT_URL: "http://127.0.0.1:9",
      AWS_MAX_ATTEMPTS: "1",
      EXIF_METADATA_URL: "http://127.0.0.1:9/none",
    },
    stdio: "ignore",
  });
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      await fetch(`${BASE}/api/stats/median-grading-ms`);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error("server did not start");
});

after(() => {
  server.kill();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("only the owner's token opens a participant", async () => {
  const owner = await newParticipant();
  const other = await newParticipant();
  const routes = [
    ["GET", `/api/participants/${owner.id}`],
    ["PUT", `/api/participants/${owner.id}`, DEMOGRAPHICS],
    ["POST", `/api/participants/${owner.id}/complete`],
    ["POST", `/api/participants/${owner.id}/contact-preferences`, { resultsOptIn: false }],
    ["POST", "/api/rankings", ranking(owner.id)],
  ];
  for (const [method, url, body] of routes) {
    for (const token of [undefined, "wrong", other.token]) {
      const { status } = await call(method, url, { body, token });
      assert.equal(status, 401, `${method} ${url} with ${token}`);
    }
    const { status } = await call(method, url, { body, token: owner.token });
    assert.ok(status < 300, `${method} ${url} as owner gave ${status}`);
  }
});

test("an unknown id answers like someone else's", async () => {
  const { id, token } = await newParticipant();
  const unknown = await call("GET", "/api/participants/999999", { token });
  const others = await call("GET", `/api/participants/${id}`);
  assert.deepEqual(unknown, others);
});

test("a participant response leaves out contact and tracking details", async () => {
  const { id, token } = await newParticipant();
  const { data } = await call("GET", `/api/participants/${id}`, { token });
  assert.equal(data.participant.age, 40);
  for (const field of ["email", "contact_email", "ip_address", "user_agent", "account_id", "token_hash"]) {
    assert.ok(!(field in data.participant), field);
  }
});

test("an account can't claim a participant without its token", async () => {
  const { id, token } = await newParticipant();
  const attacker = await newAccount();
  const link = { body: { participantId: id }, session: attacker.token };
  assert.equal((await call("POST", "/api/auth/link", link)).status, 401);
  assert.equal((await call("GET", `/api/participants/${id}`, { session: attacker.token })).status, 401);

  const owner = await newAccount();
  const ownLink = { body: { participantId: id }, session: owner.token, token };
  assert.equal((await call("POST", "/api/auth/link", ownLink)).status, 200);
  assert.equal((await call("GET", `/api/participants/${id}`, { session: owner.token })).status, 200);
  assert.equal((await call("GET", `/api/participants/${id}`, { session: attacker.token })).status, 401);
});

test("registering with someone's email doesn't adopt their participation", async () => {
  const { id } = await newParticipant({ ...DEMOGRAPHICS, email: "victim@example.com" });
  const attacker = await newAccount("victim@example.com");
  assert.equal(attacker.participantId, null);
  assert.equal((await call("GET", `/api/participants/${id}`, { session: attacker.token })).status, 401);
});

test("rankings outside the study are refused", async () => {
  const { id, token } = await newParticipant();
  const bad = [
    { collectionId: "test" },
    { imageId: { a: 1 } },
    { maxLevel: "18" },
    { maxLevel: 9999, furthestVisitedLevel: 1 },
    { furthestVisitedLevel: 19 },
    { favoriteLevel: -1 },
    { mostRealisticLevel: 2.5 },
    { gradingMs: -5 },
    { maxZoomScale: "2" },
  ];
  for (const changes of bad) {
    const { status } = await call("POST", "/api/rankings", { body: ranking(id, changes), token });
    assert.equal(status, 400, JSON.stringify(changes));
  }
  const noChoice = ranking(id, { favoriteLevel: null, mostRealisticLevel: null, maxZoomPct: null });
  assert.equal((await call("POST", "/api/rankings", { body: noChoice, token })).status, 201);
});

test("exports need an admin", async () => {
  assert.equal((await call("GET", "/api/export")).status, 401);
  assert.equal((await call("GET", "/api/export.csv")).status, 401);
});

test("only a hash of the token is stored", async () => {
  const { id, token } = await newParticipant();
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  const row = db.prepare("SELECT token_hash FROM participant_tokens WHERE participant_id = ?").get(id);
  db.close();
  assert.match(row.token_hash, /^[0-9a-f]{64}$/);
  assert.notEqual(row.token_hash, token);
});

const signIn = (email, password, ip) =>
  call("POST", "/api/auth/login", { body: { email, password }, ip });

test("guessing one account's password is stopped, even from many addresses", async () => {
  const { account } = await newAccount();
  for (let i = 0; i < 10; i += 1) {
    assert.equal((await signIn(account.email, "wrong", `198.51.100.${i}`)).status, 401);
  }
  const blocked = await signIn(account.email.toUpperCase(), "test-password", "203.0.113.1");
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.retryAfter) > 0 && Number(blocked.retryAfter) <= 900);
  const other = await newAccount();
  assert.equal((await signIn(other.account.email, "test-password", "203.0.113.1")).status, 200);
});

test("trying many accounts from one address is stopped", async () => {
  const { account } = await newAccount();
  const ip = "192.0.2.10";
  for (let i = 0; i < 30; i += 1) {
    assert.equal((await signIn(`nobody${i}@example.com`, "wrong", ip)).status, 401);
  }
  assert.equal((await signIn(account.email, "test-password", ip)).status, 429);
  // A made-up X-Forwarded-For entry ahead of the real address changes nothing.
  assert.equal((await signIn(account.email, "test-password", `1.2.3.4, ${ip}`)).status, 429);
  assert.equal((await signIn(account.email, "test-password", "192.0.2.11")).status, 200);
});

test("signing in clears an account's earlier failures", async () => {
  const { account } = await newAccount();
  for (let round = 0; round < 2; round += 1) {
    for (let i = 0; i < 9; i += 1) {
      await signIn(account.email, "wrong", `198.51.100.${100 + i}`);
    }
    assert.equal((await signIn(account.email, "test-password", "198.51.100.99")).status, 200);
  }
});

test("admin sign-in is limited separately", async () => {
  const me = (password, ip) => call("GET", "/api/admin/me", { basic: `admin:${password}`, ip });
  for (let i = 0; i < 40; i += 1) {
    assert.equal((await me("admin-test-password", "192.0.2.20")).status, 200);
  }
  for (let i = 0; i < 10; i += 1) {
    assert.equal((await me("wrong", "192.0.2.21")).status, 401);
  }
  assert.equal((await me("admin-test-password", "192.0.2.22")).status, 429);
});

test("registration is limited per address", async () => {
  const register = (i, ip) =>
    call("POST", "/api/auth/register", {
      body: { email: `bulk${i}@example.com`, password: "test-password" },
      ip,
    });
  for (let i = 0; i < 20; i += 1) {
    assert.equal((await register(i, "192.0.2.30")).status, 201);
  }
  assert.equal((await register(20, "192.0.2.30")).status, 429);
  assert.equal((await register(20, "192.0.2.31")).status, 201);
});

test("addresses in one IPv6 /64 count as one", () => {
  assert.equal(addressKey("2001:db8:0:1::5"), addressKey("2001:0db8::1:aaaa:bbbb:cccc:dddd"));
  assert.notEqual(addressKey("2001:db8:0:1::5"), addressKey("2001:db8:0:2::5"));
  assert.equal(addressKey("::ffff:192.0.2.1"), "192.0.2.1");
});

test("a limit lifts when its window ends", async () => {
  const limiter = createLimiter({ limit: 1, windowMs: 50 });
  limiter.hit("a");
  assert.ok(limiter.retryAfter("a") > 0);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(limiter.retryAfter("a"), 0);
});
