import { randomUUID } from "crypto";
import { promises as fs } from "fs";
import * as path from "path";
import { Reading } from "./monitor";

export type HistoryGapReason = "no-socket" | "error";

export interface HistorySample {
  kind: "sample";
  eventId: string;
  timestamp: number;
  sessionId: string;
  segmentId: string;
  exact: boolean;
  counterReset?: boolean;
  intervalMs?: number;
  rttMs?: number;
  jitterMs?: number;
  minRttMs?: number;
  downBps?: number;
  upBps?: number;
  intervalRetransmissionPct?: number;
  retransmissionPct?: number;
  totalDownBytes?: number;
  totalUpBytes?: number;
  cwnd?: number;
  rtoMs?: number;
  backoff?: number;
}

export interface HistoryGap {
  kind: "gap";
  eventId: string;
  timestamp: number;
  sessionId: string;
  segmentId: string;
  reason: HistoryGapReason;
}

export type HistoryEvent = HistorySample | HistoryGap;

const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const FLUSH_INTERVAL_MS = 3000;
const MAX_PENDING_EVENTS = 500;
const MAX_SAMPLES_LIMIT = 1_000_000;
const LOCK_STALE_MS = 30_000;

export function sampleFromReading(reading: Reading, timestamp: number): HistorySample {
  const sample: HistorySample = {
    kind: "sample",
    eventId: randomUUID(),
    timestamp,
    sessionId: reading.sessionId,
    segmentId: reading.sessionId,
    exact: reading.exact,
  };
  assignIfDefined(sample, "totalDownBytes", reading.totalDownBytes);
  assignIfDefined(sample, "totalUpBytes", reading.totalUpBytes);
  assignIfDefined(sample, "intervalMs", reading.intervalMs);
  assignIfDefined(sample, "rttMs", reading.rttMs);
  assignIfDefined(sample, "jitterMs", reading.jitterMs);
  assignIfDefined(sample, "minRttMs", reading.minRttMs);
  if (reading.hasRates) {
    assignIfDefined(sample, "downBps", reading.downBps);
    assignIfDefined(sample, "upBps", reading.upBps);
  }
  if (reading.counterReset) {
    sample.counterReset = true;
  } else {
    assignIfDefined(sample, "intervalRetransmissionPct", reading.lossPct);
    assignIfDefined(sample, "retransmissionPct", reading.lifetimeLossPct);
  }
  assignIfDefined(sample, "cwnd", reading.cwnd);
  assignIfDefined(sample, "rtoMs", reading.rtoMs);
  assignIfDefined(sample, "backoff", reading.backoff);
  return sample;
}

function assignIfDefined<K extends keyof HistorySample>(
  target: HistorySample,
  key: K,
  value: HistorySample[K] | undefined
): void {
  if (value !== undefined) {
    target[key] = value;
  }
}

export class HistoryStore {
  private readonly instanceId = randomUUID();
  private events: HistoryEvent[] = [];
  private pending: HistoryEvent[] = [];
  private timer?: NodeJS.Timeout;
  private initialized = false;
  private disposed = false;
  private storageError?: string;
  private retentionHours: number;
  private maxSamples: number;
  private clearing = false;
  private flushInFlight?: Promise<void>;
  private initializeInFlight?: Promise<void>;

  constructor(
    private readonly directory: string,
    retentionHours: number,
    maxSamples: number,
    private readonly onError: (message: string) => void = () => undefined,
    private readonly onPruned: (events: HistoryEvent[]) => void = () => undefined
  ) {
    this.retentionHours = normalizePositive(retentionHours, 24);
    this.maxSamples = normalizeMaxSamples(maxSamples);
  }

  async initialize(): Promise<void> {
    if (this.disposed || this.initialized) return;
    if (this.initializeInFlight) return this.initializeInFlight;
    if (!this.timer) {
      this.timer = setInterval(() => {
        if (this.initialized) {
          void this.flush();
        } else {
          void this.initialize().catch(() => undefined);
        }
      }, FLUSH_INTERVAL_MS);
      this.timer.unref();
    }
    const operation = this.initializeOnce();
    this.initializeInFlight = operation;
    try {
      await operation;
    } finally {
      this.initializeInFlight = undefined;
    }
  }

  private async initializeOnce(): Promise<void> {
    try {
      await fs.mkdir(this.directory, { recursive: true });
      await this.prune();
      const current = new Map(this.events.map((event) => [event.eventId, event]));
      for (const event of this.pending) {
        current.set(event.eventId, event);
      }
      this.events = [...current.values()].sort((a, b) => a.timestamp - b.timestamp);
      if (this.disposed) {
        return;
      }
      this.initialized = true;
      this.storageError = undefined;
      this.onPruned(this.getEvents());
    } catch (error) {
      this.reportError(error);
      throw error;
    }
  }

  isInitialized(): boolean {
    return this.initialized;
  }

  setLimits(retentionHours: number, maxSamples: number): void {
    this.retentionHours = normalizePositive(retentionHours, 24);
    this.maxSamples = normalizeMaxSamples(maxSamples);
    void this.prune().catch((error: unknown) => this.reportError(error));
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
      void this.flush();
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
    await this.flush();
    await this.prune();
    return this.getEvents();
  }

  async clear(): Promise<void> {
    const cutoff = Date.now();
    this.clearing = true;
    try {
      await this.flushInFlight;
      await this.withLock(async () => {
        await fs.writeFile(path.join(this.directory, ".history-cleared"), String(cutoff), "utf8");
        this.events = (await this.readAllFiles()).filter((event) => event.timestamp > cutoff);
        await this.writeRetained(this.events);
        this.pending = this.pending.filter((event) => event.timestamp > cutoff);
        this.mergePending();
      });
      this.storageError = undefined;
    } finally {
      this.clearing = false;
    }
    await this.flush();
  }

  async flush(): Promise<void> {
    if (this.flushInFlight) {
      return this.flushInFlight;
    }
    if (!this.initialized || this.pending.length === 0 || this.disposed || this.clearing) {
      return;
    }
    const operation = this.flushBatch();
    this.flushInFlight = operation;
    try {
      await operation;
    } finally {
      if (this.flushInFlight === operation) {
        this.flushInFlight = undefined;
      }
    }
  }

  private async flushBatch(): Promise<void> {
    let batch = this.pending;
    this.pending = [];
    try {
      await this.withLock(async () => {
        const clearedAt = await this.clearedAt();
        const existing = await this.readAllFiles();
        const existingIds = new Set(existing.map((event) => event.eventId));
        batch = batch.filter((event) => event.timestamp > clearedAt && !existingIds.has(event.eventId));
        this.pending = this.pending.filter((event) => event.timestamp > clearedAt);
        const bySession = new Map<string, HistoryEvent[]>();
        for (const event of batch) {
          const records = bySession.get(event.sessionId) ?? [];
          records.push(event);
          bySession.set(event.sessionId, records);
        }
        for (const [sessionId, records] of bySession) {
          await fs.appendFile(
            this.filePath(sessionId),
            records.map((record) => JSON.stringify(record)).join("\n") + "\n",
            "utf8"
          );
        }
        this.events = await this.readAllFiles();
        const pruned = this.shouldPrune(this.events);
        if (pruned) {
          await this.pruneLocked();
        }
        this.mergePending();
        this.storageError = undefined;
        if (pruned) this.onPruned(this.getEvents());
      });
    } catch (error) {
      const restored = batch.concat(this.pending);
      const dropped = restored.length > MAX_PENDING_EVENTS ? restored.slice(0, restored.length - MAX_PENDING_EVENTS) : [];
      this.pending = restored.slice(-MAX_PENDING_EVENTS);
      if (dropped.length) {
        const droppedIds = new Set(dropped.map((event) => event.eventId));
        this.events = this.events.filter((event) => !droppedIds.has(event.eventId));
      }
      this.reportError(error);
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }
    if (this.timer) {
      clearInterval(this.timer);
    }
    await this.initializeInFlight?.catch(() => undefined);
    await this.flush();
    if (this.pending.length && !this.storageError) await this.flush();
    this.disposed = true;
  }

  private async prune(): Promise<void> {
    await this.withLock(async () => {
      this.events = await this.readAllFiles();
      const pruned = this.shouldPrune(this.events);
      if (pruned) {
        await this.pruneLocked();
      }
      this.mergePending();
      if (pruned) this.onPruned(this.getEvents());
    });
  }

  private mergePending(): void {
    const events = new Map(this.events.map((event) => [event.eventId, event]));
    for (const event of this.pending) events.set(event.eventId, event);
    this.events = [...events.values()].sort((a, b) => a.timestamp - b.timestamp);
  }

  private async clearedAt(): Promise<number> {
    try {
      const value = Number(await fs.readFile(path.join(this.directory, ".history-cleared"), "utf8"));
      return Number.isFinite(value) ? value : 0;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
      throw error;
    }
  }

  private async pruneLocked(): Promise<void> {
    const retained = this.retain(this.events);
    await this.writeRetained(retained);
    this.events = retained;
  }

  private async writeRetained(retained: HistoryEvent[]): Promise<void> {
    const keepBySession = new Map<string, HistoryEvent[]>();
    for (const event of retained) {
      const records = keepBySession.get(event.sessionId) ?? [];
      records.push(event);
      keepBySession.set(event.sessionId, records);
    }

    const existing = await this.sessionFiles();
    for (const file of existing) {
      const sessionId = file.slice(0, -".jsonl".length);
      const records = keepBySession.get(sessionId);
      const filePath = path.join(this.directory, file);
      if (!records?.length) {
        await fs.unlink(filePath);
      } else {
        const tempPath = `${filePath}.${randomUUID()}.tmp`;
        await fs.writeFile(tempPath, records.map((record) => JSON.stringify(record)).join("\n") + "\n", "utf8");
        await fs.rename(tempPath, filePath);
      }
    }
  }

  private retain(events: HistoryEvent[]): HistoryEvent[] {
    const cutoff = Date.now() - Math.max(1, this.retentionHours) * 60 * 60 * 1000;
    const recent = events.filter((event) => event.timestamp >= cutoff);
    const sampleCount = recent.reduce((count, event) => count + (event.kind === "sample" ? 1 : 0), 0);
    const excess = Math.max(0, sampleCount - Math.max(1, Math.floor(this.maxSamples)));
    let remaining = excess;
    const retained: HistoryEvent[] = [];
    for (const event of recent) {
      if (event.kind === "sample" && remaining > 0) {
        remaining--;
      } else {
        retained.push(event);
      }
    }
    const firstSample = retained.find((event) => event.kind === "sample");
    const fromFirstSample = excess > 0 && firstSample
      ? retained.filter((event) => event.timestamp >= firstSample.timestamp)
      : retained;
    return fromFirstSample.slice(-Math.max(2, Math.floor(this.maxSamples) * 2));
  }

  private shouldPrune(events: HistoryEvent[]): boolean {
    const cutoff = Date.now() - Math.max(1, this.retentionHours) * 60 * 60 * 1000;
    let samples = 0;
    if (events.length > Math.max(2, Math.floor(this.maxSamples) * 2)) return true;
    for (const event of events) {
      if (event.timestamp < cutoff) {
        return true;
      }
      if (event.kind === "sample" && ++samples > Math.max(1, Math.floor(this.maxSamples))) {
        return true;
      }
    }
    return false;
  }

  private async readAllFiles(): Promise<HistoryEvent[]> {
    const files = await this.sessionFiles();
    const events: HistoryEvent[] = [];
    for (const file of files) {
      const filePath = path.join(this.directory, file);
      const content = await fs.readFile(filePath, "utf8");
      const lastNewline = content.lastIndexOf("\n");
      if (lastNewline >= 0 && lastNewline !== content.length - 1) {
        await fs.truncate(filePath, Buffer.byteLength(content.slice(0, lastNewline + 1), "utf8"));
      } else if (lastNewline < 0 && content.length > 0) {
        await fs.truncate(filePath, 0);
      }
      const complete = lastNewline >= 0 ? content.slice(0, lastNewline) : "";
      for (const line of complete.split("\n")) {
        if (!line) {
          continue;
        }
        try {
          const event: unknown = JSON.parse(line);
          if (isHistoryEvent(event)) {
            events.push(event);
          } else {
            this.reportError(new Error(`Ignoring invalid history record in ${file}`));
          }
        } catch {
          this.reportError(new Error(`Ignoring invalid history record in ${file}`));
        }
      }
    }
    const unique = new Map<string, HistoryEvent>();
    for (const event of events) {
      if (!unique.has(event.eventId)) {
        unique.set(event.eventId, event);
      }
    }
    return [...unique.values()].sort((a, b) => a.timestamp - b.timestamp);
  }

  private async sessionFiles(): Promise<string[]> {
    const files = await fs.readdir(this.directory);
    return files.filter((file) => SESSION_ID_PATTERN.test(file.slice(0, -".jsonl".length)) && file.endsWith(".jsonl"));
  }

  private filePath(sessionId: string): string {
    const safeId = SESSION_ID_PATTERN.test(sessionId) ? sessionId : this.instanceId;
    return path.join(this.directory, `${safeId}.jsonl`);
  }

  private async withLock<T>(action: () => Promise<T>): Promise<T> {
    const lockPath = path.join(this.directory, ".history.lock");
    const deadline = Date.now() + 10_000;
    let handle: fs.FileHandle | undefined;
    while (!handle) {
      try {
        handle = await fs.open(lockPath, "wx");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
          throw error;
        }
        try {
          const stat = await fs.stat(lockPath);
          if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
            const pid = Number(await fs.readFile(lockPath, "utf8"));
            let alive = Number.isInteger(pid) && pid > 0;
            if (alive) {
              try {
                process.kill(pid, 0);
              } catch (pidError) {
                if ((pidError as NodeJS.ErrnoException).code === "ESRCH") alive = false;
              }
            }
            if (!alive) {
              const current = await fs.stat(lockPath);
              if (current.ino === stat.ino) await fs.unlink(lockPath);
              continue;
            }
          }
        } catch (statError) {
          if ((statError as NodeJS.ErrnoException).code === "ENOENT") {
            continue;
          }
          throw statError;
        }
        if (Date.now() >= deadline) {
          throw new Error("Timed out waiting for the history storage lock.");
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    try {
      await handle.writeFile(String(process.pid), "utf8");
      return await action();
    } finally {
      const owned = await handle.stat();
      await handle.close();
      const current = await fs.stat(lockPath).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw error;
        }
        return undefined;
      });
      if (current && current.ino === owned.ino) await fs.unlink(lockPath);
    }
  }

  private reportError(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.storageError = message;
    this.onError(message);
  }
}

function isHistoryEvent(value: unknown): value is HistoryEvent {
  if (!value || typeof value !== "object") {
    return false;
  }
  const event = value as Partial<HistoryEvent>;
  if (
    typeof event.eventId !== "string" ||
    !SESSION_ID_PATTERN.test(event.eventId) ||
    typeof event.timestamp !== "number" ||
    !Number.isFinite(event.timestamp) ||
    typeof event.sessionId !== "string" ||
    !SESSION_ID_PATTERN.test(event.sessionId) ||
    typeof event.segmentId !== "string" ||
    !SESSION_ID_PATTERN.test(event.segmentId)
  ) {
    return false;
  }
  if (event.kind === "gap") {
    return event.reason === "no-socket" || event.reason === "error";
  }
  if (event.kind !== "sample" || typeof event.exact !== "boolean") {
    return false;
  }
  const sample = event as Partial<HistorySample>;
  if (sample.counterReset !== undefined && typeof sample.counterReset !== "boolean") {
    return false;
  }
  return (
    [
      sample.totalDownBytes,
      sample.totalUpBytes,
      sample.intervalMs,
      sample.rttMs,
      sample.jitterMs,
      sample.minRttMs,
      sample.downBps,
      sample.upBps,
      sample.intervalRetransmissionPct,
      sample.retransmissionPct,
      sample.cwnd,
      sample.rtoMs,
      sample.backoff,
    ].every(
      (number) => number === undefined || (typeof number === "number" && Number.isFinite(number) && number >= 0)
    )
  );
}

function normalizePositive(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function normalizeMaxSamples(value: number): number {
  return Math.min(MAX_SAMPLES_LIMIT, Math.max(1, Math.floor(normalizePositive(value, 100000))));
}
