import { randomUUID } from "crypto";
import * as vscode from "vscode";
import { MonitorState, Reading, SshMonitor, formatBitrate, formatBytes } from "./monitor";
import { HistoryBackend, HistoryEvent, sampleFromReading } from "./history";
import { createHistoryStore } from "./historyFactory";
import { HistoryPanel } from "./historyPanel";
import { collectDiagnostics } from "./diagnostics";

let timer: NodeJS.Timeout | undefined;
let output: vscode.OutputChannel | undefined;
let latest: MonitorState | undefined;
let historyStore: HistoryBackend | undefined;
let historyPanel: HistoryPanel | undefined;
let lastHistoryError: string | undefined;
let activeSessionId: string | undefined;
let lastGapKind: "no-socket" | "error" | undefined;
let historyConfiguration: Promise<void> | undefined;
let lastStateSignature: string | undefined;

function log(message: string): void {
  output?.appendLine(`[${new Date().toISOString()}] ${message}`);
}

/** Logs when what the monitor sees changes, so a silent hidden status bar still leaves a trail. */
function logStateChange(state: MonitorState): void {
  const signature =
    state.kind === "reading"
      ? `reading:${state.reading.exact}:${state.reading.peer}`
      : state.kind === "error"
      ? `error:${state.message}`
      : state.kind;
  if (signature === lastStateSignature) {
    return;
  }
  lastStateSignature = signature;
  if (state.kind === "reading") {
    log(`monitoring ${state.reading.peer} (${state.reading.exact ? "exact match via SSH_CONNECTION" : "guessed: SSH_CONNECTION unavailable"})`);
  } else if (state.kind === "error") {
    log(`cannot read sockets: ${state.message} — run "SSH Stats: Show Diagnostics"`);
  } else {
    log('no established SSH socket found — status bar hidden. Run "SSH Stats: Show Diagnostics" for details.');
  }
}

export async function activate(context: vscode.ExtensionContext) {
  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 1000);
  item.command = "sshStats.showPanel";
  context.subscriptions.push(item);

  output = vscode.window.createOutputChannel("SSH Stats");
  context.subscriptions.push(output);

  historyPanel = new HistoryPanel(context, () => historyStore, () => cfg("history.enabled", true), reportHistoryError);
  context.subscriptions.push(
    vscode.commands.registerCommand("sshStats.showHistory", () => historyPanel?.open()),
    vscode.commands.registerCommand("sshStats.showPanel", () =>
      vscode.commands.executeCommand("sshStats.livePanel.focus")
    ),
    vscode.window.registerWebviewViewProvider("sshStats.livePanel", historyPanel.viewProvider(), {
      webviewOptions: { retainContextWhenHidden: true },
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("sshStats.showDetails", () => {
      output?.show(true);
      output?.appendLine(describe(latest));
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("sshStats.showDiagnostics", async () => {
      output?.show(true);
      const version = String(context.extension.packageJSON.version ?? "unknown");
      log("diagnostics:\n" + (await collectDiagnostics(vscode.env.remoteName, version)));
    })
  );

  const monitor = new SshMonitor();
  const applyDebug = () => {
    monitor.debug = cfg("debug", false) ? log : undefined;
  };
  applyDebug();
  log(`activated (remoteName=${vscode.env.remoteName ?? "none"}, SSH_CONNECTION ${process.env.SSH_CONNECTION ? "set" : "unset"})`);
  let inFlight = false;

  void configureHistory(context);

  const tick = async () => {
    if (inFlight) {
      return;
    }
    inFlight = true;
    try {
      const sampledAt = Date.now();
      latest = await monitor.poll(sampledAt);
      logStateChange(latest);
      render(item, latest);
      recordHistory(latest, sampledAt);
    } finally {
      inFlight = false;
    }
  };

  const schedule = () => {
    if (timer) {
      clearInterval(timer);
    }
    const ms = cfg<number>("pollIntervalMs", 1000);
    timer = setInterval(tick, Math.max(250, ms));
  };

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("sshStats")) {
        applyDebug();
        schedule();
        void configureHistory(context);
        void tick();
      }
    })
  );

  context.subscriptions.push({
    dispose: () => {
      if (timer) {
        clearInterval(timer);
      }
    },
  });

  schedule();
  void tick();
}

export function deactivate() {
  if (timer) {
    clearInterval(timer);
  }
  return historyStore?.dispose();
}

function cfg<T>(key: string, fallback: T): T {
  return vscode.workspace.getConfiguration("sshStats").get<T>(key, fallback);
}

type Severity = "ok" | "warn" | "crit";

function severityOf(r: Reading): Severity {
  const rttWarn = cfg("rttWarnMs", 80);
  const rttCrit = cfg("rttCritMs", 200);
  const lossWarn = cfg("lossWarnPct", 0.5);
  const lossCrit = cfg("lossCritPct", 2);

  const loss = r.lossPct ?? r.lifetimeLossPct;

  // A backed-off retransmit timer means the kernel has all but given up on the link;
  // that outranks whatever the averaged RTT currently reads.
  if ((r.backoff ?? 0) > 0) {
    return "crit";
  }
  if ((r.rttMs !== undefined && r.rttMs >= rttCrit) || (loss !== undefined && loss >= lossCrit)) {
    return "crit";
  }
  if ((r.rttMs !== undefined && r.rttMs >= rttWarn) || (loss !== undefined && loss >= lossWarn)) {
    return "warn";
  }
  return "ok";
}

function render(item: vscode.StatusBarItem, state: MonitorState | undefined) {
  if (!state || state.kind !== "reading") {
    item.hide();
    return;
  }

  const r = state.reading;
  const sev = severityOf(r);
  const icon = sev === "crit" ? "$(error)" : sev === "warn" ? "$(warning)" : "$(pulse)";

  const parts: string[] = [icon];
  parts.push(r.rttMs !== undefined ? `${Math.round(r.rttMs)}ms` : "—");

  if (cfg("showSpeed", true)) {
    parts.push(`$(arrow-down)${formatBitrate(r.downBps ?? 0)}`);
    parts.push(`$(arrow-up)${formatBitrate(r.upBps ?? 0)}`);
  }

  item.text = parts.join(" ");
  item.backgroundColor =
    sev === "crit"
      ? new vscode.ThemeColor("statusBarItem.errorBackground")
      : sev === "warn"
      ? new vscode.ThemeColor("statusBarItem.warningBackground")
      : undefined;

  item.tooltip = tooltip(r);
  item.show();
}

function tooltip(r: Reading): vscode.MarkdownString {
  const md = new vscode.MarkdownString();
  md.supportThemeIcons = true;
  md.appendMarkdown(`**SSH tunnel — ${r.peer}**\n\n`);

  const rows: [string, string][] = [];
  rows.push(["Ping (RTT)", r.rttMs !== undefined ? `${r.rttMs.toFixed(1)} ms` : "—"]);
  rows.push(["Jitter", r.jitterMs !== undefined ? `${r.jitterMs.toFixed(1)} ms` : "—"]);
  rows.push(["Best ever", r.minRttMs !== undefined ? `${r.minRttMs.toFixed(1)} ms` : "—"]);
  rows.push([
    "Retransmission (interval)",
    r.lossPct !== undefined ? `${r.lossPct.toFixed(2)} %` : "—",
  ]);
  rows.push([
    "Retransmission (session)",
    r.lifetimeLossPct !== undefined ? `${r.lifetimeLossPct.toFixed(2)} %` : "—",
  ]);
  rows.push(["Down", `${formatBitrate(r.downBps ?? 0)}  (${formatBytes(r.totalDownBytes ?? 0)} total)`]);
  rows.push(["Up", `${formatBitrate(r.upBps ?? 0)}  (${formatBytes(r.totalUpBytes ?? 0)} total)`]);
  rows.push(["Congestion window", r.cwnd !== undefined ? String(r.cwnd) : "—"]);
  rows.push(["Retransmit timeout", r.rtoMs !== undefined ? `${r.rtoMs} ms` : "—"]);

  md.appendMarkdown("| | |\n|---|---|\n");
  for (const [k, v] of rows) {
    md.appendMarkdown(`| ${k} | ${v} |\n`);
  }

  if ((r.backoff ?? 0) > 0) {
    md.appendMarkdown(
      `\n$(error) **Retransmit timer has backed off ${r.backoff}×.** The kernel is waiting ` +
        `${r.rtoMs ?? 0} ms between retries — this link is barely passing traffic.\n`
    );
  }
  if (!r.exact) {
    md.appendMarkdown(
      `\n_Could not read \`SSH_CONNECTION\`; showing the busiest SSH socket, which may ` +
        `belong to another session._\n`
    );
  }
  md.appendMarkdown(`\nClick to open the live metrics panel.`);
  return md;
}

function describe(state: MonitorState | undefined): string {
  const stamp = new Date().toISOString();
  if (!state) {
    return `[${stamp}] no reading yet`;
  }
  if (state.kind === "error") {
    return `[${stamp}] error: ${state.message}`;
  }
  if (state.kind === "no-socket") {
    return `[${stamp}] no established SSH socket found (is this a Remote-SSH window?)`;
  }
  const r = state.reading;
  return (
    `[${stamp}] peer=${r.peer} exact=${r.exact}\n` +
    `  rtt=${r.rttMs?.toFixed(1)}ms jitter=${r.jitterMs?.toFixed(1)}ms min=${r.minRttMs?.toFixed(1)}ms\n` +
    `  down=${formatBitrate(r.downBps ?? 0)} up=${formatBitrate(r.upBps ?? 0)}\n` +
    `  retransmission(interval)=${r.lossPct?.toFixed(2)}% retransmission(session)=${r.lifetimeLossPct?.toFixed(2)}%\n` +
    `  cwnd=${r.cwnd} rto=${r.rtoMs}ms backoff=${r.backoff ?? 0}\n` +
    `  total down=${formatBytes(r.totalDownBytes ?? 0)} up=${formatBytes(r.totalUpBytes ?? 0)}`
  );
}

function configureHistory(context: vscode.ExtensionContext): Promise<void> {
  const task = historyConfiguration
    ? historyConfiguration.then(() => configureHistoryNow(context))
    : configureHistoryNow(context);
  historyConfiguration = task.catch((error: unknown) => {
    reportHistoryError(error instanceof Error ? error.message : String(error));
  });
  return historyConfiguration;
}

async function configureHistoryNow(context: vscode.ExtensionContext): Promise<void> {
  if (!cfg("history.enabled", true)) {
    await historyStore?.dispose();
    historyStore = undefined;
    activeSessionId = undefined;
    lastGapKind = undefined;
    historyPanel?.status(false);
    return;
  }

  const retentionHours = cfg("history.retentionHours", 24);
  const maxSamples = cfg("history.maxSamples", 100000);
  const rollupRetentionDays = cfg("history.rollupRetentionDays", 35);
  if (historyStore) {
    historyStore.setLimits(retentionHours, maxSamples, rollupRetentionDays);
    if (!historyStore.isInitialized()) {
      try {
        await historyStore.initialize();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        reportHistoryError(message);
      }
    }
    historyPanel?.status(true, historyStore.getStorageError());
    return;
  }

  const create = (backend: "auto" | "json") =>
    createHistoryStore({
      directory: context.globalStorageUri.fsPath,
      retentionHours,
      maxSamples,
      rollupRetentionDays,
      backend,
      onError: reportHistoryError,
      onPruned: (events) =>
        historyPanel?.snapshot(events, cfg("history.enabled", true), historyStore?.getStorageError()),
    });

  let store = create("auto");
  historyStore = store;
  try {
    await store.initialize();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (store.kind === "sqlite") {
      // SQLite was detected but could not be opened here (for example an unsupported filesystem).
      await store.dispose().catch(() => undefined);
      output?.appendLine(`[${new Date().toISOString()}] SQLite history unavailable (${message}); using JSON history.`);
      store = create("json");
      historyStore = store;
      try {
        await store.initialize();
      } catch (fallbackError) {
        const fallbackMessage = fallbackError instanceof Error ? fallbackError.message : String(fallbackError);
        reportHistoryError(fallbackMessage);
        historyPanel?.status(true, fallbackMessage);
        return;
      }
    } else {
      reportHistoryError(message);
      historyPanel?.status(true, message);
      return;
    }
  }
  lastHistoryError = undefined;
  output?.appendLine(`[${new Date().toISOString()}] history storage: ${store.kind}`);
  historyPanel?.status(true);
}

function recordHistory(state: MonitorState, timestamp: number): void {
  const store = historyStore;
  if (!store || !cfg("history.enabled", true)) {
    return;
  }

  let event: HistoryEvent | undefined;
  if (state.kind === "reading") {
    const reading = state.reading;
    activeSessionId = reading.sessionId;
    lastGapKind = undefined;
    event = sampleFromReading(reading, timestamp);
  } else if (lastGapKind !== state.kind) {
    const sessionId = activeSessionId ?? "";
    event = {
      kind: "gap",
      eventId: randomUUID(),
      timestamp,
      sessionId,
      segmentId: sessionId,
      reason: state.kind,
    };
    lastGapKind = state.kind;
    activeSessionId = undefined;
  }

  if (event) {
    const stored = store.record(event);
    if (store.isInitialized()) {
      historyPanel?.update(stored, true, store.getStorageError());
    }
  }
}

function reportHistoryError(message: string): void {
  historyPanel?.status(cfg("history.enabled", true), message);
  if (message !== lastHistoryError) {
    lastHistoryError = message;
    output?.appendLine(`[${new Date().toISOString()}] history storage error: ${message}`);
    void vscode.window.showWarningMessage(`SSH history could not be saved: ${message}. Live monitoring continues.`);
  }
}
