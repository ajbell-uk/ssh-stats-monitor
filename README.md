# SSH Stats Monitor

Live RTT, jitter, retransmission and up/down throughput for your **Remote-SSH session**, in the VS Code status bar.

```
◍ 137ms  ↓9.4Mbps  ↑240Kbps
```

Hover for jitter, best-ever RTT, session retransmission rate, congestion window and retransmit timeout. Click it to open the **SSH Stats** panel at the bottom of the window (next to Terminal and Output), which shows live graphs of RTT/jitter, throughput and retransmission with the latest reading alongside. Run **SSH Stats: Show Connection Details** for a text dump in the **SSH Stats** output channel. Run **SSH Stats: Show History** from the Command Palette to review retained samples. The item turns yellow, then red, as the link degrades.

## What it measures

The **SSH tunnel itself** — not your network adapter, and not the remote machine's total traffic.

The extension runs on the *remote* host (`"extensionKind": ["workspace"]`) and reads the Linux kernel's own TCP statistics for the exact socket carrying your session, via `ss -tin`:

| Shown | Source |
|---|---|
| Ping (RTT) | `rtt` — the kernel's smoothed round-trip time |
| Jitter | `rttvar` — RTT variance |
| Retransmission % | `bytes_retrans` / `bytes_sent` — retransmitted bytes divided by bytes sent, not true packet loss |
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

- **Normal** — RTT and retransmission rate below the warning thresholds.
- **Yellow** — RTT ≥ `rttWarnMs` (default 80 ms) or retransmission rate ≥ `lossWarnPct` (default 0.5%).
- **Red** — RTT ≥ `rttCritMs` (default 200 ms), retransmission rate ≥ `lossCritPct` (default 2%), or the retransmit timer has backed off at all.

`backoff` is critical on its own: it means the kernel has hit repeated timeouts and is now waiting seconds-to-minutes between retries. The averaged RTT can still look unremarkable while this is happening.

## Settings

| Setting | Default | |
|---|---|---|
| `sshStats.pollIntervalMs` | `1000` | Sample interval |
| `sshStats.rttWarnMs` | `80` | Yellow above this RTT |
| `sshStats.rttCritMs` | `200` | Red above this RTT |
| `sshStats.lossWarnPct` | `0.5` | Yellow above this retransmission rate |
| `sshStats.lossCritPct` | `2` | Red above this retransmission rate |
| `sshStats.showSpeed` | `true` | Show up/down in the status bar |
| `sshStats.debug` | `false` | Log every poll to the **SSH Stats** output channel (see [Troubleshooting](#troubleshooting)) |
| `sshStats.history.enabled` | `true` | Record metrics locally and enable the history panel |
| `sshStats.history.retentionHours` | `24` | Retain full-resolution samples up to this age |
| `sshStats.history.maxSamples` | `100000` | Maximum retained full-resolution samples |
| `sshStats.history.rollupRetentionDays` | `35` | Retain per-minute rollups this long (SQLite storage only) |

## History storage

History is written on the **remote host** under the extension's VS Code `globalStorageUri`, outside the workspace. It stores metric samples and opaque, randomly generated session IDs only; peer addresses, credentials, workspace content and raw `ss` output are not persisted.

The storage backend is chosen automatically when the extension starts:

- **SQLite** (`history.sqlite`) when the remote server's Node.js provides `node:sqlite` (Node 22.13+; VS Code's remote server bundles a recent enough Node). Full-resolution samples are kept for `retentionHours` / `maxSamples`, and every sample is also folded into a **per-minute rollup** (avg/min/max RTT, avg/max jitter, throughput and retransmission %, sample and gap counts) kept for `rollupRetentionDays` — 35 days by default, which covers four weeks in roughly 10 MB. Writes are batched into transactions in WAL mode, so several windows can share the database.
- **JSON Lines** fallback when `node:sqlite` is unavailable, or SQLite cannot be opened on the host's filesystem. Only full-resolution samples are retained (per-session files, batched, recovering safely from interrupted writes), so history is limited to `retentionHours` / `maxSamples`.

Existing JSON Lines history is imported into SQLite on first start and the old files are removed. The history panel shows which backend is active, along with stored record counts, size and the oldest retained data.

The history panel plots RTT/jitter, download/upload throughput and **retransmission %** (retransmitted bytes divided by bytes sent, not true packet loss). It includes retained-range summaries, estimated-socket markers, and visible gaps for polling errors or missing sockets. The first sample after connecting has no throughput rates until the next sample. Counter resets leave affected rates and retransmission readings missing rather than creating spikes or bridging the chart.

Full-resolution history is pruned to both `sshStats.history.retentionHours` and `sshStats.history.maxSamples`. At the default 1-second poll interval, 100,000 samples is more than 24 hours; faster polling reaches the sample cap sooner and shortens the effective history. Set `sshStats.history.enabled` to `false` to stop recording and disable the panel. Use **Clear History** in the panel to remove persisted data; it asks for confirmation first.

Storage failures are reported in the **SSH Stats** output channel and do not stop live monitoring. Multiple Remote-SSH windows on the same remote host share one SQLite database (`history.sqlite`) under the remote extension storage location, with each record tagged by its session ID. The JSON Lines fallback instead writes a separate per-session file for each session in that location.

## Requirements

- A Remote-SSH window. The status bar item hides itself when there is no SSH socket to read.
- Remote host is Linux with `ss` (iproute2, essentially always present). No root needed.

## Install

Not on the Marketplace. Install the `.vsix` **on the remote host**, either from a GitHub release (below) or by building it yourself.

### From GitHub Releases

1. Open the [Releases page](https://github.com/ajbell-uk/ssh-stats-monitor/releases) and download the `.vsix` attached to the latest release.
2. Connect to your remote host in VS Code (Remote-SSH).
3. Open the Command Palette and run **Extensions: Install from VSIX...**, then pick the downloaded file. While connected to a remote window this installs it on the remote host, which is where the extension needs to run. (The Extensions view's `...` menu has the same **Install from VSIX...** entry.)
4. Run **Developer: Reload Window**.

To install from a terminal on the remote host instead, download the `.vsix` there and use the remote's own CLI:

```sh
gh release download --repo ajbell-uk/ssh-stats-monitor --pattern '*.vsix'
~/.vscode-server/cli/servers/Stable-*/server/bin/code-server --install-extension ./ssh-stats-monitor-*.vsix
```

Check that the extension shows up under **SSH: <host>** in the Extensions view, not just under Local.

### Build from source

Build the `.vsix` and install it **on the remote host**:

```sh
npm ci
npm run deploy                       # compile → package → install on the remote
npm run deploy -- -RemoteHost myhost # non-default host
```

Then run **Developer: Reload Window** in the Remote-SSH window.

`npm run vsix` alone just produces the `.vsix`.

### Two gotchas, if you install by hand

`code --remote ssh-remote+<host> --install-extension` reports success but installs into your **local** extension directory, which does nothing for a workspace-kind extension. The remote's own `code-server` CLI is what writes to `~/.vscode-server/extensions` — that is what [`scripts/deploy.ps1`](scripts/deploy.ps1) drives.

`npm run vsix` compiles and builds the `.vsix` into `dist/vsix/` with [`vsce`](https://github.com/microsoft/vscode-vsce) (`vsce package --no-dependencies`), so it works on any OS. The files that go into the package are listed in `.vscodeignore`.

## Dev Containers over Remote-SSH

A dev container opened from a Remote-SSH window is a *different environment* from the SSH host. The extension runs inside the container, and out of the box it can't see the SSH session:

- the container has its own network namespace, so the host's `sshd` sockets aren't visible to `ss`;
- `SSH_CONNECTION` isn't inherited, because container processes aren't children of the `sshd` shell;
- slim images often lack `ss` (iproute2).

Add this to `.devcontainer/devcontainer.json`:

```jsonc
{
  // Share the SSH host's network namespace so sshd's sockets are visible.
  "runArgs": ["--network=host"],

  // Debian/Ubuntu images; other distros: install the package that provides `ss`.
  // Uses apt-get directly when root, sudo otherwise. If the image has neither
  // (non-root, no sudo), install iproute2 in the Dockerfile instead.
  "postCreateCommand": "command -v ss >/dev/null || { if [ \"$(id -u)\" = 0 ]; then apt-get update && apt-get install -y iproute2; else sudo sh -c 'apt-get update && apt-get install -y iproute2'; fi; }"
}
```

Then install the `.vsix` **inside the container**: while attached to it, run **Extensions: Install from VSIX...** and **Developer: Reload Window**. It should appear under **Dev Container** in the Extensions view. The extension lives in the container's own `~/.vscode-server`, so a rebuild removes it. `customizations.vscode.extensions` only accepts Marketplace IDs, so to reinstall automatically add a step that downloads the release `.vsix` and runs the container's `code-server --install-extension`, as in [From GitHub Releases](#from-github-releases).

### Which socket is read

`SSH_CONNECTION` is what lets the extension pick *your* session exactly, and it isn't available in the container. Don't try to forward it with `"remoteEnv": { "SSH_CONNECTION": "${localEnv:SSH_CONNECTION}" }`: in a Remote-SSH to Dev Containers session `${localEnv:...}` is most likely resolved on the VS Code *client*, not the SSH host, so it passes an empty value (this is unverified; check what **SSH Stats: Show Diagnostics** reports for `SSH_CONNECTION`).

Without it the extension falls back to the busiest established SSH socket and says so in the tooltip. That is the right socket when you are the only SSH session on the host and a guess when others are connected. If you can obtain the real value another way, such as writing it into a file on the host and reading it in a container start script, export it as `SSH_CONNECTION` in the container's environment.

Limitations:

- `--network=host` only shares the SSH host's network on a Linux Docker engine; Docker Desktop's VM doesn't behave this way.
- If the container uses its own network (the default), there is nothing to read and the status bar stays hidden.

If it still doesn't show anything, follow [Troubleshooting](#troubleshooting).

## Troubleshooting

When there is no SSH socket to read, the status bar item **hides itself**, so a misconfiguration looks like nothing happening. To see why:

1. Run **SSH Stats: Show Diagnostics** from the Command Palette. It prints, to the **SSH Stats** output channel, the window's `remoteName` (`ssh-remote` on a host, `dev-container` in a container), whether `SSH_CONNECTION` is set, whether `ss` exists, every established TCP socket the extension can see, and exactly what its own `ss` query returns, with a short guide to reading the result.
2. Open **View → Output** and choose **SSH Stats** in the dropdown. The extension always logs when it activates and whenever its state changes (monitoring a socket, no socket found, `ss` failing).
3. For a per-poll trace, set `"sshStats.debug": true`. Each poll logs how many SSH sockets were found, whether `SSH_CONNECTION` matched, and which socket was picked (`exact` or `guessed`). Turn it off afterwards; it writes a line per poll.

The diagnostics and debug output include peer IP addresses and ports (they are what sockets are matched on), so review them before pasting into a public issue.

To check by hand, run `ss -tin state established '( sport = :ssh )'` in a terminal in the same window. If that prints nothing, the extension has nothing to read either.

## Development

Use Node.js 24 or newer and npm. Packaging works on any OS. `npm run deploy` additionally requires PowerShell and SSH access to the remote host.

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

What none of them do is report **latency, jitter, retransmission and throughput for the SSH connection itself**, which is the thing that actually degrades when a Remote-SSH session gets sluggish.

## Layout

| | |
|---|---|
| [`src/socketStats.ts`](src/socketStats.ts) | Runs and parses `ss -tin`; picks the session's socket |
| [`src/monitor.ts`](src/monitor.ts) | Counter deltas → rates; formatting |
| [`src/history.ts`](src/history.ts) | History types, rollup helpers and the JSON Lines fallback store |
| [`src/sqliteHistory.ts`](src/sqliteHistory.ts) | SQLite store with per-minute rollups for long-term history |
| [`src/historyFactory.ts`](src/historyFactory.ts) | Picks SQLite or JSON storage from the runtime's capabilities |
| [`src/historyPanel.ts`](src/historyPanel.ts) | Secure history webview, as an editor tab and as the compact bottom-panel view |
| [`media/history.js`](media/history.js), [`media/history.css`](media/history.css) | Local charts and VS Code theme styling |
| [`src/extension.ts`](src/extension.ts) | Polling, status bar item, history recording, commands |

Counters are cumulative per socket, so throughput is a delta between polls. A new socket key means the tunnel was re-established, and the baseline is dropped rather than reporting a spike from counters that restarted at zero.

## Licence

MIT — see [LICENSE](LICENSE).
