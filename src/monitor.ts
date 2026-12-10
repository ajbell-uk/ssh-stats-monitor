import { randomUUID } from "crypto";
import {
  SocketSample,
  readEstablishedSshSockets,
  selectSessionSocket,
  sessionIdentityFromEnv,
  socketKey,
} from "./socketStats";

export interface Reading {
  /** Throughput of the tunnel, bytes per second, measured over the last interval. */
  downBps?: number;
  upBps?: number;
  /** Undefined on the first tick after (re)connect, when there is no baseline yet. */
  hasRates: boolean;
  counterReset?: boolean;
  intervalMs?: number;
  /** Opaque identifier for this socket's history; never contains its addresses. */
  sessionId: string;

  rttMs?: number;
  jitterMs?: number;
  minRttMs?: number;

  /** Retransmission rate over the last interval, percent. */
  lossPct?: number;
  /** Retransmission rate over the life of the connection, percent. */
  lifetimeLossPct?: number;

  cwnd?: number;
  rtoMs?: number;
  backoff?: number;

  totalDownBytes?: number;
  totalUpBytes?: number;

  /** False when we had to guess which socket is ours. */
  exact: boolean;
  peer: string;
}

interface Baseline {
  key: string;
  atMs: number;
  bytesSent?: number;
  bytesReceived?: number;
  bytesRetrans?: number;
}

export type MonitorState =
  | { kind: "reading"; reading: Reading }
  | { kind: "no-socket" }
  | { kind: "error"; message: string };

/**
 * `ss` counters are cumulative per socket, so throughput is a delta between polls.
 * A new socket key means the tunnel was re-established — drop the baseline rather
 * than reporting a nonsense spike from counters that restarted at zero.
 */
export class SshMonitor {
  private baseline?: Baseline;
  private socketKey?: string;
  private sessionId?: string;

  /** Optional sink for verbose per-poll diagnostics (enabled by `sshStats.debug`). */
  debug?: (message: string) => void;

  constructor(private readonly readSockets = readEstablishedSshSockets) {}

  async poll(nowMs: number): Promise<MonitorState> {
    let sockets: SocketSample[];
    try {
      sockets = await this.readSockets();
    } catch (e) {
      this.baseline = undefined;
      this.socketKey = undefined;
      this.sessionId = undefined;
      return { kind: "error", message: e instanceof Error ? e.message : String(e) };
    }

    const identity = sessionIdentityFromEnv();
    const picked = selectSessionSocket(sockets, identity);
    this.debug?.(
      `poll: ${sockets.length} established socket(s) with local port ssh` +
        (sockets.length ? ` [${sockets.map((x) => `${x.peerAddr}:${x.peerPort}`).join(", ")}]` : "") +
        `; SSH_CONNECTION ${identity ? `client=${identity.clientAddr}:${identity.clientPort}` : "unset/unparseable"}` +
        `; ${picked ? `picked ${picked.socket.peerAddr}:${picked.socket.peerPort} (${picked.exact ? "exact" : "guessed"})` : "no match"}`
    );
    if (!picked) {
      this.baseline = undefined;
      this.socketKey = undefined;
      this.sessionId = undefined;
      return { kind: "no-socket" };
    }

    const s = picked.socket;
    const key = socketKey(s);
    if (this.socketKey !== key) {
      this.socketKey = key;
      this.sessionId = randomUUID();
    }
    const sessionId = this.sessionId ?? (this.sessionId = randomUUID());
    const prev = this.baseline;

    const reading: Reading = {
      hasRates: false,
      sessionId,
      rttMs: s.rttMs,
      jitterMs: s.rttVarMs,
      minRttMs: s.minRttMs,
      cwnd: s.cwnd,
      rtoMs: s.rtoMs,
      backoff: s.backoff,
      totalDownBytes: s.bytesSent,
      totalUpBytes: s.bytesReceived,
      lifetimeLossPct: s.bytesSent !== undefined && s.bytesSent > 0 && s.bytesRetrans !== undefined
        ? (s.bytesRetrans / s.bytesSent) * 100 : undefined,
      exact: picked.exact,
      peer: `${s.peerAddr}:${s.peerPort}`,
    };

    if (prev && prev.key === key && nowMs > prev.atMs) {
      const secs = (nowMs - prev.atMs) / 1000;
      const dDown = delta(s.bytesSent, prev.bytesSent);
      const dUp = delta(s.bytesReceived, prev.bytesReceived);
      const dRetrans = delta(s.bytesRetrans, prev.bytesRetrans);

      // Counters only ever climb; a negative delta means they were reset under us.
      if ([dDown, dUp, dRetrans].some((value) => value !== undefined && value < 0)) {
        reading.counterReset = true;
        reading.lifetimeLossPct = undefined;
      } else {
        if (dDown !== undefined) reading.downBps = dDown / secs;
        if (dUp !== undefined) reading.upBps = dUp / secs;
        reading.hasRates = reading.downBps !== undefined || reading.upBps !== undefined;
        if (reading.hasRates) reading.intervalMs = nowMs - prev.atMs;
        if (dDown !== undefined && dDown > 0 && dRetrans !== undefined) {
          reading.lossPct = (dRetrans / dDown) * 100;
        }
      }
    }

    function delta(current: number | undefined, previous: number | undefined): number | undefined {
      return current === undefined || previous === undefined ? undefined : current - previous;
    }

    this.baseline = {
      key,
      atMs: nowMs,
      bytesSent: s.bytesSent,
      bytesReceived: s.bytesReceived,
      bytesRetrans: s.bytesRetrans,
    };

    return { kind: "reading", reading };
  }
}

/**
 * Link speeds are quoted in bits, and in decimal multiples — 1 Mbps is 1,000,000 bits,
 * not 1,048,576. Byte totals elsewhere stay binary, which is the usual split.
 */
export function formatBitrate(bytesPerSec: number): string {
  const bits = bytesPerSec * 8;
  if (bits < 1000) {
    return `${Math.round(bits)}bps`;
  }
  const units = ["Kbps", "Mbps", "Gbps"];
  let v = bits / 1000;
  let i = 0;
  while (v >= 1000 && i < units.length - 1) {
    v /= 1000;
    i++;
  }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)}${units[i]}`;
}

export function formatBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = bytes;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}
