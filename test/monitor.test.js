const { test } = require("node:test");
const assert = require("node:assert/strict");
const { formatBitrate, formatBytes } = require("../out/monitor");

test("formats bitrates using decimal units", () => {
  assert.equal(formatBitrate(0), "0bps");
  assert.equal(formatBitrate(124), "992bps");
  assert.equal(formatBitrate(125), "1.0Kbps");
  assert.equal(formatBitrate(125000), "1.0Mbps");
  assert.equal(formatBitrate(125000000), "1.0Gbps");
});

test("formats byte totals using binary units", () => {
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(1023), "1023 B");
  assert.equal(formatBytes(1024), "1.0 KB");
  assert.equal(formatBytes(1024 * 1024), "1.0 MB");
  assert.equal(formatBytes(100 * 1024), "100 KB");
});
