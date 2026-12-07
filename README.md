# SSH Stats Monitor

Live ping, jitter, packet loss and up/down throughput for your **Remote-SSH session**, in the VS Code status bar.

```
◍ 137ms  ↓9.4Mbps  ↑240Kbps
```

Hover for jitter, best-ever RTT, session loss, congestion window and retransmit timeout. Click for a full dump in the **SSH Stats** output channel. The item turns yellow, then red, as the link degrades.

## What it measures

The **SSH tunnel itself** — not your network adapter, and not the remote machine's total traffic.

The extension runs on the *remote* host (`"extensionKind": ["workspace"]`) and reads the Linux kernel's own TCP statistics for the exact socket carrying your session, via `ss -tin`:

| Shown | Source |
|---|---|
| Ping (RTT) | `rtt` — the kernel's smoothed round-trip time |
| Jitter | `rttvar` — RTT variance |
| Packet loss | `bytes_retrans` / `bytes_sent` |
| Down / Up | delta of `bytes_sent` / `bytes_received` between polls |
| Congestion window, RTO, backoff | `cwnd`, `rto`, `backoff` |

The kernel is already tracking all of this for the connection, so **nothing synthetic is transmitted**. There is no bandwidth test and no ICMP ping — no added load on a link that may already be struggling.

Speeds are in bits per second (Kbps/Mbps/Gbps, decimal), the usual way link speed is quoted. Cumulative totals in the tooltip stay in bytes (KB/MB/GB, binary).

### Idle means zero

When the tunnel is idle the speeds read **0**. That is correct, not a bug: throughput only exists while data is actually moving, and this extension refuses to fabricate traffic to produce a number. Latency and loss keep updating regardless — and those, not bandwidth, are what tell you a link is bad.

### Which socket is "mine"?

`sshd` exports the session's 4-tuple as `SSH_CONNECTION`, which the VS Code server inherits from the shell `sshd` spawned. The extension matches on that, so it reads *your* session even with several Remote-SSH windows open on the same box.

If `SSH_CONNECTION` is absent it falls back to the busiest established SSH socket, and says so in the tooltip.

## Status bar colours

- **Normal** — RTT and loss below the warning thresholds.
- **Yellow** — RTT ≥ `rttWarnMs` (default 80 ms) or loss ≥ `lossWarnPct` (default 0.5%).
- **Red** — RTT ≥ `rttCritMs` (default 200 ms), loss ≥ `lossCritPct` (default 2%), or the retransmit timer has backed off at all.

`backoff` is critical on its own: it means the kernel has hit repeated timeouts and is now waiting seconds-to-minutes between retries. The averaged RTT can still look unremarkable while this is happening.

## Settings

| Setting | Default | |
|---|---|---|
| `sshStats.pollIntervalMs` | `1000` | Sample interval |
| `sshStats.rttWarnMs` | `80` | Yellow above this RTT |
| `sshStats.rttCritMs` | `200` | Red above this RTT |
| `sshStats.lossWarnPct` | `0.5` | Yellow above this loss |
| `sshStats.lossCritPct` | `2` | Red above this loss |
| `sshStats.showSpeed` | `true` | Show up/down in the status bar |

## Requirements

- A Remote-SSH window. The status bar item hides itself when there is no SSH socket to read.
- Remote host is Linux with `ss` (iproute2, essentially always present). No root needed.

## Install

Not on the Marketplace. Build the `.vsix` and install it **on the remote host**:

```sh
npm ci
npm run deploy                       # compile → package → install on the remote
npm run deploy -- -RemoteHost myhost # non-default host
```

Then run **Developer: Reload Window** in the Remote-SSH window.

`npm run package` alone just produces the `.vsix`.

### Two gotchas, if you install by hand

`code --remote ssh-remote+<host> --install-extension` reports success but installs into your **local** extension directory, which does nothing for a workspace-kind extension. The remote's own `code-server` CLI is what writes to `~/.vscode-server/extensions` — that is what [`scripts/deploy.ps1`](scripts/deploy.ps1) drives.

The existing [`scripts/package.ps1`](scripts/package.ps1) assembles the `.vsix` directly as an OPC zip. It writes zip entries with explicit forward slashes; .NET Framework's `ZipFile.CreateFromDirectory` emits backslashes, which VS Code cannot read.

## Development

Use Node.js 24 or newer and npm. The existing package and deploy commands also require Windows PowerShell; deploy requires SSH access to the remote host.

```sh
npm ci
npm test       # compile and run unit tests
npm run build  # synthesize project files, compile and run tests
```

Edit `.projenrc.js`, then run `npx projen` to regenerate the managed project files and lockfile. CI checks that generated files are up to date. GitHub Actions also builds a downloadable VSIX artifact on pushes, pull requests and manual runs; it does not publish the extension.

## Prior art

Several extensions cover *part* of this, and may be all you need:

- [show ping](https://marketplace.visualstudio.com/items?itemName=savajols.ping), [ping-endpoint](https://marketplace.visualstudio.com/items?itemName=khe817.ping-endpoint) — ping a host, online/offline in the status bar.
- [remote-latency](https://marketplace.visualstudio.com/items?itemName=joshoy.remote-latency) — latency to the remote workspace.
- [Monitor Pro](https://github.com/nexmoe/vscode-monitor-pro) — remote machine resource monitoring, Remote-SSH aware.
- [Stats Bar](https://marketplace.visualstudio.com/items?itemName=njzy.stats-bar), [Resource Monitor](https://marketplace.visualstudio.com/items?itemName=vscode-resource-monitor.vscode-resource-monitor) — system stats including network, but for the **local** machine.

VS Code's built-in remote indicator also measures latency and warns when it is very high.

What none of them do is report **latency, jitter, loss and throughput for the SSH connection itself**, which is the thing that actually degrades when a Remote-SSH session gets sluggish.

## Layout

| | |
|---|---|
| [`src/socketStats.ts`](src/socketStats.ts) | Runs and parses `ss -tin`; picks the session's socket |
| [`src/monitor.ts`](src/monitor.ts) | Counter deltas → rates; formatting |
| [`src/extension.ts`](src/extension.ts) | Status bar item, colours, tooltip, output channel |

Counters are cumulative per socket, so throughput is a delta between polls. A new socket key means the tunnel was re-established, and the baseline is dropped rather than reporting a spike from counters that restarted at zero.

## Licence

MIT — see [LICENSE](LICENSE).
