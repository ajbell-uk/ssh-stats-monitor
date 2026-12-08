const assert = require("node:assert/strict");
const { mkdtemp, readdir, rm, writeFile } = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const fs = require("node:fs");
const { randomUUID } = require("node:crypto");
const { HistoryStore, rollupBucketMs, sampleFromReading } = require("../out/history.js");
const { createHistoryStore, sqliteAvailable } = require("../out/historyFactory.js");
const { SqliteHistoryStore } = require("../out/sqliteHistory.js");

const skip = sqliteAvailable() ? false : "node:sqlite is not available in this Node.js runtime";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

async function temporaryDirectory() {
  return mkdtemp(path.join(os.tmpdir(), "ssh-stats-sqlite-"));
}

function sample(sessionId, timestamp, overrides = {}) {
  return sampleFromReading(
    {
      sessionId,
      exact: true,
      hasRates: true,
      downBps: 12,
      upBps: 3,
      totalDownBytes: 120,
      totalUpBytes: 30,
      rttMs: 8,
      ...overrides,
    },
    timestamp
  );
}

function open(directory, options = {}) {
  return new SqliteHistoryStore(
    directory,
    options.retentionHours ?? 24,
    options.maxSamples ?? 100000,
    options.onError,
    undefined,
    options.rollupRetentionDays ?? 35
  );
}

test("factory picks SQLite when available and honours a JSON override", async () => {
  const directory = await temporaryDirectory();
  const json = createHistoryStore({ directory, retentionHours: 24, maxSamples: 10, rollupRetentionDays: 35, backend: "json" });
  assert.equal(json.kind, "json");
  assert.ok(json instanceof HistoryStore);
  const auto = createHistoryStore({ directory, retentionHours: 24, maxSamples: 10, rollupRetentionDays: 35 });
  assert.equal(auto.kind, sqliteAvailable() ? "sqlite" : "json");
  await rm(directory, { recursive: true, force: true });
});

test("rollup bucket size keeps long ranges near 700 points", () => {
  assert.equal(rollupBucketMs(HOUR), MINUTE);
  assert.equal(rollupBucketMs(7 * DAY), 15 * MINUTE);
  assert.ok((28 * DAY) / rollupBucketMs(28 * DAY) <= 700);
});

test("sqlite: persists events across reopen", { skip }, async () => {
  const directory = await temporaryDirectory();
  const sessionId = randomUUID();
  const store = open(directory);
  await store.initialize();
  store.record(sample(sessionId, Date.now()));
  store.record({ kind: "gap", eventId: randomUUID(), timestamp: Date.now(), sessionId, segmentId: sessionId, reason: "no-socket" });
  await store.dispose();

  const reopened = open(directory);
  await reopened.initialize();
  const events = reopened.getEvents();
  assert.equal(events.length, 2);
  assert.deepEqual(events.map((event) => event.kind).sort(), ["gap", "sample"]);
  assert.equal(events.find((event) => event.kind === "sample").rttMs, 8);
  await reopened.dispose();
  await rm(directory, { recursive: true, force: true });
});

test("sqlite: minute rollups aggregate avg, min and max and skip missing values", { skip }, async () => {
  const directory = await temporaryDirectory();
  const sessionId = randomUUID();
  const minute = Math.floor(Date.now() / MINUTE) * MINUTE - 5 * MINUTE;
  const store = open(directory);
  await store.initialize();
  store.record(sample(sessionId, minute + 1000, { rttMs: 10, downBps: 100 }));
  store.record(sample(sessionId, minute + 2000, { rttMs: 30, downBps: 300 }));
  store.record(sample(sessionId, minute + 3000, { rttMs: undefined, hasRates: false }));
  await store.flush();

  const { bucketMs, points } = await store.getRollups(Infinity);
  assert.equal(bucketMs, MINUTE);
  assert.equal(points.length, 1);
  assert.equal(points[0].timestamp, minute);
  assert.equal(points[0].samples, 3);
  assert.equal(points[0].rttAvg, 20);
  assert.equal(points[0].rttMin, 10);
  assert.equal(points[0].rttMax, 30);
  assert.equal(points[0].downAvg, 200);
  assert.equal(points[0].downMax, 300);
  await store.dispose();
  await rm(directory, { recursive: true, force: true });
});

test("sqlite: rollups outlive raw retention and are pruned by their own limit", { skip }, async () => {
  const directory = await temporaryDirectory();
  const sessionId = randomUUID();
  const now = Date.now();
  const store = open(directory, { retentionHours: 24, rollupRetentionDays: 7 });
  await store.initialize();
  store.record(sample(sessionId, now - 10 * DAY));
  store.record(sample(sessionId, now - 3 * DAY));
  store.record(sample(sessionId, now - 1000));
  await store.flush();

  assert.equal(store.getEvents().length, 1, "raw samples beyond 24h are dropped");
  const { points } = await store.getRollups(Infinity);
  assert.equal(points.reduce((sum, point) => sum + point.samples, 0), 2, "the 3-day-old sample is kept, the 10-day-old one is not");
  const stats = await store.getStats();
  assert.equal(stats.backend, "sqlite");
  assert.equal(stats.rawEvents, 1);
  assert.equal(stats.rollupBuckets, 2);
  assert.ok(stats.bytes > 0);
  await store.dispose();
  await rm(directory, { recursive: true, force: true });
});

test("sqlite: keeps 28 days of rollups at the default retention", { skip }, async () => {
  const directory = await temporaryDirectory();
  const sessionId = randomUUID();
  const now = Date.now();
  const store = open(directory);
  await store.initialize();
  for (let day = 0; day < 30; day++) {
    store.record(sample(sessionId, now - day * DAY - 1000, { rttMs: day }));
  }
  await store.flush();
  const { points } = await store.getRollups(28 * DAY);
  assert.ok(points.length >= 28);
  await store.dispose();
  await rm(directory, { recursive: true, force: true });
});

test("sqlite: sample cap applies across concurrent windows without losing newer samples", { skip }, async () => {
  const directory = await temporaryDirectory();
  const first = open(directory, { maxSamples: 2 });
  const second = open(directory, { maxSamples: 2 });
  const firstSession = randomUUID();
  const secondSession = randomUUID();
  await Promise.all([first.initialize(), second.initialize()]);
  const now = Date.now();
  first.record(sample(firstSession, now));
  first.record(sample(firstSession, now + 1));
  second.record(sample(secondSession, now + 2));
  second.record(sample(secondSession, now + 3));
  await Promise.all([first.flush(), second.flush()]);

  const recovered = open(directory, { maxSamples: 2 });
  await recovered.initialize();
  assert.deepEqual(new Set(recovered.getEvents().map((event) => event.sessionId)), new Set([secondSession]));
  const { points } = await recovered.getRollups(Infinity);
  assert.equal(points.reduce((sum, point) => sum + point.samples, 0), 4, "rollups keep samples the raw cap dropped");
  await Promise.all([first.dispose(), second.dispose(), recovered.dispose()]);
  await rm(directory, { recursive: true, force: true });
});

test("sqlite: a replayed event is not double counted in rollups", { skip }, async () => {
  const directory = await temporaryDirectory();
  const first = open(directory);
  const second = open(directory);
  await Promise.all([first.initialize(), second.initialize()]);
  const event = sample(randomUUID(), Date.now() - MINUTE);
  first.record(event);
  second.record(event);
  await Promise.all([first.flush(), second.flush()]);
  const { points } = await first.getRollups(Infinity);
  assert.equal(points.reduce((sum, point) => sum + point.samples, 0), 1);
  await Promise.all([first.dispose(), second.dispose()]);
  await rm(directory, { recursive: true, force: true });
});

test("sqlite: imports legacy JSONL files once and removes them", { skip }, async () => {
  const directory = await temporaryDirectory();
  const sessionId = randomUUID();
  const legacy = sample(sessionId, Date.now() - 1000);
  const file = path.join(directory, `${sessionId}.jsonl`);
  await writeFile(file, `${JSON.stringify(legacy)}\n{truncated`, "utf8");

  const store = open(directory);
  await store.initialize();
  assert.equal(store.getEvents().length, 1);
  assert.equal(store.getEvents()[0].eventId, legacy.eventId);
  assert.equal((await readdir(directory)).some((name) => name.endsWith(".jsonl")), false);
  const { points } = await store.getRollups(Infinity);
  assert.equal(points.reduce((sum, point) => sum + point.samples, 0), 1);
  await store.dispose();
  await rm(directory, { recursive: true, force: true });
});

test("sqlite: retries buffered records after a storage failure without duplicating them", { skip }, async () => {
  const directory = await temporaryDirectory();
  const errors = [];
  const store = open(directory, { onError: (message) => errors.push(message) });
  await store.initialize();
  store.db.close(); // simulate the handle breaking underneath the store
  store.record(sample(randomUUID(), Date.now()));
  await store.flush();
  assert.equal(errors.length, 1);
  await store.flush();

  const recovered = open(directory);
  await recovered.initialize();
  assert.equal(recovered.getEvents().length, 1);
  const { points } = await recovered.getRollups(Infinity);
  assert.equal(points.reduce((sum, point) => sum + point.samples, 0), 1);
  await Promise.all([store.dispose(), recovered.dispose()]);
  await rm(directory, { recursive: true, force: true });
});

test("sqlite: clear removes events and rollups", { skip }, async () => {
  const directory = await temporaryDirectory();
  const store = open(directory);
  await store.initialize();
  store.record(sample(randomUUID(), Date.now()));
  await store.flush();
  await store.clear();
  assert.equal(store.getEvents().length, 0);
  assert.equal((await store.getRollups(Infinity)).points.length, 0);

  const recovered = open(directory);
  await recovered.initialize();
  assert.equal(recovered.getEvents().length, 0);
  await Promise.all([store.dispose(), recovered.dispose()]);
  await rm(directory, { recursive: true, force: true });
});

test("sqlite: reports initialization failures", { skip }, async () => {
  const parent = await temporaryDirectory();
  const filePath = path.join(parent, "not-a-directory");
  await writeFile(filePath, "file");
  const errors = [];
  const store = open(filePath, { onError: (message) => errors.push(message) });
  await assert.rejects(store.initialize());
  assert.equal(errors.length, 1);
  await rm(parent, { recursive: true, force: true });
});

test("json fallback: builds rollups from the raw events it retains", async () => {
  const directory = await temporaryDirectory();
  const store = new HistoryStore(directory, 24, 100000);
  await store.initialize();
  const minute = Math.floor(Date.now() / MINUTE) * MINUTE - 5 * MINUTE;
  const sessionId = randomUUID();
  store.record(sample(sessionId, minute + 1000, { rttMs: 10 }));
  store.record(sample(sessionId, minute + 2000, { rttMs: 30 }));
  const { points } = await store.getRollups(Infinity);
  assert.equal(points.length, 1);
  assert.equal(points[0].rttAvg, 20);
  assert.equal(points[0].rttMax, 30);
  assert.equal((await store.getStats()).backend, "json");
  await store.dispose();
  await rm(directory, { recursive: true, force: true });
});

test("sqlite: rollup points report per-metric counts so missing values do not skew averages", { skip }, async () => {
  const directory = await temporaryDirectory();
  const sessionId = randomUUID();
  const minute = Math.floor(Date.now() / MINUTE) * MINUTE - 5 * MINUTE;
  const store = open(directory);
  await store.initialize();
  store.record(sample(sessionId, minute + 1000, { rttMs: 10, hasRates: false }));
  store.record(sample(sessionId, minute + 2000, { rttMs: 30, downBps: 100 }));
  store.record(sample(sessionId, minute + 3000, { rttMs: undefined, downBps: 300 }));
  await store.flush();
  const [point] = (await store.getRollups(Infinity)).points;
  assert.equal(point.samples, 3);
  assert.equal(point.rttN, 2);
  assert.equal(point.downN, 2);
  assert.equal(point.downAvg, 200);
  await store.dispose();
  await rm(directory, { recursive: true, force: true });
});

test("sqlite: clearing in one window discards another window's unsaved pre-clear events", { skip }, async () => {
  const directory = await temporaryDirectory();
  const first = open(directory);
  const second = open(directory);
  await Promise.all([first.initialize(), second.initialize()]);
  const now = Date.now();
  first.record(sample(randomUUID(), now - 2000));
  await first.flush();
  second.record(sample(randomUUID(), now - 1000)); // still queued in the second window
  await first.clear();
  await second.flush();

  assert.equal(second.getEvents().length, 0, "the second window's cache is invalidated");
  const recovered = open(directory);
  await recovered.initialize();
  assert.equal(recovered.getEvents().length, 0);
  assert.equal((await recovered.getRollups(Infinity)).points.length, 0);

  second.record(sample(randomUUID(), Date.now() + 5));
  await second.flush();
  await recovered.refresh();
  assert.equal(recovered.getEvents().length, 1, "events recorded after the clear are kept");
  await Promise.all([first.dispose(), second.dispose(), recovered.dispose()]);
  await rm(directory, { recursive: true, force: true });
});

test("sqlite: a window drops cached rows that another window pruned from the shared database", { skip }, async () => {
  const directory = await temporaryDirectory();
  const first = open(directory, { maxSamples: 2 });
  const second = open(directory, { maxSamples: 2 });
  await Promise.all([first.initialize(), second.initialize()]);
  const now = Date.now();
  const firstSession = randomUUID();
  const secondSession = randomUUID();
  first.record(sample(firstSession, now));
  first.record(sample(firstSession, now + 1));
  await first.flush();
  second.record(sample(secondSession, now + 2));
  second.record(sample(secondSession, now + 3));
  await second.flush(); // prunes the first window's two samples from the shared database
  const latest = sample(firstSession, now + 4);
  first.record(latest);
  await first.flush();

  assert.deepEqual(first.getEvents().map((event) => event.eventId), [latest.eventId]);
  await Promise.all([first.dispose(), second.dispose()]);
  await rm(directory, { recursive: true, force: true });
});

test("sqlite: legacy files survive a failed initialization and import exactly once afterwards", { skip }, async () => {
  const directory = await temporaryDirectory();
  const sessionId = randomUUID();
  const legacy = sample(sessionId, Date.now() - 1000);
  const file = path.join(directory, `${sessionId}.jsonl`);
  await writeFile(file, `${JSON.stringify(legacy)}\n`, "utf8");

  const failing = open(directory, { onError: () => undefined });
  failing.loadEvents = () => {
    throw new Error("simulated failure after import");
  };
  await assert.rejects(failing.initialize(), /simulated failure/);
  assert.equal((await readdir(directory)).includes(`${sessionId}.jsonl`), true, "legacy file is kept for the JSON fallback");

  const store = open(directory);
  await store.initialize();
  assert.equal((await readdir(directory)).includes(`${sessionId}.jsonl`), false);
  assert.equal(store.getEvents().length, 1);
  const { points } = await store.getRollups(Infinity);
  assert.equal(points.reduce((sum, point) => sum + point.samples, 0), 1, "the re-import is not double counted");
  await Promise.all([failing.dispose(), store.dispose()]);
  await rm(directory, { recursive: true, force: true });
});

test("sqlite: samples without byte totals are persisted instead of rejected", { skip }, async () => {
  const directory = await temporaryDirectory();
  const errors = [];
  const store = open(directory, { onError: (message) => errors.push(message) });
  await store.initialize();
  const partial = sample(randomUUID(), Date.now());
  delete partial.totalDownBytes;
  delete partial.totalUpBytes;
  store.record(partial);
  await store.flush();
  assert.deepEqual(errors, []);
  assert.equal((await store.getStats()).rawEvents, 1);
  await store.dispose();

  const reopened = open(directory);
  await reopened.initialize();
  const [restored] = reopened.getEvents();
  assert.equal(Object.hasOwn(restored, "totalDownBytes"), false, "NULL stays unavailable, not zero");
  assert.equal(Object.hasOwn(restored, "totalUpBytes"), false);
  await reopened.dispose();
  await rm(directory, { recursive: true, force: true });
});

test("sqlite: a legacy file that cannot be removed does not fail initialization", { skip }, async (t) => {
  const directory = await temporaryDirectory();
  const sessions = [randomUUID(), randomUUID()];
  for (const sessionId of sessions) {
    await writeFile(path.join(directory, `${sessionId}.jsonl`), `${JSON.stringify(sample(sessionId, Date.now() - 1000))}\n`, "utf8");
  }
  const realUnlink = fs.unlinkSync;
  let calls = 0;
  t.mock.method(fs, "unlinkSync", (target) => {
    if (++calls === 2) {
      throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
    }
    return realUnlink(target);
  });
  const errors = [];
  const store = open(directory, { onError: (message) => errors.push(message) });
  await store.initialize();
  assert.equal(store.isInitialized(), true, "initialization still succeeds, so there is no JSON fallback");
  assert.equal(store.getEvents().length, 2, "both files' records are in SQLite");
  assert.equal(errors.length, 1);
  const remaining = (await readdir(directory)).filter((name) => name.endsWith(".jsonl"));
  assert.equal(remaining.length, 1);
  await store.dispose();

  t.mock.restoreAll();
  const next = open(directory);
  await next.initialize();
  assert.equal(next.getEvents().length, 2, "the leftover file is re-imported without duplicates");
  assert.equal((await readdir(directory)).some((name) => name.endsWith(".jsonl")), false);
  await next.dispose();
  await rm(directory, { recursive: true, force: true });
});
