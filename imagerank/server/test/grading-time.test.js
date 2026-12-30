const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "imagerank-test-"));
process.env.DB_PATH = path.join(dir, "test.db");
const { createParticipant, recordRanking, getMedianGradingMs } = require("../db");

test("the typical grading time ignores a tab left open for days", () => {
  assert.deepEqual(getMedianGradingMs(), { medianMs: null, sampleCount: 0 });

  const participantId = createParticipant({ age: 40 });
  const record = (imageId, gradingMs) =>
    recordRanking({
      participantId,
      collectionId: "hdr",
      imageId,
      maxLevel: 18,
      furthestVisitedLevel: 1,
      gradingMs,
    });

  record("a", 20_000);
  record("b", 40_000);
  assert.deepEqual(getMedianGradingMs(), { medianMs: 30_000, sampleCount: 2 });
  record("c", 345_065_387);
  record("no-timing", null);
  record("zero", 0);
  assert.deepEqual(getMedianGradingMs(), { medianMs: 40_000, sampleCount: 3 });
  fs.rmSync(dir, { recursive: true, force: true });
});
