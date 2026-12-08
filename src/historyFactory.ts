import { HistoryBackend, HistoryEvent, HistoryStore } from "./history";
import { SqliteHistoryStore, loadNodeSqlite } from "./sqliteHistory";

export type HistoryBackendChoice = "auto" | "json";

export interface HistoryStoreOptions {
  directory: string;
  retentionHours: number;
  maxSamples: number;
  rollupRetentionDays: number;
  onError?: (message: string) => void;
  onPruned?: (events: HistoryEvent[]) => void;
  backend?: HistoryBackendChoice;
}

/** True when this Node.js runtime provides node:sqlite (Node 22.13+, or 22.5+ with a flag). */
export function sqliteAvailable(): boolean {
  return loadNodeSqlite() !== undefined;
}

/**
 * Chooses SQLite, which supports weeks of history through rollups, when the runtime provides it,
 * and otherwise the JSON Lines store, which only retains raw samples.
 */
export function createHistoryStore(options: HistoryStoreOptions): HistoryBackend {
  const { directory, retentionHours, maxSamples, onError, onPruned } = options;
  if ((options.backend ?? "auto") === "auto" && sqliteAvailable()) {
    return new SqliteHistoryStore(directory, retentionHours, maxSamples, onError, onPruned, options.rollupRetentionDays);
  }
  return new HistoryStore(directory, retentionHours, maxSamples, onError, onPruned);
}
