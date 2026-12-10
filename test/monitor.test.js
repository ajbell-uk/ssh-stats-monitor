const { test } = require("node:test");
const assert = require("node:assert/strict");
const { formatBitrate, formatBytes, SshMonitor } = require("../out/monitor");
const { sampleFromReading } = require("../out/history");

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

test("missing counters, resets and reconnects do not create rates or false spikes", async () => {
  const socket = { localAddr: "localhost", localPort: 22, peerAddr: "example", peerPort: 123 };
  const polls = [
    [{ ...socket, bytesSent: 100, bytesReceived: 50, bytesRetrans: 5 }],
    [{ ...socket, bytesReceived: 60 }],
    [{ ...socket, bytesSent: 150, bytesReceived: 70, bytesRetrans: 7 }],
    [{ ...socket, bytesSent: 170, bytesReceived: 80, bytesRetrans: 1 }],
    [{ ...socket, bytesSent: 190, bytesReceived: 90, bytesRetrans: 2 }],
    [],
    [{ ...socket, bytesSent: 200, bytesReceived: 100, bytesRetrans: 3 }],
  ];
  const monitor = new SshMonitor(async () => polls.shift());
  const first = (await monitor.poll(1000)).reading;
  assert.equal(first.hasRates, false);
  const missing = (await monitor.poll(2000)).reading;
  const missingSample = sampleFromReading(missing, 2000);
  assert.equal(missingSample.totalDownBytes, undefined);
  assert.equal(missingSample.downBps, undefined);
  assert.equal(missingSample.upBps, 10);
  const returned = (await monitor.poll(3000)).reading;
  assert.equal(returned.downBps, undefined);
  assert.equal(returned.lossPct, undefined);
  const reset = (await monitor.poll(4000)).reading;
  assert.equal(reset.counterReset, true);
  assert.equal(reset.hasRates, false);
  assert.equal(reset.lifetimeLossPct, undefined);
  const recovered = (await monitor.poll(5000)).reading;
  assert.equal(recovered.downBps, 20);
  assert.equal(recovered.lossPct, 5);
  assert.equal((await monitor.poll(6000)).kind, "no-socket");
  const reconnected = (await monitor.poll(7000)).reading;
  assert.notEqual(reconnected.sessionId, first.sessionId);
  assert.equal(reconnected.hasRates, false);
});

test("debug hook reports sockets found and how the session socket was picked", async () => {
  const socket = { localAddr: "localhost", localPort: 22, peerAddr: "example", peerPort: 123, bytesSent: 1 };
  const monitor = new SshMonitor(async () => [socket]);
  const lines = [];
  monitor.debug = (m) => lines.push(m);
  await monitor.poll(1000);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /1 established socket\(s\)/);
  assert.match(lines[0], /example:123/);
  assert.match(lines[0], /picked example:123/);
});
