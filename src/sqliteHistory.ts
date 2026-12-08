import { randomUUID } from "crypto";
import * as fs from "fs";
import * as path from "path";
import {
  HistoryBackend,
  HistoryEvent,
  HistoryGap,
  HistorySample,
  HistoryStats,
  RollupPoint,
  RollupResult,
  isHistoryEvent,
  rollupBucketMs,
} from "./history";

// Minimal structural types for node:sqlite, which is only present on Node 22.5+ (flag-free from 22.13).
interface SqliteStatement {
  run(...params: unknown[]): { changes: number | bigint };
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Record<string, unknown>[];
}
interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}
type SqliteModule = { DatabaseSync: new (path: string) => SqliteDatabase };

const DB_FILE = "history.sqlite";
const FLUSH_INTERVAL_MS = 3000;
const MAX_PENDING_EVENTS = 500;
const MAX_SAMPLES_LIMIT = 1_000_000;
const BUSY_TIMEOUT_MS = 2000;
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const LEGACY_FILE_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.jsonl$/i;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  event_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  ts INTEGER NOT NULL,
  session_id TEXT NOT NULL,
  segment_id TEXT NOT NULL,
  exact INTEGER,
  counter_reset INTEGER,
  interval_ms REAL,
  rtt_ms REAL,
  jitter_ms REAL,
  min_rtt_ms REAL,
  down_bps REAL,
  up_bps REAL,
  interval_retrans_pct REAL,
  retrans_pct REAL,
  total_down REAL,
  total_up REAL,
  cwnd REAL,
  rto_ms REAL,
  backoff REAL,
  reason TEXT
);
CREATE INDEX IF NOT EXISTS events_ts ON events (ts);
CREATE INDEX IF NOT EXISTS events_kind_ts ON events (kind, ts);
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS rollups (
  bucket INTEGER PRIMARY KEY,
  samples INTEGER NOT NULL DEFAULT 0,
  gaps INTEGER NOT NULL DEFAULT 0,
  resets INTEGER NOT NULL DEFAULT 0,
  rtt_n INTEGER NOT NULL DEFAULT 0, rtt_sum REAL NOT NULL DEFAULT 0, rtt_min REAL, rtt_max REAL,
  jit_n INTEGER NOT NULL DEFAULT 0, jit_sum REAL NOT NULL DEFAULT 0, jit_max REAL,
  down_n INTEGER NOT NULL DEFAULT 0, down_sum REAL NOT NULL DEFAULT 0, down_max REAL,
  up_n INTEGER NOT NULL DEFAULT 0, up_sum REAL NOT NULL DEFAULT 0, up_max REAL,
  ret_n INTEGER NOT NULL DEFAULT 0, ret_sum REAL NOT NULL DEFAULT 0, ret_max REAL
);
`;

const EVENT_COLUMNS = [
  "event_id", "kind", "ts", "session_id", "segment_id", "exact", "counter_reset", "interval_ms", "rtt_ms",
  "jitter_ms", "min_rtt_ms", "down_bps", "up_bps", "interval_retrans_pct", "retrans_pct", "total_down",
  "total_up", "cwnd", "rto_ms", "backoff", "reason",
];

interface RollupRow {
  bucket: number;
  samples: number;
  gaps: number;
  resets: number;
  rtt_n: number; rtt_sum: number; rtt_min: number | null; rtt_max: number | null;
  jit_n: number; jit_sum: number; jit_max: number | null;
  down_n: number; down_sum: number; down_max: number | null;
  up_n: number; up_sum: number; up_max: number | null;
  ret_n: number; ret_sum: number; ret_max: number | null;
}

const ROLLUP_COLUMNS: (keyof RollupRow)[] = [
  "bucket", "samples", "gaps", "resets", "rtt_n", "rtt_sum", "rtt_min", "rtt_max", "jit_n", "jit_sum", "jit_max",
  "down_n", "down_sum", "down_max", "up_n", "up_sum", "up_max", "ret_n", "ret_sum", "ret_max",
];

/** Returns the node:sqlite module, or undefined when this Node runtime does not provide it. */
export function loadNodeSqlite(): SqliteModule | undefined {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require("node:sqlite") as Partial<SqliteModule>;
    return typeof mod.DatabaseSync === "function" ? (mod as SqliteModule) : undefined;
  } catch {
    return undefined;
  }
}

export class SqliteHistoryStore implements HistoryBackend {
  readonly kind = "sqlite" as const;
  private readonly instanceId = randomUUID();
  private db?: SqliteDatabase;
  private events: HistoryEvent[] = [];
  private pending: HistoryEvent[] = [];
  private timer?: NodeJS.Timeout;
  private initialized = false;
  private disposed = false;
  private storageError?: string;
  private retentionHours: number;
  private maxSamples: number;
  private rollupRetentionDays: number;

  constructor(
    private readonly directory: string,
    retentionHours: number,
    maxSamples: number,
    private readonly onError: (message: string) => void = () => undefined,
    private readonly onPruned: (events: HistoryEvent[]) => void = () => undefined,
    rollupRetentionDays = 35
  ) {
    this.retentionHours = normalizePositive(retentionHours, 24);
    this.maxSamples = normalizeMaxSamples(maxSamples);
    this.rollupRetentionDays = normalizePositive(rollupRetentionDays, 35);
  }

  async initialize(): Promise<void> {
    try {
      fs.mkdirSync(this.directory, { recursive: true });
      this.openDb();
      // Imported files are only removed once initialization has fully succeeded, so a later failure
      // (and the JSON fallback it triggers) still finds the original history.
      const legacyFiles = this.importLegacyFiles();
      this.pruneNow();
      const merged = new Map(this.loadEvents().map((event) => [event.eventId, event]));
      for (const event of this.pending) {
        merged.set(event.eventId, event);
      }
      this.events = [...merged.values()].sort((a, b) => a.timestamp - b.timestamp);
      if (this.disposed) {
        return;
      }
      this.initialized = true;
      this.storageError = undefined;
      // Cleanup comes last and can never fail initialization: the data is already in SQLite, so falling
      // back to JSON here would strand it. Files that cannot be removed are simply re-imported next start.
      this.removeLegacyFiles(legacyFiles);
      this.onPruned(this.getEvents());
      this.timer = setInterval(() => this.flushNow(), FLUSH_INTERVAL_MS);
      this.timer.unref();
    } catch (error) {
      this.reportError(error);
      throw error;
    }
  }

  isInitialized(): boolean {
    return this.initialized;
  }

  setLimits(retentionHours: number, maxSamples: number, rollupRetentionDays?: number): void {
    this.retentionHours = normalizePositive(retentionHours, 24);
    this.maxSamples = normalizeMaxSamples(maxSamples);
    if (rollupRetentionDays !== undefined) {
      this.rollupRetentionDays = normalizePositive(rollupRetentionDays, 35);
    }
    if (!this.initialized) {
      return;
    }
    try {
      this.pruneNow();
      this.events = this.retain(this.events);
      this.onPruned(this.getEvents());
    } catch (error) {
      this.reportError(error);
    }
  }

  record(event: HistoryEvent): HistoryEvent {
    if (this.disposed) {
      return event;
    }
    const stored = {
      ...event,
      eventId: event.eventId || randomUUID(),
      sessionId: event.sessionId || this.instanceId,
      segmentId: event.segmentId || this.instanceId,
    };
    if (this.pending.length >= MAX_PENDING_EVENTS) {
      const dropped = this.pending.shift();
      if (dropped) {
        this.events = this.events.filter((record) => record.eventId !== dropped.eventId);
        this.reportError(new Error("History write queue is full; the oldest unsaved event was dropped."));
      }
    }
    this.events.push(stored);
    this.pending.push(stored);
    if (this.pending.length >= MAX_PENDING_EVENTS) {
      this.flushNow();
    }
    return stored;
  }

  getEvents(): HistoryEvent[] {
    return this.events.slice();
  }

  getStorageError(): string | undefined {
    return this.storageError;
  }

  async refresh(): Promise<HistoryEvent[]> {
    this.flushNow();
    try {
      this.pruneNow();
      const merged = new Map(this.loadEvents().map((event) => [event.eventId, event]));
      for (const event of this.pending) {
        merged.set(event.eventId, event);
      }
      this.events = [...merged.values()].sort((a, b) => a.timestamp - b.timestamp);
    } catch (error) {
      this.resetDb();
      this.reportError(error);
      throw error;
    }
    return this.getEvents();
  }

  async getRollups(rangeMs: number): Promise<RollupResult> {
    this.flushNow();
    const db = this.openDb();
    const now = Date.now();
    let since = Number.isFinite(rangeMs) ? now - rangeMs : 0;
    if (!Number.isFinite(rangeMs)) {
      const oldest = db.prepare("SELECT MIN(bucket) AS oldest FROM rollups").get();
      since = typeof oldest?.oldest === "number" ? oldest.oldest : now;
    }
    const bucketMs = rollupBucketMs(now - since);
    const rows = db
      .prepare(
        `SELECT CAST(bucket / ? AS INTEGER) * ? AS b,
           SUM(samples) AS samples, SUM(gaps) AS gaps, SUM(resets) AS resets,
           SUM(rtt_n) AS rtt_n, SUM(rtt_sum) AS rtt_sum, MIN(rtt_min) AS rtt_min, MAX(rtt_max) AS rtt_max,
           SUM(jit_n) AS jit_n, SUM(jit_sum) AS jit_sum, MAX(jit_max) AS jit_max,
           SUM(down_n) AS down_n, SUM(down_sum) AS down_sum, MAX(down_max) AS down_max,
           SUM(up_n) AS up_n, SUM(up_sum) AS up_sum, MAX(up_max) AS up_max,
           SUM(ret_n) AS ret_n, SUM(ret_sum) AS ret_sum, MAX(ret_max) AS ret_max
         FROM rollups WHERE bucket >= ? GROUP BY b ORDER BY b`
      )
      .all(bucketMs, bucketMs, Math.floor(since / MINUTE_MS) * MINUTE_MS);
    const num = (value: unknown): number | undefined => (typeof value === "number" ? value : undefined);
    const avg = (sum: unknown, n: unknown): number | undefined =>
      typeof sum === "number" && typeof n === "number" && n > 0 ? sum / n : undefined;
    const points: RollupPoint[] = rows.map((row) => ({
      timestamp: Number(row.b),
      samples: Number(row.samples),
      gaps: Number(row.gaps),
      resets: Number(row.resets),
      rttN: Number(row.rtt_n),
      jitterN: Number(row.jit_n),
      downN: Number(row.down_n),
      upN: Number(row.up_n),
      retransN: Number(row.ret_n),
      rttAvg: avg(row.rtt_sum, row.rtt_n),
      rttMin: num(row.rtt_min),
      rttMax: num(row.rtt_max),
      jitterAvg: avg(row.jit_sum, row.jit_n),
      jitterMax: num(row.jit_max),
      downAvg: avg(row.down_sum, row.down_n),
      downMax: num(row.down_max),
      upAvg: avg(row.up_sum, row.up_n),
      upMax: num(row.up_max),
      retransAvg: avg(row.ret_sum, row.ret_n),
      retransMax: num(row.ret_max),
    }));
    return { bucketMs, points };
  }

  async getStats(): Promise<HistoryStats> {
    this.flushNow();
    const db = this.openDb();
    const raw = db.prepare("SELECT COUNT(*) AS n, MIN(ts) AS oldest FROM events").get();
    const rollups = db.prepare("SELECT COUNT(*) AS n, MIN(bucket) AS oldest FROM rollups").get();
    const oldest = [raw?.oldest, rollups?.oldest].filter((value): value is number => typeof value === "number");
    let bytes = 0;
    for (const suffix of ["", "-wal"]) {
      try {
        bytes += fs.statSync(path.join(this.directory, DB_FILE + suffix)).size;
      } catch {
        // The WAL file may not exist yet.
      }
    }
    return {
      backend: "sqlite",
      rawEvents: Number(raw?.n ?? 0),
      rollupBuckets: Number(rollups?.n ?? 0),
      oldestTimestamp: oldest.length ? Math.min(...oldest) : undefined,
      bytes,
    };
  }

  async clear(): Promise<void> {
    const db = this.openDb();
    this.transaction(db, () => {
      db.exec("DELETE FROM events; DELETE FROM rollups;");
      // Other windows may hold unsaved events from before the clear; they check this before writing.
      db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('cleared_at', ?)").run(Date.now());
    });
    db.exec("PRAGMA incremental_vacuum");
    this.events = [];
    this.pending = [];
    this.storageError = undefined;
  }

  async flush(): Promise<void> {
    this.flushNow();
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }
    if (this.timer) {
      clearInterval(this.timer);
    }
    this.flushNow();
    this.disposed = true;
    this.resetDb();
  }

  private flushNow(): void {
    if (!this.initialized || this.pending.length === 0 || this.disposed) {
      return;
    }
    const batch = this.pending;
    this.pending = [];
    try {
      const db = this.openDb();
      const shared = this.transaction(db, () => {
        const clearedAt = this.readClearedAt(db);
        // Drop anything recorded before another window (or this one) cleared the history.
        this.insertEvents(db, clearedAt > 0 ? batch.filter((event) => event.timestamp > clearedAt) : batch);
        this.pruneLocked(db);
        const oldest = db.prepare("SELECT MIN(ts) AS oldest FROM events").get()?.oldest;
        return { clearedAt, oldest: typeof oldest === "number" ? oldest : undefined };
      });
      // Reflect the authoritative shared state: other windows may have cleared or pruned rows we still cache.
      const { clearedAt, oldest } = shared;
      this.events = this.retain(
        this.events.filter((event) => event.timestamp > clearedAt && (oldest === undefined || event.timestamp >= oldest))
      );
      this.storageError = undefined;
    } catch (error) {
      const restored = batch.concat(this.pending);
      const dropped = restored.length > MAX_PENDING_EVENTS ? restored.slice(0, restored.length - MAX_PENDING_EVENTS) : [];
      this.pending = restored.slice(-MAX_PENDING_EVENTS);
      if (dropped.length) {
        const droppedIds = new Set(dropped.map((event) => event.eventId));
        this.events = this.events.filter((event) => !droppedIds.has(event.eventId));
      }
      // Reopen the database on the next attempt in case the handle itself is the problem.
      this.resetDb();
      this.reportError(error);
    }
  }

  private openDb(): SqliteDatabase {
    if (this.db) {
      return this.db;
    }
    const sqlite = loadNodeSqlite();
    if (!sqlite) {
      throw new Error("node:sqlite is not available in this Node.js runtime.");
    }
    const db = new sqlite.DatabaseSync(path.join(this.directory, DB_FILE));
    try {
      db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
      // auto_vacuum only takes effect on a brand-new database, so it must precede any table or WAL setup.
      db.exec("PRAGMA auto_vacuum = INCREMENTAL");
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("PRAGMA synchronous = NORMAL");
      db.exec(SCHEMA);
    } catch (error) {
      db.close();
      throw error;
    }
    this.db = db;
    return db;
  }

  private resetDb(): void {
    try {
      this.db?.close();
    } catch {
      // Already closed or broken; either way the next openDb() starts fresh.
    }
    this.db = undefined;
  }

  private transaction<T>(db: SqliteDatabase, action: () => T): T {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = action();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // The transaction may already have been rolled back by SQLite.
      }
      throw error;
    }
  }

  /** Inserts new events and folds only the genuinely new ones into the minute rollups. */
  private insertEvents(db: SqliteDatabase, events: HistoryEvent[]): void {
    const insert = db.prepare(
      `INSERT OR IGNORE INTO events (${EVENT_COLUMNS.join(", ")}) VALUES (${EVENT_COLUMNS.map(() => "?").join(", ")})`
    );
    const added = new Map<number, RollupRow>();
    for (const event of events) {
      const result = insert.run(...eventToParams(event));
      if (Number(result.changes) === 0) {
        continue;
      }
      const bucket = Math.floor(event.timestamp / MINUTE_MS) * MINUTE_MS;
      let row = added.get(bucket);
      if (!row) {
        row = emptyRollup(bucket);
        added.set(bucket, row);
      }
      accumulate(row, event);
    }
    if (added.size === 0) {
      return;
    }
    const select = db.prepare("SELECT * FROM rollups WHERE bucket = ?");
    const upsert = db.prepare(
      `INSERT OR REPLACE INTO rollups (${ROLLUP_COLUMNS.join(", ")}) VALUES (${ROLLUP_COLUMNS.map(() => "?").join(", ")})`
    );
    for (const [bucket, row] of added) {
      const existing = select.get(bucket) as RollupRow | undefined;
      const merged = existing ? mergeRollups(existing, row) : row;
      upsert.run(...ROLLUP_COLUMNS.map((column) => merged[column]));
    }
  }

  private readClearedAt(db: SqliteDatabase): number {
    const value = db.prepare("SELECT value FROM meta WHERE key = 'cleared_at'").get()?.value;
    return typeof value === "number" ? value : 0;
  }

  private pruneNow(): void {
    const db = this.openDb();
    this.transaction(db, () => this.pruneLocked(db));
  }

  private pruneLocked(db: SqliteDatabase): void {
    const now = Date.now();
    let deleted = 0;
    deleted += Number(
      db.prepare("DELETE FROM events WHERE ts < ?").run(now - this.retentionHours * 60 * 60 * 1000).changes
    );
    const sampleCount = Number(db.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'sample'").get()?.n ?? 0);
    if (sampleCount > this.maxSamples) {
      deleted += Number(
        db
          .prepare(
            "DELETE FROM events WHERE event_id IN (SELECT event_id FROM events WHERE kind = 'sample' ORDER BY ts ASC LIMIT ?)"
          )
          .run(sampleCount - this.maxSamples).changes
      );
      // Gaps older than the oldest retained sample have nothing left to annotate.
      deleted += Number(
        db.prepare("DELETE FROM events WHERE ts < (SELECT MIN(ts) FROM events WHERE kind = 'sample')").run().changes
      );
    }
    deleted += Number(
      db.prepare("DELETE FROM rollups WHERE bucket < ?").run(now - this.rollupRetentionDays * DAY_MS).changes
    );
    if (deleted > 0) {
      db.exec("PRAGMA incremental_vacuum(500)");
    }
  }

  private loadEvents(): HistoryEvent[] {
    const cutoff = Date.now() - this.retentionHours * 60 * 60 * 1000;
    const rows = this.openDb().prepare("SELECT * FROM events WHERE ts >= ? ORDER BY ts ASC").all(cutoff);
    const events: HistoryEvent[] = [];
    for (const row of rows) {
      const event = rowToEvent(row);
      if (event) {
        events.push(event);
      }
    }
    return events;
  }

  /**
   * Copies records from the previous per-session JSONL format into the database and returns the files to
   * remove. Re-importing is safe: duplicate event IDs are ignored and rollups only count new rows.
   */
  private importLegacyFiles(): string[] {
    const files = fs.readdirSync(this.directory).filter((file) => LEGACY_FILE_PATTERN.test(file));
    if (files.length === 0) {
      return [];
    }
    const db = this.openDb();
    const imported: HistoryEvent[] = [];
    for (const file of files) {
      let content: string;
      try {
        content = fs.readFileSync(path.join(this.directory, file), "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          continue; // Another window already imported and removed it.
        }
        throw error;
      }
      const lastNewline = content.lastIndexOf("\n");
      // A final line without a newline is an interrupted write and is ignored.
      for (const line of (lastNewline >= 0 ? content.slice(0, lastNewline) : "").split("\n")) {
        if (!line) {
          continue;
        }
        try {
          const event: unknown = JSON.parse(line);
          if (isHistoryEvent(event)) {
            imported.push(event);
          }
        } catch {
          // Skip unreadable lines, as the JSON backend does.
        }
      }
    }
    this.transaction(db, () => this.insertEvents(db, imported));
    return files;
  }

  private removeLegacyFiles(files: string[]): void {
    for (const file of files) {
      try {
        fs.unlinkSync(path.join(this.directory, file));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          this.reportError(error);
        }
      }
    }
  }

  /** Mirrors the database's age and sample limits on the in-memory view. */
  private retain(events: HistoryEvent[]): HistoryEvent[] {
    const cutoff = Date.now() - this.retentionHours * 60 * 60 * 1000;
    const recent = events.filter((event) => event.timestamp >= cutoff);
    const sampleCount = recent.reduce((count, event) => count + (event.kind === "sample" ? 1 : 0), 0);
    let excess = Math.max(0, sampleCount - this.maxSamples);
    if (excess === 0) {
      return recent;
    }
    const retained = recent.filter((event) => !(event.kind === "sample" && excess-- > 0));
    const firstSample = retained.find((event) => event.kind === "sample");
    return firstSample ? retained.filter((event) => event.timestamp >= firstSample.timestamp) : retained;
  }

  private reportError(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.storageError = message;
    this.onError(message);
  }
}

function eventToParams(event: HistoryEvent): unknown[] {
  const sample = event.kind === "sample" ? (event as HistorySample) : undefined;
  const orNull = (value: number | undefined): number | null => (value === undefined ? null : value);
  return [
    event.eventId,
    event.kind,
    event.timestamp,
    event.sessionId,
    event.segmentId,
    sample ? (sample.exact ? 1 : 0) : null,
    sample?.counterReset ? 1 : null,
    orNull(sample?.intervalMs),
    orNull(sample?.rttMs),
    orNull(sample?.jitterMs),
    orNull(sample?.minRttMs),
    orNull(sample?.downBps),
    orNull(sample?.upBps),
    orNull(sample?.intervalRetransmissionPct),
    orNull(sample?.retransmissionPct),
    sample?.totalDownBytes ?? null,
    sample?.totalUpBytes ?? null,
    orNull(sample?.cwnd),
    orNull(sample?.rtoMs),
    orNull(sample?.backoff),
    event.kind === "gap" ? (event as HistoryGap).reason : null,
  ];
}

function rowToEvent(row: Record<string, unknown>): HistoryEvent | undefined {
  const base = {
    eventId: String(row.event_id),
    timestamp: Number(row.ts),
    sessionId: String(row.session_id),
    segmentId: String(row.segment_id),
  };
  if (row.kind === "gap") {
    return row.reason === "no-socket" || row.reason === "error"
      ? { kind: "gap", ...base, reason: row.reason }
      : undefined;
  }
  if (row.kind !== "sample") {
    return undefined;
  }
  // Byte totals stay undefined when stored as NULL so "unavailable" is not mistaken for a real zero.
  const sample = { kind: "sample", ...base, exact: row.exact === 1 } as HistorySample;
  const assign = (key: keyof HistorySample, value: unknown) => {
    if (typeof value === "number") {
      (sample as unknown as Record<string, unknown>)[key] = value;
    }
  };
  if (row.counter_reset === 1) {
    sample.counterReset = true;
  }
  assign("totalDownBytes", row.total_down);
  assign("totalUpBytes", row.total_up);
  assign("intervalMs", row.interval_ms);
  assign("rttMs", row.rtt_ms);
  assign("jitterMs", row.jitter_ms);
  assign("minRttMs", row.min_rtt_ms);
  assign("downBps", row.down_bps);
  assign("upBps", row.up_bps);
  assign("intervalRetransmissionPct", row.interval_retrans_pct);
  assign("retransmissionPct", row.retrans_pct);
  assign("cwnd", row.cwnd);
  assign("rtoMs", row.rto_ms);
  assign("backoff", row.backoff);
  return sample;
}

function emptyRollup(bucket: number): RollupRow {
  return {
    bucket, samples: 0, gaps: 0, resets: 0,
    rtt_n: 0, rtt_sum: 0, rtt_min: null, rtt_max: null,
    jit_n: 0, jit_sum: 0, jit_max: null,
    down_n: 0, down_sum: 0, down_max: null,
    up_n: 0, up_sum: 0, up_max: null,
    ret_n: 0, ret_sum: 0, ret_max: null,
  };
}

function accumulate(row: RollupRow, event: HistoryEvent): void {
  if (event.kind === "gap") {
    row.gaps++;
    return;
  }
  row.samples++;
  if (event.counterReset) {
    row.resets++;
  }
  if (event.rttMs !== undefined) {
    row.rtt_n++;
    row.rtt_sum += event.rttMs;
    row.rtt_min = row.rtt_min === null ? event.rttMs : Math.min(row.rtt_min, event.rttMs);
    row.rtt_max = row.rtt_max === null ? event.rttMs : Math.max(row.rtt_max, event.rttMs);
  }
  if (event.jitterMs !== undefined) {
    row.jit_n++;
    row.jit_sum += event.jitterMs;
    row.jit_max = row.jit_max === null ? event.jitterMs : Math.max(row.jit_max, event.jitterMs);
  }
  if (event.downBps !== undefined) {
    row.down_n++;
    row.down_sum += event.downBps;
    row.down_max = row.down_max === null ? event.downBps : Math.max(row.down_max, event.downBps);
  }
  if (event.upBps !== undefined) {
    row.up_n++;
    row.up_sum += event.upBps;
    row.up_max = row.up_max === null ? event.upBps : Math.max(row.up_max, event.upBps);
  }
  if (event.retransmissionPct !== undefined) {
    row.ret_n++;
    row.ret_sum += event.retransmissionPct;
    row.ret_max = row.ret_max === null ? event.retransmissionPct : Math.max(row.ret_max, event.retransmissionPct);
  }
}

function mergeRollups(existing: RollupRow, added: RollupRow): RollupRow {
  const min = (a: number | null, b: number | null) => (a === null ? b : b === null ? a : Math.min(a, b));
  const max = (a: number | null, b: number | null) => (a === null ? b : b === null ? a : Math.max(a, b));
  return {
    bucket: existing.bucket,
    samples: existing.samples + added.samples,
    gaps: existing.gaps + added.gaps,
    resets: existing.resets + added.resets,
    rtt_n: existing.rtt_n + added.rtt_n,
    rtt_sum: existing.rtt_sum + added.rtt_sum,
    rtt_min: min(existing.rtt_min, added.rtt_min),
    rtt_max: max(existing.rtt_max, added.rtt_max),
    jit_n: existing.jit_n + added.jit_n,
    jit_sum: existing.jit_sum + added.jit_sum,
    jit_max: max(existing.jit_max, added.jit_max),
    down_n: existing.down_n + added.down_n,
    down_sum: existing.down_sum + added.down_sum,
    down_max: max(existing.down_max, added.down_max),
    up_n: existing.up_n + added.up_n,
    up_sum: existing.up_sum + added.up_sum,
    up_max: max(existing.up_max, added.up_max),
    ret_n: existing.ret_n + added.ret_n,
    ret_sum: existing.ret_sum + added.ret_sum,
    ret_max: max(existing.ret_max, added.ret_max),
  };
}

function normalizePositive(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function normalizeMaxSamples(value: number): number {
  return Math.min(MAX_SAMPLES_LIMIT, Math.max(1, Math.floor(normalizePositive(value, 100000))));
}
