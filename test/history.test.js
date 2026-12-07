const assert = require("node:assert/strict");
const { mkdtemp, readFile, rename, rm, writeFile } = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { randomUUID } = require("node:crypto");
const { HistoryStore, sampleFromReading } = require("../out/history.js");

async function temporaryStore(options = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "ssh-stats-history-"));
  const store = new HistoryStore(directory, options.retentionHours ?? 24, options.maxSamples ?? 100000, options.onError);
  return { directory, store };
}

function reading(sessionId, hasRates = true) {
  return {
    sessionId,
    exact: true,
    hasRates,
    downBps: hasRates ? 12 : 0,
    upBps: hasRates ? 3 : 0,
    totalDownBytes: 120,
    totalUpBytes: 30,
    rttMs: 8,
  };
}

test("first sample omits unavailable rates instead of persisting zero", () => {
  const sample = sampleFromReading(
    { ...reading(randomUUID(), false), peer: "203.0.113.8:22" },
    Date.now()
  );
  assert.equal(Object.hasOwn(sample, "downBps"), false);
  assert.equal(Object.hasOwn(sample, "upBps"), false);
  assert.equal(sample.rttMs, 8);
  assert.equal(JSON.stringify(sample).includes("203.0.113.8"), false);
});

test("counter resets omit affected rate and retransmission readings", () => {
  const sample = sampleFromReading(
    {
      ...reading(randomUUID(), false),
      counterReset: true,
      lossPct: 20,
      lifetimeLossPct: 30,
    },
    Date.now()
  );
  assert.equal(sample.counterReset, true);
  assert.equal(Object.hasOwn(sample, "downBps"), false);
  assert.equal(Object.hasOwn(sample, "retransmissionPct"), false);
  assert.equal(Object.hasOwn(sample, "intervalRetransmissionPct"), false);
});

test("persists samples and recovers a truncated final JSONL line", async () => {
  const { directory, store } = await temporaryStore();
  const sessionId = randomUUID();
  await store.initialize();
  store.record(sampleFromReading(reading(sessionId), Date.now()));
  await store.flush();
  await store.dispose();

  const file = path.join(directory, `${sessionId}.jsonl`);
  await writeFile(file, `${await readFile(file, "utf8")}{truncated`, "utf8");
  const recovered = new HistoryStore(directory, 24, 100000);
  await recovered.initialize();
  assert.equal(recovered.getEvents().length, 1);
  assert.equal(recovered.getEvents()[0].sessionId, sessionId);
  await recovered.dispose();
  await rm(directory, { recursive: true, force: true });
});

test("keeps per-socket histories separate and enforces age and sample limits", async () => {
  const { directory, store } = await temporaryStore({ retentionHours: 24, maxSamples: 2 });
  const firstSession = randomUUID();
  const secondSession = randomUUID();
  const now = Date.now();
  await store.initialize();
  store.record(sampleFromReading(reading(firstSession), now - 25 * 60 * 60 * 1000));
  store.record(sampleFromReading(reading(firstSession), now - 2000));
  store.record(sampleFromReading(reading(secondSession), now - 1000));
  store.record(sampleFromReading(reading(firstSession), now));
  await store.flush();

  const events = store.getEvents();
  assert.equal(events.length, 2);
  assert.deepEqual(new Set(events.map((event) => event.sessionId)), new Set([firstSession, secondSession]));
  await store.dispose();
  await rm(directory, { recursive: true, force: true });
});

test("reports storage initialization failures without swallowing them", async () => {
  const parent = await mkdtemp(path.join(os.tmpdir(), "ssh-stats-history-error-"));
  const filePath = path.join(parent, "not-a-directory");
  await writeFile(filePath, "file");
  const errors = [];
  const store = new HistoryStore(filePath, 24, 100000, (message) => errors.push(message));
  await assert.rejects(store.initialize());
  assert.equal(errors.length, 1);
  assert.ok(errors[0].length > 0);
  await store.dispose();
  await rm(parent, { recursive: true, force: true });
});

test("retries initialization after a temporary storage failure", async () => {
  const parent = await mkdtemp(path.join(os.tmpdir(), "ssh-stats-history-retry-"));
  const directory = path.join(parent, "history");
  await writeFile(directory, "not a directory");
  const store = new HistoryStore(directory, 24, 100000);
  await assert.rejects(store.initialize());
  store.record(sampleFromReading(reading(randomUUID()), Date.now()));
  await rm(directory);
  await new Promise((resolve) => setTimeout(resolve, 3200));
  assert.equal(store.isInitialized(), true);
  await store.flush();
  assert.equal(store.getEvents().length, 1);
  await store.dispose();
  await rm(parent, { recursive: true, force: true });
});

test("keeps appends from concurrent Remote-SSH windows isolated and recoverable", async () => {
  const { directory } = await temporaryStore();
  const first = new HistoryStore(directory, 24, 100000);
  const second = new HistoryStore(directory, 24, 100000);
  const firstSession = randomUUID();
  const secondSession = randomUUID();
  await Promise.all([first.initialize(), second.initialize()]);
  for (let i = 0; i < 10; i++) {
    first.record(sampleFromReading(reading(firstSession), Date.now() + i));
    second.record(sampleFromReading(reading(secondSession), Date.now() + i));
  }
  await Promise.all([first.flush(), second.flush()]);

  const recovered = new HistoryStore(directory, 24, 100000);
  await recovered.initialize();
  const events = recovered.getEvents();
  assert.equal(events.length, 20);
  assert.deepEqual(new Set(events.map((event) => event.sessionId)), new Set([firstSession, secondSession]));
  await Promise.all([first.dispose(), second.dispose(), recovered.dispose()]);
  await rm(directory, { recursive: true, force: true });
});

test("enforces the sample cap across concurrent window files", async () => {
  const { directory } = await temporaryStore();
  const first = new HistoryStore(directory, 24, 2);
  const second = new HistoryStore(directory, 24, 2);
  const firstSession = randomUUID();
  const secondSession = randomUUID();
  await Promise.all([first.initialize(), second.initialize()]);
  const now = Date.now();
  first.record(sampleFromReading(reading(firstSession), now));
  first.record(sampleFromReading(reading(firstSession), now + 1));
  second.record(sampleFromReading(reading(secondSession), now + 2));
  second.record(sampleFromReading(reading(secondSession), now + 3));
  await Promise.all([first.flush(), second.flush()]);

  const recovered = new HistoryStore(directory, 24, 2);
  await recovered.initialize();
  assert.equal(recovered.getEvents().length, 2);
  assert.deepEqual(new Set(recovered.getEvents().map((event) => event.sessionId)), new Set([secondSession]));
  await Promise.all([first.dispose(), second.dispose(), recovered.dispose()]);
  await rm(directory, { recursive: true, force: true });
});

test("retries buffered records after a storage failure without duplicating them", async () => {
  const { directory } = await temporaryStore();
  const sessionId = randomUUID();
  const errors = [];
  const failingStore = new HistoryStore(directory, 24, 100000, (message) => errors.push(message));
  await failingStore.initialize();
  const moved = `${directory}-moved`;
  await rename(directory, moved);
  failingStore.record(sampleFromReading(reading(sessionId), Date.now()));
  await failingStore.flush();
  assert.equal(errors.length, 1);
  await rename(moved, directory);
  await failingStore.flush();

  const recovered = new HistoryStore(directory, 24, 100000);
  await recovered.initialize();
  assert.equal(recovered.getEvents().length, 1);
  await Promise.all([failingStore.dispose(), recovered.dispose()]);
  await rm(directory, { recursive: true, force: true });
});

test("clear removes retained files and resets the in-memory view", async () => {
  const { directory, store } = await temporaryStore();
  await store.initialize();
  store.record(sampleFromReading(reading(randomUUID()), Date.now()));
  await store.flush();
  await store.clear();
  assert.equal(store.getEvents().length, 0);

  const recovered = new HistoryStore(directory, 24, 100000);
  await recovered.initialize();
  assert.equal(recovered.getEvents().length, 0);
  await Promise.all([store.dispose(), recovered.dispose()]);
  await rm(directory, { recursive: true, force: true });
});

test("clear during a flush does not restore deleted records", async () => {
  const { directory, store } = await temporaryStore();
  await store.initialize();
  store.record(sampleFromReading(reading(randomUUID()), Date.now() - 1000));
  const flushing = store.flush();
  await store.clear();
  await flushing;
  assert.deepEqual(store.getEvents(), []);
  const recovered = new HistoryStore(directory, 24, 100000);
  await recovered.initialize();
  assert.deepEqual(recovered.getEvents(), []);
  await Promise.all([store.dispose(), recovered.dispose()]);
  await rm(directory, { recursive: true, force: true });
});

test("clear prevents another window from writing buffered pre-clear events", async () => {
  const { directory, store } = await temporaryStore();
  const other = new HistoryStore(directory, 24, 100000);
  await Promise.all([store.initialize(), other.initialize()]);
  other.record(sampleFromReading(reading(randomUUID()), Date.now() - 1000));
  await store.clear();
  await other.flush();
  assert.deepEqual(other.getEvents(), []);
  const recovered = new HistoryStore(directory, 24, 100000);
  await recovered.initialize();
  assert.deepEqual(recovered.getEvents(), []);
  await Promise.all([store.dispose(), other.dispose(), recovered.dispose()]);
  await rm(directory, { recursive: true, force: true });
});

test("clear retains newer samples written while it waits for the lock", async () => {
  const { directory, store } = await temporaryStore();
  await store.initialize();
  const sessionId = randomUUID();
  const lock = path.join(directory, ".history.lock");
  await writeFile(lock, String(process.pid), "utf8");
  const clearing = store.clear();
  const sample = sampleFromReading(reading(sessionId), Date.now() + 1000);
  await writeFile(path.join(directory, `${sessionId}.jsonl`), `${JSON.stringify(sample)}\n`, "utf8");
  await rm(lock);
  await clearing;
  assert.deepEqual(store.getEvents(), [sample]);
  const recovered = new HistoryStore(directory, 24, 100000);
  await recovered.initialize();
  assert.deepEqual(recovered.getEvents(), [sample]);
  await Promise.all([store.dispose(), recovered.dispose()]);
  await rm(directory, { recursive: true, force: true });
});

test("ordinary flushes do not send full snapshots", async () => {
  const { directory } = await temporaryStore();
  let snapshots = 0;
  const store = new HistoryStore(directory, 24, 100, () => {}, () => snapshots++);
  await store.initialize();
  const initialSnapshots = snapshots;
  store.record(sampleFromReading(reading(randomUUID()), Date.now()));
  await store.flush();
  assert.equal(snapshots, initialSnapshots);
  await store.dispose();
  await rm(directory, { recursive: true, force: true });
});

test("repairs an interrupted tail before appending new samples", async () => {
  const { directory, store } = await temporaryStore();
  const sessionId = randomUUID();
  await store.initialize();
  store.record(sampleFromReading(reading(sessionId), Date.now() - 1000));
  await store.flush();
  const file = path.join(directory, `${sessionId}.jsonl`);
  await writeFile(file, `${await readFile(file, "utf8")}{truncated`, "utf8");
  store.record(sampleFromReading(reading(sessionId), Date.now()));
  await store.flush();
  assert.equal(store.getEvents().length, 2);
  await store.dispose();
  await rm(directory, { recursive: true, force: true });
});

test("keeps samples recorded while a batch is being flushed", async () => {
  const { directory, store } = await temporaryStore();
  await store.initialize();
  const sessionId = randomUUID();
  store.record(sampleFromReading(reading(sessionId), Date.now() - 1000));
  const flushing = store.flush();
  store.record(sampleFromReading(reading(sessionId), Date.now()));
  await flushing;
  assert.equal(store.getEvents().length, 2);
  await store.flush();
  assert.equal(store.getEvents().length, 2);
  await store.dispose();
  await rm(directory, { recursive: true, force: true });
});

test("bounds retained gap events even when no samples are recorded", async () => {
  const { directory, store } = await temporaryStore({ maxSamples: 2 });
  const sessionId = randomUUID();
  await store.initialize();
  for (let i = 0; i < 10; i++) {
    store.record({ kind: "gap", eventId: randomUUID(), timestamp: Date.now() + i,
      sessionId, segmentId: sessionId, reason: "error" });
  }
  await store.flush();
  assert.equal(store.getEvents().length, 4);
  await store.dispose();
  await rm(directory, { recursive: true, force: true });
});
