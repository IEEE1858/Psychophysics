// Access rules for participant records. Runs the real server against a throwaway
// database, with no usable AWS credentials, so nothing outside is touched.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const PORT = 5099;
const BASE = `http://127.0.0.1:${PORT}`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "imagerank-test-"));
const DB_PATH = path.join(dir, "test.db");
let server;

async function call(method, url, { body, token, session } = {}) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers["X-Participant-Token"] = token;
  if (session) headers.Authorization = `Bearer ${session}`;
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
  return { status: response.status, data };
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
      await fetch(`${BASE}/api/stats/avg-grading-ms`);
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
