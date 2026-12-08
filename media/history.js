(() => {
  const vscode = acquireVsCodeApi();
  const state = { events: [], enabled: true, storageError: undefined, stats: undefined, rollups: undefined };
  const rollupRanges = new Set(["7d", "28d", "all"]);
  let rollupTimer;
  const maxPanelEvents = 1_000_000;
  let summaryKey = "";
  let summaryAt = 0;
  const range = document.getElementById("range");
  const session = document.getElementById("session");
  const marker = document.getElementById("marker");
  // "auto" draws small markers only when readings are sparse; the other choices always draw every point.
  const markerRadius = { none: 0, small: 2, medium: 3.5, large: 5 };
  const saved = vscode.getState() || {};
  if (typeof saved.marker === "string" && [...marker.options].some((option) => option.value === saved.marker)) {
    marker.value = saved.marker;
  }
  const ticks = document.getElementById("ticks");
  if (typeof saved.ticks === "string" && [...ticks.options].some((option) => option.value === saved.ticks)) {
    ticks.value = saved.ticks;
  }
  const clear = document.getElementById("clear");
  const notice = document.getElementById("notice");
  const empty = document.getElementById("empty");
  const charts = document.getElementById("charts");
  const statsLine = document.getElementById("stats");
  const live = document.getElementById("live");
  const compact = document.body.classList.contains("compact");

  function formatRate(bytesPerSecond) {
    if (!Number.isFinite(bytesPerSecond)) return "—";
    const units = ["B/s", "KB/s", "MB/s", "GB/s"];
    let value = bytesPerSecond;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
      value /= 1024;
      unit++;
    }
    return `${unit > 0 && value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
  }

  // Latest raw reading as a tile strip; only shown in the compact bottom-panel view.
  function renderLive() {
    if (!compact) return;
    let latest;
    for (let i = state.events.length - 1; i >= 0; i--) {
      if (state.events[i].kind === "sample") {
        latest = state.events[i];
        break;
      }
    }
    live.hidden = !latest;
    if (!latest) return;
    const tiles = [
      ["RTT", Number.isFinite(latest.rttMs) ? `${formatNumber(latest.rttMs)} ms` : "—", "rtt"],
      ["Jitter", Number.isFinite(latest.jitterMs) ? `${formatNumber(latest.jitterMs)} ms` : "—", "jitter"],
      ["Download", formatRate(latest.downBps), "down"],
      ["Upload", formatRate(latest.upBps), "up"],
      ["Retrans", Number.isFinite(latest.retransmissionPct) ? `${formatNumber(latest.retransmissionPct)}%` : "—", "retrans"],
    ];
    live.replaceChildren(
      ...tiles.map(([label, value, className]) => {
        const tile = document.createElement("div");
        tile.className = `tile ${className}`;
        const name = document.createElement("span");
        name.className = "tile-label";
        name.textContent = label;
        const figure = document.createElement("strong");
        figure.textContent = value;
        tile.append(name, figure);
        return tile;
      })
    );
    live.title = `Latest reading ${formatTimestamp(latest.timestamp)}`;
  }

  function isRollupRange() {
    return rollupRanges.has(range.value);
  }

  // Rollup points become sample-shaped records so the raw-sample chart code can draw them unchanged.
  function rollupEvents() {
    const data = state.rollups;
    if (!data || data.range !== range.value) return [];
    const events = [];
    let previous;
    for (const point of data.points) {
      // Gaps recorded inside a bucket (polling errors, missing sockets) stay visible, including gap-only buckets.
      if (point.gaps > 0) {
        events.push({ kind: "gap", timestamp: point.timestamp, sessionId: "rollup", segmentId: "rollup", reason: "no-socket" });
      }
      if (point.samples === 0) continue;
      if (previous !== undefined && point.timestamp - previous > data.bucketMs * 3) {
        events.push({ kind: "gap", timestamp: previous + data.bucketMs, sessionId: "rollup", segmentId: "rollup", reason: "no-socket" });
      }
      previous = point.timestamp;
      events.push({
        kind: "sample", timestamp: point.timestamp, sessionId: "rollup", segmentId: "rollup", exact: true,
        rttN: point.rttN, jitterN: point.jitterN, downN: point.downN, upN: point.upN, retransN: point.retransN,
        rttMs: point.rttAvg, rttPeak: point.rttMax, rttMin: point.rttMin,
        jitterMs: point.jitterAvg, jitterPeak: point.jitterMax,
        downBps: point.downAvg, downPeak: point.downMax,
        upBps: point.upAvg, upPeak: point.upMax,
        retransmissionPct: point.retransAvg, retransmissionPeak: point.retransMax,
      });
    }
    return events;
  }

  function requestRollups() {
    clearTimeout(rollupTimer);
    if (!isRollupRange()) return;
    vscode.postMessage({ type: "loadRollups", range: range.value });
    rollupTimer = setTimeout(requestRollups, 60_000);
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes)) return "";
    return bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1e3))} KB`;
  }

  function renderStats() {
    const stats = state.stats;
    if (!stats) {
      statsLine.textContent = "";
      return;
    }
    const oldest = stats.oldestTimestamp !== undefined ? ` Oldest retained: ${formatTimestamp(stats.oldestTimestamp)}.` : "";
    statsLine.textContent = stats.backend === "sqlite"
      ? `Storage: SQLite — ${stats.rawEvents.toLocaleString()} raw events, ${stats.rollupBuckets.toLocaleString()} minute rollups, ${formatBytes(stats.bytes)}.${oldest}`
      : "Storage: JSON fallback — only raw samples are kept, so ranges beyond the raw retention window are unavailable. The SSH Stats output channel says why SQLite was not used.";
  }

  function selectedEvents() {
    if (isRollupRange()) return rollupEvents();
    const now = Date.now();
    const rangeMs = { "15m": 15 * 60_000, "1h": 60 * 60_000, "6h": 6 * 60 * 60_000, "24h": 24 * 60 * 60_000 }[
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
    renderLive();
    const selected = selectedEvents();
    const samples = selected.filter((event) => event.kind === "sample");
    const hasGap = selected.some((event) => event.kind === "gap");
    const rollupMode = isRollupRange();
    session.disabled = rollupMode;
    clear.disabled = !state.enabled || (state.events.length === 0 && !(state.stats && state.stats.rollupBuckets > 0));
    renderStats();
    notice.textContent = !state.enabled
      ? "History recording is disabled in Settings."
      : state.storageError
        ? `History storage error: ${state.storageError}. Live monitoring continues.`
        : rollupMode && !state.rollups
          ? "Loading rollups…"
          : !rollupMode && state.events.length === 0
          ? "Waiting for SSH metric samples."
          : rollupMode
          ? "Rollup view: lines show the per-bucket average and dashed lines the per-bucket maximum, across all sessions."
          : hasGap
            ? "Gaps in the charts indicate a disconnect or polling error."
            : "";
    empty.hidden = samples.length > 0;
    charts.hidden = samples.length === 0;
    if (samples.length === 0) return;

    const withPeaks = (series) => rollupMode
      ? series.flatMap((item) => [
          item,
          { key: item.peakKey, className: `${item.className} peak`, label: `${item.label} (max)`, unit: item.unit },
        ])
      : series;
    drawChart("rtt-chart", samples, selected, withPeaks([
      { key: "rttMs", peakKey: "rttPeak", className: "rtt", label: "RTT", unit: " ms" },
      { key: "jitterMs", peakKey: "jitterPeak", className: "jitter", label: "Jitter", unit: " ms" },
    ]));
    drawChart("rate-chart", samples, selected, withPeaks([
      { key: "downBps", peakKey: "downPeak", className: "down", label: "Download", unit: " B/s" },
      { key: "upBps", peakKey: "upPeak", className: "up", label: "Upload", unit: " B/s" },
    ]));
    drawChart("retrans-chart", samples, selected, withPeaks([
      { key: "retransmissionPct", peakKey: "retransmissionPeak", className: "retrans", label: "Retransmission", unit: "%" },
    ]));
    const nextSummaryKey = `${range.value}/${session.value}`;
    if (nextSummaryKey !== summaryKey || Date.now() - summaryAt >= 10_000) {
      if (rollupMode) renderRollupSummary(samples);
      else renderSummary(samples);
      summaryKey = nextSummaryKey;
      summaryAt = Date.now();
    }
  }

  function drawChart(id, samples, selected, series) {
    const svg = document.getElementById(id);
    // A metric with no readings in this range (e.g. retransmission on a platform that doesn't report it)
    // gets no chart at all, rather than empty axes.
    const hasData = samples.some((sample) => series.some(({ key }) => Number.isFinite(sample[key])));
    const section = svg.closest(".chart-section");
    if (section) section.hidden = !hasData;
    if (!hasData) {
      svg.replaceChildren();
      return;
    }
    // Charts fill whatever space the layout gives them, so they scale with the window and panel height.
    const width = Math.max(240, Math.round(svg.clientWidth || 800));
    const height = Math.max(90, Math.round(svg.clientHeight || (compact ? 130 : 220)));
    const pad = { top: 8, right: 12, bottom: 22, left: 50 };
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

    // Horizontal grid and value labels; fewer ticks in short charts so labels never overlap.
    // The Ticks dropdown scales the automatic density; caps keep labels from overlapping in small charts.
    const tickScale = ticks.value === "few" ? 0.5 : ticks.value === "many" ? 2 : 1;
    const autoY = plotHeight < 70 ? 2 : plotHeight < 140 ? 3 : 4;
    const yTicks = Math.max(1, Math.min(Math.round(autoY * tickScale), Math.floor(plotHeight / 24)));
    for (let tick = 0; tick <= yTicks; tick++) {
      const value = (max * tick) / yTicks;
      const yy = y(value);
      svg.append(svgElement("line", { x1: pad.left, y1: yy, x2: width - pad.right, y2: yy, class: "grid" }));
      svg.append(svgElement("text", { x: pad.left - 6, y: yy + 4, "text-anchor": "end", class: "axis" }, formatAxis(value)));
    }
    // Time ticks along the bottom with light vertical guides.
    const autoX = width < 420 ? 2 : width < 760 ? 4 : 6;
    const xTicks = Math.max(1, Math.min(Math.round(autoX * tickScale), Math.floor(plotWidth / 80)));
    for (let tick = 0; tick <= xTicks; tick++) {
      const time = start + ((end - start) * tick) / xTicks;
      const xx = pad.left + (plotWidth * tick) / xTicks;
      if (tick > 0 && tick < xTicks) {
        svg.append(svgElement("line", { x1: xx, y1: pad.top, x2: xx, y2: pad.top + plotHeight, class: "grid vertical" }));
      }
      const anchor = tick === 0 ? "start" : tick === xTicks ? "end" : "middle";
      svg.append(svgElement("text", { x: xx, y: height - 6, "text-anchor": anchor, class: "axis" }, formatTime(time)));
    }
    const gapTimes = selected.filter((event) => event.kind === "gap");
    for (const event of gapTimes) {
      const xx = x(event.timestamp);
      const marker = svgElement("line", { x1: xx, y1: pad.top, x2: xx, y2: pad.top + plotHeight, class: "gap-mark" });
      marker.append(svgElement("title", {}, `${formatTimestamp(event.timestamp)} — ${event.reason === "error" ? "Polling error" : "No established SSH socket"}`));
      svg.append(marker);
    }

    // Auto decides once per chart from the whole range, so short segments after a gap don't sprout markers
    // while the dense lines beside them have none.
    const autoMarkers = samples.length <= 40;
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
          // Markers only help when readings are sparse; on dense lines they just blur into a thick stroke.
          // Hovering any chart shows exact values instead.
          const radius = marker.value === "auto" ? (autoMarkers ? 2.5 : 0) : markerRadius[marker.value] || 0;
          if (radius > 0) {
            for (const point of line) {
              const markerClass = point.sample.exact ? `datapoint ${item.className}` : `estimated ${item.className}`;
              svg.append(svgElement("circle", { cx: point.x, cy: point.y, r: radius, class: markerClass }));
            }
          }
        }
      }
    }
    attachHover(svg, samples, series, { width, height, pad, plotWidth, plotHeight, start, end, x, y });
  }

  // Crosshair with the nearest reading's exact values; replaces the old per-point tooltips.
  function attachHover(svg, samples, series, g) {
    const hover = svgElement("g", { class: "hover", visibility: "hidden" });
    const guide = svgElement("line", { y1: g.pad.top, y2: g.pad.top + g.plotHeight, class: "hover-guide" });
    const dots = series.map((item) => svgElement("circle", { r: 3.5, class: `hover-dot ${item.className}` }));
    const box = svgElement("rect", { rx: 3, class: "hover-box" });
    const label = svgElement("text", { class: "hover-text" });
    hover.append(guide, ...dots, box, label);
    svg.append(hover);

    svg.onmouseleave = () => hover.setAttribute("visibility", "hidden");
    svg.onmousemove = (event) => {
      if (samples.length === 0) return;
      const rect = svg.getBoundingClientRect();
      const px = ((event.clientX - rect.left) / (rect.width || g.width)) * g.width;
      const time = g.start + ((px - g.pad.left) / g.plotWidth) * (g.end - g.start);
      let low = 0;
      let high = samples.length - 1;
      while (low < high) {
        const mid = (low + high) >> 1;
        if (samples[mid].timestamp < time) low = mid + 1;
        else high = mid;
      }
      const nearest = low > 0 && Math.abs(samples[low - 1].timestamp - time) <= Math.abs(samples[low].timestamp - time)
        ? samples[low - 1]
        : samples[low];
      const xx = g.x(nearest.timestamp);
      guide.setAttribute("x1", xx);
      guide.setAttribute("x2", xx);
      const parts = [formatTimestamp(nearest.timestamp)];
      series.forEach((item, index) => {
        const value = nearest[item.key];
        const dot = dots[index];
        if (Number.isFinite(value)) {
          dot.setAttribute("cx", xx);
          dot.setAttribute("cy", g.y(value));
          dot.setAttribute("visibility", "visible");
          parts.push(`${item.label} ${formatNumber(value)}${item.unit}`);
        } else {
          dot.setAttribute("visibility", "hidden");
        }
      });
      if (nearest.exact === false) parts.push("estimated");
      hover.setAttribute("visibility", "visible");

      // Pack the readout into lines that fit inside the plot so no value is ever clipped.
      const separator = "  ·  ";
      const maxWidth = Math.max(80, g.plotWidth - 12);
      const measure = (text) => {
        label.textContent = text;
        return label.getComputedTextLength ? label.getComputedTextLength() : text.length * 6;
      };
      const lines = [];
      let current = "";
      for (const part of parts) {
        const candidate = current ? current + separator + part : part;
        if (!current || measure(candidate) <= maxWidth) {
          current = candidate;
        } else {
          lines.push(current);
          current = part;
        }
      }
      lines.push(current);
      // A single part (long timestamp, huge value) can still be wider than the plot: wrap it by words.
      for (let i = 0; i < lines.length; i++) {
        if (measure(lines[i]) <= maxWidth || !lines[i].includes(" ")) continue;
        const words = lines[i].split(" ").filter(Boolean);
        const wrapped = [];
        let row = "";
        for (const word of words) {
          const candidate = row ? row + " " + word : word;
          if (!row || measure(candidate) <= maxWidth) {
            row = candidate;
          } else {
            wrapped.push(row);
            row = word;
          }
        }
        wrapped.push(row);
        lines.splice(i, 1, ...wrapped);
        i += wrapped.length - 1;
      }

      const lineHeight = 14;
      const boxWidth = Math.min(maxWidth + 12, Math.max(...lines.map(measure)) + 12);
      const boxHeight = lines.length * lineHeight + 6;
      // measure() used the label's text node, so build the final tspans only after measuring.
      label.replaceChildren(...lines.map((text, index) => svgElement("tspan", { dy: index === 0 ? 0 : lineHeight }, text)));
      const left = Math.min(Math.max(g.pad.left, xx + 10), Math.max(g.pad.left, g.width - g.pad.right - boxWidth));
      box.setAttribute("x", left);
      box.setAttribute("y", g.pad.top + 2);
      box.setAttribute("width", boxWidth);
      box.setAttribute("height", boxHeight);
      label.setAttribute("x", left + 6);
      label.setAttribute("y", g.pad.top + 2 + 13);
      for (const tspan of label.childNodes) tspan.setAttribute("x", left + 6);
    };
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

  // p95 cannot be recovered from rollups, so it is shown as unavailable.
  function renderRollupSummary(samples) {
    const metrics = [
      ["RTT", "rttMs", "rttPeak", " ms", "rttMin", "rttN"],
      ["Download", "downBps", "downPeak", " B/s", undefined, "downN"],
      ["Upload", "upBps", "upPeak", " B/s", undefined, "upN"],
      ["Retransmission", "retransmissionPct", "retransmissionPeak", "%", undefined, "retransN"],
    ];
    const table = document.createElement("table");
    table.innerHTML = "<thead><tr><th>Metric</th><th>Min</th><th>Avg (weighted)</th><th>Max</th><th>p95</th></tr></thead>";
    const body = document.createElement("tbody");
    for (const [label, key, peakKey, unit, minKey, countKey] of metrics) {
      // Weight by the samples that actually carried this metric, matching how each bucket average was computed.
      const withValue = samples.filter((sample) => Number.isFinite(sample[key]) && sample[countKey] > 0);
      const weight = withValue.reduce((sum, sample) => sum + sample[countKey], 0);
      const avg = weight ? withValue.reduce((sum, sample) => sum + sample[key] * sample[countKey], 0) / weight : undefined;
      const peaks = samples.map((sample) => sample[peakKey]).filter((value) => Number.isFinite(value));
      const mins = minKey ? samples.map((sample) => sample[minKey]).filter((value) => Number.isFinite(value)) : [];
      const cells = [
        mins.length ? Math.min(...mins) : undefined,
        avg,
        peaks.length ? Math.max(...peaks) : undefined,
        undefined,
      ];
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
      if (message.stats) state.stats = message.stats;
      // A snapshot can follow a clear or a prune, so cached rollups may be stale.
      state.rollups = undefined;
      summaryAt = 0;
      refreshSessions();
      render();
      requestRollups();
    } else if (message.type === "event" && message.event && typeof message.event.timestamp === "number") {
      const entry = message.event;
      if (!state.events.some((item) => item.eventId === entry.eventId)) {
        state.events.push(entry);
        trimEventBuffer();
      }
      state.enabled = message.enabled === true;
      state.storageError = typeof message.storageError === "string" ? message.storageError : undefined;
      refreshSessions();
      if (!isRollupRange()) render();
    } else if (message.type === "stats" && message.stats) {
      state.stats = message.stats;
      renderStats();
    } else if (message.type === "rollups" && Array.isArray(message.points)) {
      state.rollups = { range: message.range, bucketMs: message.bucketMs, points: message.points };
      if (message.stats) state.stats = message.stats;
      summaryAt = 0;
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

  range.addEventListener("change", () => {
    summaryAt = 0;
    render();
    requestRollups();
  });
  session.addEventListener("change", render);
  marker.addEventListener("change", () => {
    vscode.setState({ ...(vscode.getState() || {}), marker: marker.value });
    render();
  });
  ticks.addEventListener("change", () => {
    vscode.setState({ ...(vscode.getState() || {}), ticks: ticks.value });
    render();
  });
  clear.addEventListener("click", () => vscode.postMessage({ type: "clearHistory" }));
  // Re-draw when the available space changes (window, editor group or bottom panel resized).
  let resizeFrame = 0;
  const scheduleRender = () => {
    cancelAnimationFrame(resizeFrame);
    resizeFrame = requestAnimationFrame(render);
  };
  window.addEventListener("resize", scheduleRender);
  if (typeof ResizeObserver === "function") new ResizeObserver(scheduleRender).observe(charts);
  // Raw-range updates arrive one event at a time, so refresh the storage totals periodically.
  setInterval(() => {
    if (document.visibilityState === "visible" && state.enabled) vscode.postMessage({ type: "loadStats" });
  }, 30_000);
  vscode.postMessage({ type: "ready" });
})();
