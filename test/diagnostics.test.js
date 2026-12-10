const { test } = require("node:test");
const assert = require("node:assert/strict");
const { collectDiagnostics } = require("../out/diagnostics");

const SS_ALL = "Recv-Q Send-Q Local Address:Port Peer Address:Port\n0 0 10.0.0.2:22 10.0.0.9:51000";

test("diagnostics report a missing ss and an unset SSH_CONNECTION", async () => {
  const exec = async (cmd) => `failed: \`${cmd}\` not found on PATH`;
  const out = await collectDiagnostics("dev-container", "1.2.3", exec, {});
  assert.match(out, /SSH Stats Monitor 1\.2\.3/);
  assert.match(out, /remoteName\s*: dev-container/);
  assert.match(out, /SSH_CONNECTION\s*: \(unset\)\s+<- not usable/);
  assert.match(out, /ss version\s*: failed: `ss` not found on PATH/);
});

test("diagnostics list both socket queries and parse SSH_CONNECTION", async () => {
  const calls = [];
  const exec = async (cmd, args) => {
    calls.push([cmd, ...args].join(" "));
    return args[0] === "-V" ? "ss utility, iproute2-6.1.0\nextra" : args.includes("( sport = :ssh )") ? "ssh-only" : SS_ALL;
  };
  const out = await collectDiagnostics(undefined, "0.0.0", exec, { SSH_CONNECTION: "10.0.0.9 51000 10.0.0.2 22" });
  assert.equal(calls.length, 3);
  assert.match(out, /\(none — local window\)/);
  assert.match(out, /SSH_CONNECTION\s*: 10\.0\.0\.9 51000 10\.0\.0\.2 22\n/);
  assert.doesNotMatch(out, /not usable/);
  assert.match(out, /ss version\s*: ss utility, iproute2-6\.1\.0\n/);
  assert.ok(out.includes(SS_ALL) && out.includes("ssh-only"));
});

test("diagnostics say (none) when ss prints nothing", async () => {
  const out = await collectDiagnostics("ssh-remote", "0.0.0", async () => "", {});
  assert.equal((out.match(/\(none\)/g) || []).length, 2);
});
