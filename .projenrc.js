const { Component, javascript, TextFile } = require("projen");
const { JobPermission } = require("projen/lib/github/workflows-model");

const project = new javascript.NodeProject({
  name: "ssh-stats-monitor",
  defaultReleaseBranch: "main",
  packageManager: javascript.NodePackageManager.NPM,
  projenVersion: "0.105.15",
  devDeps: ["@types/node@^18.19.0", "@types/vscode@^1.75.0", "typescript@^5.4.0", "@vscode/vsce@4.1.1", "conventional-changelog-conventionalcommits@10.4.0"],
  licensed: false,
  release: true,
  majorVersion: 0,
  releaseToNpm: false,
  depsUpgrade: false,
  buildWorkflow: true,
  workflowNodeVersion: "24",
  // The PR build runs the PR's own code, so it only gets read access. Fixes for generated-file
  // drift are pushed by the separate self-mutation workflow instead.
  buildWorkflowOptions: { permissions: { contents: JobPermission.READ } },
  githubOptions: {
    mergify: false,
    // Same types as the rules in AGENTS.md, so the PR title lint matches semantic-release.
    pullRequestLintOptions: {
      semanticTitleOptions: { types: ["feat", "fix", "perf", "docs", "style", "refactor", "test", "build", "ci", "chore", "revert"] },
    },
  },
  clobber: false,
  pullRequestTemplate: false,
  npmignoreEnabled: false,
  jest: false,
  gitignore: ["out/", "/dist/", "*.vsix", "*.tsbuildinfo", ".vscode-test/"],
});

project.addFields({
  displayName: "SSH Stats Monitor",
  description: "Live RTT, jitter, retransmission and up/down speed for your Remote-SSH session, with local history.",
  publisher: "local",
  private: true,
  license: "MIT",
  author: "Nick Chernuha",
  repository: { type: "git", url: "https://github.com/NikolayChernuha/ssh-stats-monitor.git" },
  bugs: { url: "https://github.com/NikolayChernuha/ssh-stats-monitor/issues" },
  engines: { vscode: "^1.75.0" },
  categories: ["Other"],
  keywords: ["ssh", "remote", "network", "latency", "status bar"],
  extensionKind: ["workspace"],
  activationEvents: ["onStartupFinished"],
  main: "./out/extension.js",
  contributes: {
    commands: [
      { command: "sshStats.showDetails", title: "SSH Stats: Show Connection Details" },
      { command: "sshStats.showDiagnostics", title: "SSH Stats: Show Diagnostics" },
      { command: "sshStats.showHistory", title: "SSH Stats: Show History" },
      { command: "sshStats.showPanel", title: "SSH Stats: Show Live Metrics Panel" },
    ],
    viewsContainers: {
      panel: [{ id: "sshStats", title: "SSH Stats", icon: "media/panel-icon.svg" }],
    },
    views: {
      sshStats: [{ type: "webview", id: "sshStats.livePanel", name: "Metrics" }],
    },
    configuration: {
      title: "SSH Stats Monitor",
      properties: {
        "sshStats.pollIntervalMs": {
          type: "number", default: 1000, minimum: 250,
          description: "How often to sample the SSH socket, in milliseconds.",
        },
        "sshStats.rttWarnMs": {
          type: "number", default: 80,
          description: "Round-trip time above this (ms) colours the status bar as a warning.",
        },
        "sshStats.rttCritMs": {
          type: "number", default: 200,
          description: "Round-trip time above this (ms) colours the status bar as an error.",
        },
        "sshStats.lossWarnPct": {
          type: "number", default: 0.5,
          description: "Retransmission rate above this (%) colours the status bar as a warning.",
        },
        "sshStats.lossCritPct": {
          type: "number", default: 2,
          description: "Retransmission rate above this (%) colours the status bar as an error.",
        },
        "sshStats.showSpeed": {
          type: "boolean", default: true,
          description: "Show up/down throughput of the SSH tunnel in the status bar.",
        },
        "sshStats.debug": {
          type: "boolean", default: false,
          description: "Log every poll to the SSH Stats output channel: sockets found, whether SSH_CONNECTION matched, and which socket was picked. Includes peer addresses.",
        },
        "sshStats.history.enabled": {
          type: "boolean", default: true,
          description: "Record SSH metrics locally and enable the history panel.",
        },
        "sshStats.history.retentionHours": {
          type: "number", default: 24, minimum: 1,
          description: "Retain full-resolution SSH samples for this many hours. Faster polling uses the sample limit sooner and shortens the effective raw history. Longer-term history is kept as per-minute rollups (see rollupRetentionDays).",
        },
        "sshStats.history.maxSamples": {
          type: "number", default: 100000, minimum: 1, maximum: 1000000,
          description: "Maximum number of retained full-resolution SSH metric samples.",
        },
        "sshStats.history.rollupRetentionDays": {
          type: "number", default: 35, minimum: 1, maximum: 365,
          description: "Retain per-minute SSH metric rollups for this many days. Requires a Node.js runtime with node:sqlite (22.13+); otherwise only full-resolution samples are kept.",
        },
      },
    },
  },
});

project.compileTask.exec("tsc -p ./");
// `package` (run by `build` and by the release workflow) emits the installable extension.
project.packageTask.exec("npm run vsix");
project.testTask.exec("node --test");
project.addScripts({
  compile: "tsc -p ./",
  watch: "tsc -watch -p ./",
  test: "npm run compile && node --test",
  build: "projen build",
  // Cross-platform (also used by `npm run deploy` on Windows), so no `mkdir -p`.
  vsix: "npm run compile && node -e \"require('fs').mkdirSync('dist/vsix',{recursive:true})\" && vsce package --no-dependencies --out dist/vsix/",
  deploy: "npm run vsix && powershell -ExecutionPolicy Bypass -File scripts/deploy.ps1",
});

// Ship only the compiled output, media and manifest files in the .vsix.
new TextFile(project, ".vscodeignore", {
  lines: [
    ".github/**", ".claude/**", ".projen/**", ".projenrc.js", ".gitattributes", ".gitignore",
    "src/**", "test/**", "scripts/**", "tsconfig.json", "*.tsbuildinfo",
    "node_modules/**", "dist/**", "out/**/*.map", "*.vsix", "package-lock.json",
  ],
});

const vsixArtifact = "ssh-stats-monitor-vsix";

// Every build (PRs and manual runs) uploads the installable .vsix as a downloadable artifact.
project.buildWorkflow.addPostBuildSteps({
  name: "Upload VSIX",
  uses: "actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9",
  with: { name: vsixArtifact, path: "dist/vsix/*.vsix", "if-no-files-found": "error" },
});

// Releases attach the versioned .vsix to the GitHub release that projen creates.
project.release.publisher.addGitHubPostPublishingSteps({
  name: "Upload VSIX to release",
  if: "${{ !inputs.dry_run }}",
  env: { GITHUB_TOKEN: "${{ secrets.GITHUB_TOKEN }}", RELEASE_TAG_FILE: "dist/releasetag.txt" },
  run: 'gh release upload "$(cat "$RELEASE_TAG_FILE")" dist/vsix/*.vsix -R "$GITHUB_REPOSITORY" --clobber',
});

// StepSecurity's run policy requires Harden-Runner to be the first step of every job,
// including the jobs projen generates. Runs last so it sees every job.
class HardenRunner extends Component {
  preSynthesize() {
    const harden = {
      name: "Harden Runner",
      uses: "step-security/harden-runner@a0aec960f8e7f7f2a0335a089fb53d28a4bedeab", // v2.24.0
      with: { "egress-policy": "audit" },
    };
    for (const workflow of this.project.github.workflows) {
      for (const [id, job] of Object.entries(workflow.jobs)) {
        if (job.steps === undefined) continue;
        const original = job.steps;
        // projen renders a job's `tools` as setup steps *before* its own steps, which would put
        // them ahead of Harden-Runner. Turn Node into an explicit step placed after it instead.
        const { tools, ...rest } = job;
        const setup = [];
        if (tools) {
          const { node, ...others } = tools;
          if (Object.keys(others).length > 0) throw new Error(`${workflow.name}/${id}: unsupported tools ${Object.keys(others)}`);
          if (node) {
            setup.push({
              uses: "actions/setup-node@v7.1.0",
              with: { "node-version": node.version, "package-manager-cache": false },
            });
          }
        }
        // Some jobs build their steps lazily, so keep this lazy as well.
        const steps = () => [harden, ...setup, ...(typeof original === "function" ? original() : original)];
        workflow.updateJob(id, { ...rest, steps });
      }
    }
  }
}
new HardenRunner(project);

project.synth();
