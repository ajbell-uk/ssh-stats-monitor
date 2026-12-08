import { randomBytes } from "crypto";
import * as vscode from "vscode";
import { HistoryBackend, HistoryEvent } from "./history";

export class HistoryPanel {
  private panel?: vscode.WebviewPanel;
  // Every open webview (editor tab and bottom-panel view) receives the same live updates.
  private readonly webviews = new Set<vscode.Webview>();

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly getStore: () => HistoryBackend | undefined,
    private readonly isEnabled: () => boolean,
    private readonly reportError: (message: string) => void
  ) {}

  open(): void {
    if (this.panel) {
      this.panel.reveal(vscode.ViewColumn.Active);
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      "sshStats.history",
      "SSH Stats History",
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, "media")],
      }
    );
    this.panel = panel;
    this.attach(panel.webview, "tab");
    panel.onDidDispose(() => {
      this.panel = undefined;
      this.webviews.delete(panel.webview);
    });
  }

  /** Provider for the compact live-metrics view in VS Code's bottom panel area. */
  viewProvider(): vscode.WebviewViewProvider {
    return {
      resolveWebviewView: (view) => {
        view.webview.options = {
          enableScripts: true,
          localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, "media")],
        };
        this.attach(view.webview, "view");
        view.onDidDispose(() => this.webviews.delete(view.webview));
      },
    };
  }

  private attach(webview: vscode.Webview, mode: "tab" | "view"): void {
    this.webviews.add(webview);
    webview.html = this.html(webview, mode);
    webview.onDidReceiveMessage((message: unknown) => {
      void this.handleMessage(webview, message);
    });
  }

  private broadcast(message: unknown): void {
    for (const webview of this.webviews) {
      void webview.postMessage(message);
    }
  }

  update(event: HistoryEvent, enabled: boolean, storageError?: string): void {
    this.broadcast({ type: "event", event, enabled, storageError });
  }

  snapshot(events: HistoryEvent[], enabled: boolean, storageError?: string): void {
    if (this.webviews.size === 0) {
      return;
    }
    // Snapshots follow prunes and setting changes, so always carry fresh storage totals.
    const stats = this.getStore()?.getStats().catch(() => undefined) ?? Promise.resolve(undefined);
    void stats.then((current) => this.broadcast({ type: "snapshot", events, enabled, storageError, stats: current }));
  }

  status(enabled: boolean, storageError?: string): void {
    this.broadcast({ type: "status", enabled, storageError });
  }

  private async handleMessage(webview: vscode.Webview, message: unknown): Promise<void> {
    if (!isMessage(message)) {
      this.reportError("Ignored an invalid message from the SSH history panel.");
      return;
    }

    if (message.type === "ready") {
      const store = this.getStore();
      if (!this.isEnabled() || !store) {
        await webview.postMessage({
          type: "snapshot",
          enabled: this.isEnabled(),
          events: [],
          storageError: store?.getStorageError() ??
            (this.isEnabled() ? "History storage is unavailable." : undefined),
        });
        return;
      }
      try {
        const events = await store.refresh();
        await webview.postMessage({
          type: "snapshot",
          enabled: true,
          events,
          storageError: store.getStorageError(),
          stats: await store.getStats(),
        });
      } catch (error) {
        const details = error instanceof Error ? error.message : String(error);
        this.reportError(details);
        await webview.postMessage({ type: "snapshot", enabled: true, events: [], storageError: details });
      }
      return;
    }

    if (message.type === "loadStats") {
      const store = this.getStore();
      if (this.isEnabled() && store) {
        const stats = await store.getStats().catch(() => undefined);
        if (stats) {
          await webview.postMessage({ type: "stats", stats });
        }
      }
      return;
    }

    if (message.type === "loadRollups") {
      const store = this.getStore();
      const rangeMs = ROLLUP_RANGES[message.range];
      if (!this.isEnabled() || !store || rangeMs === undefined) {
        return;
      }
      try {
        const result = await store.getRollups(rangeMs);
        await webview.postMessage({
          type: "rollups",
          range: message.range,
          bucketMs: result.bucketMs,
          points: result.points,
          stats: await store.getStats(),
        });
      } catch (error) {
        const details = error instanceof Error ? error.message : String(error);
        this.reportError(details);
        await webview.postMessage({ type: "storageError", message: details });
      }
      return;
    }

    if (message.type === "clearHistory") {
      if (!this.isEnabled()) {
        return;
      }
      const store = this.getStore();
      if (!store) {
        await webview.postMessage({
          type: "snapshot",
          enabled: true,
          events: [],
          storageError: "History storage is unavailable.",
        });
        return;
      }
      const answer = await vscode.window.showWarningMessage(
        "Clear all retained SSH Stats history?",
        { modal: true },
        "Clear History"
      );
      if (answer !== "Clear History") {
        return;
      }
      try {
        await store.clear();
        // Every open view (editor tab and bottom panel) must drop its cached events, rollups and counts.
        this.broadcast({
          type: "snapshot",
          enabled: true,
          events: store.getEvents(),
          storageError: undefined,
          stats: await store.getStats(),
        });
      } catch (error) {
        const details = error instanceof Error ? error.message : String(error);
        this.reportError(details);
        await webview.postMessage({ type: "storageError", message: details });
      }
    }
  }

  private html(webview: vscode.Webview, mode: "tab" | "view"): string {
    const nonce = randomBytes(16).toString("base64");
    const script = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, "media", "history.js"));
    const style = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, "media", "history.css"));
    const csp = [
      "default-src 'none'",
      `img-src ${webview.cspSource}`,
      `style-src ${webview.cspSource}`,
      `script-src 'nonce-${nonce}' ${webview.cspSource}`,
    ].join("; ");

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="${csp}">
  <link rel="stylesheet" href="${style}">
  <title>SSH Stats History</title>
</head>
<body${mode === "view" ? ' class="compact"' : ""}>
  <main>
    <header>
      <h1>SSH Stats History</h1>
      <p class="lede">Review how this SSH connection has behaved over time.</p>
    </header>
    <section class="controls" aria-label="History filters">
      <label>Range
        <select id="range">
          <option value="15m">Last 15 minutes</option>
          <option value="1h">Last hour</option>
          <option value="6h">Last 6 hours</option>
          <option value="24h">Last 24 hours</option>
          <option value="7d">Last 7 days (rollups)</option>
          <option value="28d">Last 28 days (rollups)</option>
          <option value="all">All retained</option>
        </select>
      </label>
      <label>Session
        <select id="session"><option value="all">All sessions</option></select>
      </label>
      <label>Points
        <select id="marker">
          <option value="auto">Auto</option>
          <option value="none">None</option>
          <option value="small">Small</option>
          <option value="medium">Medium</option>
          <option value="large">Large</option>
        </select>
      </label>
      <label>Ticks
        <select id="ticks">
          <option value="auto">Auto</option>
          <option value="few">Fewer</option>
          <option value="many">More</option>
        </select>
      </label>
      <button id="clear" type="button" class="secondary" disabled>Clear History</button>
    </section>
    <section id="live" class="live" aria-label="Latest reading" hidden></section>
    <p id="notice" role="status" aria-live="polite"></p>
    <p id="stats" class="footnote"></p>
    <section id="empty" class="empty" hidden>
      <h2>No history in this range</h2>
      <p>SSH metrics appear here as the connection is sampled.</p>
    </section>
    <section id="charts" aria-label="SSH metric charts" hidden>
      <section class="chart-section">
        <div class="chart-heading"><h2>Round-trip time</h2><span>milliseconds</span></div>
        <div class="legend"><span class="rtt">RTT</span><span class="jitter">Jitter</span></div>
        <svg id="rtt-chart" role="img" aria-label="Round-trip time and jitter chart"></svg>
      </section>
      <section class="chart-section">
        <div class="chart-heading"><h2>Throughput</h2><span>bytes per second</span></div>
        <div class="legend"><span class="down">Download</span><span class="up">Upload</span></div>
        <svg id="rate-chart" role="img" aria-label="Download and upload throughput chart"></svg>
      </section>
      <section class="chart-section">
        <div class="chart-heading"><h2>Retransmission</h2><span>percent of bytes sent</span></div>
        <div class="legend"><span class="retrans">Session retransmission %</span></div>
        <svg id="retrans-chart" role="img" aria-label="Session retransmission percentage chart"></svg>
      </section>
      <section class="summary" aria-label="Selected range summary">
        <h2>Selected range</h2>
        <div id="summary-content"></div>
      </section>
      <p class="footnote">Estimated samples use the busiest SSH socket when this session could not be matched exactly. Gaps mark periods with no socket or a polling error. Counter resets leave affected chart readings blank rather than drawing a spike.</p>
    </section>
  </main>
  <script nonce="${nonce}" src="${script}" defer></script>
</body>
</html>`;
  }
}

// Ranges beyond the raw window are served from the per-minute rollups. "all" covers everything retained.
const ROLLUP_RANGES: Record<string, number | undefined> = {
  "7d": 7 * 24 * 60 * 60 * 1000,
  "28d": 28 * 24 * 60 * 60 * 1000,
  all: Infinity,
};

type PanelMessage =
  | { type: "ready" }
  | { type: "clearHistory" }
  | { type: "loadStats" }
  | { type: "loadRollups"; range: string };

function isMessage(value: unknown): value is PanelMessage {
  if (typeof value !== "object" || value === null || !("type" in value)) {
    return false;
  }
  const message = value as { type?: unknown; range?: unknown };
  const keys = Object.keys(value).length;
  if (message.type === "ready" || message.type === "clearHistory" || message.type === "loadStats") {
    return keys === 1;
  }
  return (
    message.type === "loadRollups" &&
    keys === 2 &&
    typeof message.range === "string" &&
    Object.prototype.hasOwnProperty.call(ROLLUP_RANGES, message.range)
  );
}
