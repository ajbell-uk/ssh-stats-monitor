import { execFile } from "child_process";
import { existsSync, readFileSync } from "fs";
import { hostname } from "os";
import { sessionIdentityFromEnv } from "./socketStats";

export type CommandRunner = (cmd: string, args: string[]) => Promise<string>;

const run: CommandRunner = (cmd, args) => {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 4000 }, (err, stdout, stderr) => {
      if (err) {
        const code = (err as NodeJS.ErrnoException).code;
        resolve(`failed: ${code === "ENOENT" ? `\`${cmd}\` not found on PATH` : err.message}${stderr ? ` (${stderr.trim()})` : ""}`);
        return;
      }
      resolve((stdout || stderr).trim());
    });
  });
};

export function containerHint(): string {
  const hints: string[] = [];
  if (existsSync("/.dockerenv")) hints.push("/.dockerenv present");
  try {
    if (/docker|containerd|kubepods|libpod/.test(readFileSync("/proc/1/cgroup", "utf8"))) {
      hints.push("container cgroup");
    }
  } catch {
    /* not Linux, or /proc unavailable */
  }
  return hints.length ? hints.join(", ") : "none detected";
}

/**
 * Everything needed to work out why no SSH socket is being found, in one block that can be
 * pasted into a bug report. Addresses are included on purpose — they are what the
 * matching is done on — so review it before sharing publicly.
 */
export async function collectDiagnostics(
  remoteName: string | undefined,
  version: string,
  exec: CommandRunner = run,
  env: NodeJS.ProcessEnv = process.env
): Promise<string> {
  const run = exec;
  const identity = sessionIdentityFromEnv(env);
  const established = await run("ss", ["-tn", "state", "established"]);
  const sshOnly = await run("ss", ["-tin", "state", "established", "( sport = :ssh )"]);

  return [
    `SSH Stats Monitor ${version}`,
    `vscode.env.remoteName : ${remoteName ?? "(none — local window)"}`,
    `platform              : ${process.platform}, node ${process.version}`,
    `hostname              : ${hostname()}`,
    `container hints       : ${containerHint()}`,
    `SSH_CONNECTION        : ${env.SSH_CONNECTION ?? "(unset)"}${identity ? "" : "  <- not usable for exact matching"}`,
    `SSH_CLIENT / SSH_TTY  : ${env.SSH_CLIENT ?? "(unset)"} / ${env.SSH_TTY ?? "(unset)"}`,
    `ss version            : ${(await run("ss", ["-V"])).split("\n")[0]}`,
    "",
    "$ ss -tn state established   (all established TCP sockets this process can see)",
    established || "(none)",
    "",
    "$ ss -tin state established '( sport = :ssh )'   (what the extension reads)",
    sshOnly || "(none)",
    "",
    "Reading the result:",
    "- `ss` not found: install iproute2 in the container.",
    "- No sshd socket in the first list: this process is in a different network namespace from sshd (add --network=host to the dev container).",
    "- Socket present but SSH_CONNECTION unset: the extension falls back to the busiest SSH socket (a guess if several sessions are open).",
  ].join("\n");
}
