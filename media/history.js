(() => {
  const vscode = acquireVsCodeApi();
  const state = { events: [], enabled: true, storageError: undefined };
  const maxPanelEvents = 1_000_000;
  let summaryKey = "";
  let summaryAt = 0;
  const range = document.getElementById("range");
  const session = document.getElementById("session");
  const clear = document.getElementById("clear");
  const notice = document.getElementById("notice");
  const empty = document.getElementById("empty");
  const charts = document.getElementById("charts");

  function selectedEvents() {
    const now = Date.now();
    const rangeMs = { "15m": 15 * 60_000, "1h": 60 * 60_000, "6h": 6 * 60 * 60_000, all: Infinity }[
      range.value
    ];
    const selectedSession = session.value;
    return state.events.filter((event) => {
      return (
        event.timestamp >= now - rangeMs &&
        (selectedSession === "all" || event.sessionId === selectedSession)
      );
    });
  }

  function refreshSessions() {
    const previous = session.value;
    const sessions = [...new Set(state.events.map((event) => event.sessionId))].sort();
    session.replaceChildren(new Option("All sessions", "all"));
    for (const id of sessions) {
      session.add(new Option(`Session ${id.slice(0, 8)}`, id));
    }
    session.value = sessions.includes(previous) ? previous : "all";
  }

  function render() {
    const selected = selectedEvents();
    const samples = selected.filter((event) => event.kind === "sample");
    const hasGap = selected.some((event) => event.kind === "gap");
    clear.disabled = !state.enabled || state.events.length === 0;
    notice.textContent = !state.enabled
      ? "History recording is disabled in Settings."
      : state.storageError
        ? `History storage error: ${state.storageError}. Live monitoring continues.`
        : state.events.length === 0
          ? "Waiting for SSH metric samples."
          : hasGap
            ? "Gaps in the charts indicate a disconnect or polling error."
            : "";
    empty.hidden = samples.length > 0;
    charts.hidden = samples.length === 0;
    if (samples.length === 0) return;

    drawChart("rtt-chart", samples, selected, [
      { key: "rttMs", className: "rtt", label: "RTT", unit: " ms" },
      { key: "jitterMs", className: "jitter", label: "Jitter", unit: " ms" },
    ]);
    drawChart("rate-chart", samples, selected, [
      { key: "downBps", className: "down", label: "Download", unit: " B/s" },
      { key: "upBps", className: "up", label: "Upload", unit: " B/s" },
    ]);
    drawChart("retrans-chart", samples, selected, [
      { key: "retransmissionPct", className: "retrans", label: "Retransmission", unit: "%" },
    ]);
    const nextSummaryKey = `${range.value}/${session.value}`;
    if (nextSummaryKey !== summaryKey || Date.now() - summaryAt >= 10_000) {
      renderSummary(samples);
      summaryKey = nextSummaryKey;
      summaryAt = Date.now();
    }
  }

  function drawChart(id, samples, selected, series) {
    const svg = document.getElementById(id);
    const width = Math.max(300, svg.clientWidth || 800);
    const height = 220;
    const pad = { top: 12, right: 12, bottom: 30, left: 48 };
    const plotWidth = width - pad.left - pad.right;
    const plotHeight = height - pad.top - pad.bottom;
    const start = selected[0].timestamp;
    const end = selected[selected.length - 1].timestamp;
    const x = (time) => pad.left + (end === start ? 0.5 : (time - start) / (end - start)) * plotWidth;
    const maxValue = series.reduce(
      (current, { key }) => samples.reduce((seriesMax, sample) =>
        Number.isFinite(sample[key]) ? Math.max(seriesMax, sample[key]) : seriesMax, current),
      0
    );
    const max = Math.max(1, maxValue) * 1.08;
    const y = (value) => pad.top + plotHeight - (value / max) * plotHeight;
    svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
    svg.replaceChildren();

    for (let tick = 0; tick <= 4; tick++) {
      const value = (max * tick) / 4;
      const yy = y(value);
      svg.append(svgElement("line", { x1: pad.left, y1: yy, x2: width - pad.right, y2: yy, class: "grid" }));
      svg.append(svgElement("text", { x: pad.left - 8, y: yy + 4, "text-anchor": "end", class: "axis" }, formatAxis(value)));
    }
    const gapTimes = selected.filter((event) => event.kind === "gap");
    for (const event of gapTimes) {
      const xx = x(event.timestamp);
      const marker = svgElement("line", { x1: xx, y1: pad.top, x2: xx, y2: height - pad.bottom, class: "gap-mark" });
      marker.append(svgElement("title", {}, `${formatTimestamp(event.timestamp)} — ${event.reason === "error" ? "Polling error" : "No established SSH socket"}`));
      svg.append(marker);
    }

    for (const item of series) {
      const bySession = new Map();
      for (const sample of samples) {
        const key = `${sample.sessionId}/${sample.segmentId}`;
        const group = bySession.get(key) || { samples: [], sessionId: sample.sessionId, segmentId: sample.segmentId };
        group.samples.push(sample);
        bySession.set(key, group);
      }
      for (const group of bySession.values()) {
        const groupGaps = gapTimes.filter((gap) => gap.sessionId === group.sessionId && gap.segmentId === group.segmentId);
        const points = downsample(group.samples, item.key);
        let segment = [];
        let previousTimestamp;
        const paths = [];
        for (const sample of points) {
          const crossedGap = previousTimestamp !== undefined &&
            groupGaps.some((gap) => gap.timestamp > previousTimestamp && gap.timestamp <= sample.timestamp);
          if (crossedGap && segment.length > 0) {
            paths.push(segment);
            segment = [];
          }
          const value = sample[item.key];
          if (!Number.isFinite(value)) {
            if (segment.length > 0) paths.push(segment);
            segment = [];
            previousTimestamp = sample.timestamp;
            continue;
          }
          segment.push({ x: x(sample.timestamp), y: y(value), sample, value });
          previousTimestamp = sample.timestamp;
        }
        if (segment.length > 0) paths.push(segment);
        for (const line of paths) {
          const d = line.map((point, index) => `${index === 0 ? "M" : "L"}${point.x.toFixed(2)},${point.y.toFixed(2)}`).join(" ");
          svg.append(svgElement("path", { d, class: `series ${item.className}` }));
          for (const point of line) {
            const markerClass = point.sample.exact ? `datapoint ${item.className}` : `estimated ${item.className}`;
            const marker = svgElement("circle", { cx: point.x, cy: point.y, r: point.sample.exact ? 4 : 5, class: markerClass });
            marker.append(svgElement("title", {}, `${formatTimestamp(point.sample.timestamp)} — ${item.label}: ${formatNumber(point.value)}${item.unit}${point.sample.exact ? "" : " (estimated)"}`));
            svg.append(marker);
          }
        }
      }
    }
    svg.append(svgElement("text", { x: pad.left, y: height - 6, class: "axis" }, formatTime(start)));
    svg.append(svgElement("text", { x: width - pad.right, y: height - 6, "text-anchor": "end", class: "axis" }, formatTime(end)));
  }

  function downsample(samples, key) {
    const limit = 650;
    if (samples.length <= limit) return samples;
    const bucketSize = Math.ceil(samples.length / limit);
    const chosen = [];
    for (let i = 0; i < samples.length; i += bucketSize) {
      const wholeBucket = samples.slice(i, i + bucketSize);
      const bucket = wholeBucket.filter((sample) => Number.isFinite(sample[key]));
      const missing = wholeBucket.filter((sample) => !Number.isFinite(sample[key]));
      if (missing.length) {
        if (bucket.length) {
          const representatives = [...new Set([
            bucket[0], bucket[bucket.length - 1],
            bucket.reduce((a, b) => (a[key] < b[key] ? a : b)),
            bucket.reduce((a, b) => (a[key] > b[key] ? a : b)),
          ])].sort((a, b) => a.timestamp - b.timestamp);
          for (const sample of representatives) {
            chosen.push({ timestamp: sample.timestamp }, sample, { timestamp: sample.timestamp });
          }
        } else {
          chosen.push(missing[0]);
        }
        continue;
      }
      if (!bucket.length) continue;
      chosen.push(...[...new Set([
        bucket[0], bucket[bucket.length - 1],
        bucket.reduce((a, b) => (a[key] < b[key] ? a : b)),
        bucket.reduce((a, b) => (a[key] > b[key] ? a : b)),
      ])].sort((a, b) => a.timestamp - b.timestamp));
    }
    return chosen;
  }

  function renderSummary(samples) {
    const metrics = [
      ["RTT", "rttMs", " ms"],
      ["Jitter", "jitterMs", " ms"],
      ["Download", "downBps", " B/s"],
      ["Upload", "upBps", " B/s"],
      ["Retransmission", "retransmissionPct", "%"],
    ];
    const table = document.createElement("table");
    table.innerHTML = "<thead><tr><th>Metric</th><th>Min</th><th>Avg</th><th>Max</th><th>p95</th></tr></thead>";
    const body = document.createElement("tbody");
    for (const [label, key, unit] of metrics) {
      const values = samples.map((sample) => sample[key]).filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
      const cells = values.length
        ? [values[0], values.reduce((sum, value) => sum + value, 0) / values.length, values[values.length - 1], values[Math.ceil(values.length * 0.95) - 1]]
        : [undefined, undefined, undefined, undefined];
      const row = document.createElement("tr");
      row.append(cell(label));
      for (const value of cells) row.append(cell(value === undefined ? "—" : `${formatNumber(value)}${unit}`));
      body.append(row);
    }
    table.append(body);
    document.getElementById("summary-content").replaceChildren(table);
  }

  function cell(text) {
    const td = document.createElement("td");
    td.textContent = text;
    return td;
  }

  function formatAxis(value) {
    return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : formatNumber(value);
  }

  function formatNumber(value) {
    return value < 10 ? value.toFixed(2) : value < 100 ? value.toFixed(1) : Math.round(value).toString();
  }

  function formatTime(timestamp) {
    return new Date(timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  }

  function formatTimestamp(timestamp) {
    return new Date(timestamp).toLocaleString();
  }

  function trimEventBuffer() {
    if (state.events.length > maxPanelEvents) {
      state.events.splice(0, state.events.length - maxPanelEvents);
    }
  }

  function svgElement(tag, attributes, text) {
    const element = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, value);
    if (text !== undefined) element.textContent = text;
    return element;
  }

  window.addEventListener("message", (event) => {
    const message = event.data;
    if (!message || typeof message !== "object") return;
    if (message.type === "snapshot" && Array.isArray(message.events)) {
      state.events = message.events;
      state.enabled = message.enabled === true;
      state.storageError = typeof message.storageError === "string" ? message.storageError : undefined;
      summaryAt = 0;
      refreshSessions();
      render();
    } else if (message.type === "event" && message.event && typeof message.event.timestamp === "number") {
      const entry = message.event;
      if (!state.events.some((item) => item.eventId === entry.eventId)) {
        state.events.push(entry);
        trimEventBuffer();
      }
      state.enabled = message.enabled === true;
      state.storageError = typeof message.storageError === "string" ? message.storageError : undefined;
      refreshSessions();
      render();
    } else if (message.type === "status") {
      state.enabled = message.enabled === true;
      state.storageError = typeof message.storageError === "string" ? message.storageError : undefined;
      render();
    } else if (message.type === "storageError" && typeof message.message === "string") {
      state.storageError = message.message;
      render();
    }
  });

  range.addEventListener("change", render);
  session.addEventListener("change", render);
  clear.addEventListener("click", () => vscode.postMessage({ type: "clearHistory" }));
  window.addEventListener("resize", render);
  vscode.postMessage({ type: "ready" });
})();
