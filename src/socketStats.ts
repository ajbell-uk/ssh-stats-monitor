import { execFile } from "child_process";

/** A single established TCP socket as reported by `ss -tin`. */
export interface SocketSample {
  localAddr: string;
  localPort: number;
  peerAddr: string;
  peerPort: number;

  /** Smoothed round-trip time, milliseconds. */
  rttMs?: number;
  /** RTT variance — jitter, milliseconds. */
  rttVarMs?: number;
  /** Lowest RTT the kernel has ever seen on this socket, milliseconds. */
  minRttMs?: number;

  /** Cumulative bytes written by the remote host towards us (our download). */
  bytesSent: number;
  /** Cumulative bytes the remote host has read from us (our upload). */
  bytesReceived: number;
  /** Cumulative bytes retransmitted. */
  bytesRetrans: number;

  cwnd?: number;
  /** Retransmit timeout, milliseconds. Ballooning here means the link is in trouble. */
  rtoMs?: number;
  /** Exponential backoff count. Non-zero means repeated timeouts. */
  backoff?: number;
}

/**
 * `ss` prints one line per connection followed by an indented line of TCP internals.
 * Anything else (the header, stray blanks) is ignored.
 */
export function parseSsOutput(raw: string): SocketSample[] {
  const out: SocketSample[] = [];
  let current: SocketSample | undefined;

  for (const line of raw.split("\n")) {
    if (!line.trim()) {
      continue;
    }

    const isDetailLine = /^\s/.test(line);

    if (!isDetailLine) {
      if (line.startsWith("Recv-Q") || line.startsWith("State")) {
        current = undefined;
        continue;
      }
      const cols = line.trim().split(/\s+/);
      // Recv-Q Send-Q Local:Port Peer:Port [Process...]
      if (cols.length < 4) {
        current = undefined;
        continue;
      }
      const local = splitHostPort(cols[2]);
      const peer = splitHostPort(cols[3]);
      if (!local || !peer) {
        current = undefined;
        continue;
      }
      current = {
        localAddr: local.host,
        localPort: local.port,
        peerAddr: peer.host,
        peerPort: peer.port,
        bytesSent: 0,
        bytesReceived: 0,
        bytesRetrans: 0,
      };
      out.push(current);
      continue;
    }

    if (!current) {
      continue;
    }

    const rtt = /\brtt:([\d.]+)\/([\d.]+)/.exec(line);
    if (rtt) {
      current.rttMs = parseFloat(rtt[1]);
      current.rttVarMs = parseFloat(rtt[2]);
    }
    current.minRttMs = num(line, /\bminrtt:([\d.]+)/) ?? current.minRttMs;
    current.bytesSent = num(line, /\bbytes_sent:(\d+)/) ?? current.bytesSent;
    current.bytesReceived = num(line, /\bbytes_received:(\d+)/) ?? current.bytesReceived;
    current.bytesRetrans = num(line, /\bbytes_retrans:(\d+)/) ?? current.bytesRetrans;
    current.cwnd = num(line, /\bcwnd:(\d+)/) ?? current.cwnd;
    current.rtoMs = num(line, /\brto:(\d+)/) ?? current.rtoMs;
    current.backoff = num(line, /\bbackoff:(\d+)/) ?? current.backoff;
  }

  return out;
}

function num(line: string, re: RegExp): number | undefined {
  const m = re.exec(line);
  return m ? parseFloat(m[1]) : undefined;
}

/** Splits `1.2.3.4:22` and `[::1]:22` alike. */
function splitHostPort(s: string): { host: string; port: number } | undefined {
  const idx = s.lastIndexOf(":");
  if (idx <= 0) {
    return undefined;
  }
  const port = Number(s.slice(idx + 1));
  if (!Number.isFinite(port)) {
    return undefined;
  }
  let host = s.slice(0, idx);
  if (host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1);
  }
  return { host, port };
}

export function readEstablishedSshSockets(): Promise<SocketSample[]> {
  return new Promise((resolve, reject) => {
    execFile(
      "ss",
      ["-tin", "state", "established", "( sport = :ssh )"],
      { timeout: 4000 },
      (err, stdout) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(parseSsOutput(stdout));
      }
    );
  });
}

export interface SessionIdentity {
  clientAddr: string;
  clientPort: number;
  serverAddr: string;
  serverPort: number;
}

/**
 * sshd exports the session's 4-tuple, and the VS Code server inherits it from the
 * shell sshd spawned. That gives us an exact match rather than a guess — important
 * when several Remote-SSH windows are attached to the same box.
 */
export function sessionIdentityFromEnv(env: NodeJS.ProcessEnv = process.env): SessionIdentity | undefined {
  const raw = env.SSH_CONNECTION;
  if (!raw) {
    return undefined;
  }
  const parts = raw.trim().split(/\s+/);
  if (parts.length < 4) {
    return undefined;
  }
  const clientPort = Number(parts[1]);
  const serverPort = Number(parts[3]);
  if (!Number.isFinite(clientPort) || !Number.isFinite(serverPort)) {
    return undefined;
  }
  return { clientAddr: parts[0], clientPort, serverAddr: parts[2], serverPort };
}

/**
 * Pick the socket carrying this session. Falls back to the busiest SSH socket when
 * SSH_CONNECTION was stripped from the environment — with several sessions open that
 * is a heuristic, so callers should say so in the UI.
 */
export function selectSessionSocket(
  sockets: SocketSample[],
  identity: SessionIdentity | undefined
): { socket: SocketSample; exact: boolean } | undefined {
  if (identity) {
    const exact = sockets.find(
      (s) => s.peerPort === identity.clientPort && s.peerAddr === identity.clientAddr
    );
    if (exact) {
      return { socket: exact, exact: true };
    }
  }

  let best: SocketSample | undefined;
  for (const s of sockets) {
    const traffic = s.bytesSent + s.bytesReceived;
    if (!best || traffic > best.bytesSent + best.bytesReceived) {
      best = s;
    }
  }
  return best ? { socket: best, exact: false } : undefined;
}

export function socketKey(s: SocketSample): string {
  return `${s.localAddr}:${s.localPort}|${s.peerAddr}:${s.peerPort}`;
}
