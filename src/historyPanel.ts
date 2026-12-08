import { randomBytes } from "crypto";
import * as vscode from "vscode";
import { HistoryEvent, HistoryStore } from "./history";

export class HistoryPanel {
  private panel?: vscode.WebviewPanel;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly getStore: () => HistoryStore | undefined,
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
    panel.webview.html = this.html(panel.webview);
    panel.onDidDispose(() => {
      this.panel = undefined;
    });
    panel.webview.onDidReceiveMessage((message: unknown) => {
      void this.handleMessage(panel, message);
    });
  }

  update(event: HistoryEvent, enabled: boolean, storageError?: string): void {
    void this.panel?.webview.postMessage({ type: "event", event, enabled, storageError });
  }

  snapshot(events: HistoryEvent[], enabled: boolean, storageError?: string): void {
    void this.panel?.webview.postMessage({ type: "snapshot", events, enabled, storageError });
  }

  status(enabled: boolean, storageError?: string): void {
    void this.panel?.webview.postMessage({ type: "status", enabled, storageError });
  }

  private async handleMessage(panel: vscode.WebviewPanel, message: unknown): Promise<void> {
    if (!isMessage(message)) {
      this.reportError("Ignored an invalid message from the SSH history panel.");
      return;
    }

    if (message.type === "ready") {
      const store = this.getStore();
      if (!this.isEnabled() || !store) {
        await panel.webview.postMessage({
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
        await panel.webview.postMessage({
          type: "snapshot",
          enabled: true,
          events,
          storageError: store.getStorageError(),
        });
      } catch (error) {
        const details = error instanceof Error ? error.message : String(error);
        this.reportError(details);
        await panel.webview.postMessage({ type: "snapshot", enabled: true, events: [], storageError: details });
      }
      return;
    }

    if (message.type === "clearHistory") {
      if (!this.isEnabled()) {
        return;
      }
      const store = this.getStore();
      if (!store) {
        await panel.webview.postMessage({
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
        await panel.webview.postMessage({
          type: "snapshot",
          enabled: true,
          events: store.getEvents(),
          storageError: undefined,
        });
      } catch (error) {
        const details = error instanceof Error ? error.message : String(error);
        this.reportError(details);
        await panel.webview.postMessage({ type: "storageError", message: details });
      }
    }
  }

  private html(webview: vscode.Webview): string {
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
<body>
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
          <option value="all">All retained</option>
        </select>
      </label>
      <label>Session
        <select id="session"><option value="all">All sessions</option></select>
      </label>
      <button id="clear" type="button" class="secondary" disabled>Clear History</button>
    </section>
    <p id="notice" role="status" aria-live="polite"></p>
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

function isMessage(value: unknown): value is { type: "ready" | "clearHistory" } {
  return (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    ((value as { type?: unknown }).type === "ready" || (value as { type?: unknown }).type === "clearHistory") &&
    Object.keys(value).length === 1
  );
}
