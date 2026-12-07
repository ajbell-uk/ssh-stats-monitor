const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  parseSsOutput,
  selectSessionSocket,
  sessionIdentityFromEnv,
  socketKey,
} = require("../out/socketStats");

test("parses IPv4 and IPv6 sockets and their TCP details", () => {
  const sockets = parseSsOutput(
    "Recv-Q Send-Q Local Address:Port Peer Address:Port\n" +
    "0 0 192.0.2.10:22 198.51.100.4:54321\n" +
    "  rtt:12.5/2.1 minrtt:9.2 bytes_sent:1000 bytes_received:400 bytes_retrans:20 cwnd:10 rto:210 backoff:1\n" +
    "0 0 [2001:db8::1]:22 [2001:db8::2]:1234\n" +
    "  rtt:1.2/0.3 bytes_sent:3\n"
  );
  assert.deepEqual(sockets[0], {
    localAddr: "192.0.2.10", localPort: 22,
    peerAddr: "198.51.100.4", peerPort: 54321,
    rttMs: 12.5, rttVarMs: 2.1, minRttMs: 9.2,
    bytesSent: 1000, bytesReceived: 400, bytesRetrans: 20,
    cwnd: 10, rtoMs: 210, backoff: 1,
  });
  assert.equal(sockets.length, 2);
  assert.equal(sockets[1].peerAddr, "2001:db8::2");
  assert.equal(sockets[1].peerPort, 1234);
  assert.equal(sockets[1].bytesReceived, undefined);
  assert.equal(sockets[1].bytesRetrans, undefined);
  assert.equal(sockets[1].minRttMs, undefined);
  assert.equal(socketKey(sockets[0]), "192.0.2.10:22|198.51.100.4:54321");
});

test("ignores headers, malformed lines and orphaned details", () => {
  assert.deepEqual(parseSsOutput("State Recv-Q Send-Q Local Peer\n  bytes_sent:42\nbad line\n0 0 invalid peer\n"), []);
});

test("selects the exact SSH_CONNECTION socket or falls back to the busiest", () => {
  const sockets = parseSsOutput(
    "0 0 192.0.2.1:22 198.51.100.1:1000\n  bytes_sent:10 bytes_received:20\n" +
    "0 0 192.0.2.1:22 198.51.100.2:2000\n  bytes_sent:100 bytes_received:200\n"
  );
  const identity = sessionIdentityFromEnv({ SSH_CONNECTION: "198.51.100.1 1000 192.0.2.1 22" });
  assert.deepEqual(selectSessionSocket(sockets, identity), { socket: sockets[0], exact: true });
  assert.deepEqual(selectSessionSocket(sockets, undefined), { socket: sockets[1], exact: false });
  assert.deepEqual(selectSessionSocket(sockets, { ...identity, clientPort: 9999 }), {
    socket: sockets[1], exact: false,
  });
  assert.equal(selectSessionSocket([], identity), undefined);
});

test("rejects absent and malformed SSH_CONNECTION values", () => {
  assert.equal(sessionIdentityFromEnv({}), undefined);
  assert.equal(sessionIdentityFromEnv({ SSH_CONNECTION: "host bad server 22" }), undefined);
  assert.equal(sessionIdentityFromEnv({ SSH_CONNECTION: "host 123" }), undefined);
});
