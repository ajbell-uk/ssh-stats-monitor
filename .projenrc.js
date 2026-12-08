const { javascript } = require("projen");
const { JobPermission } = require("projen/lib/github/workflows-model");

const project = new javascript.NodeProject({
  name: "ssh-stats-monitor",
  defaultReleaseBranch: "main",
  packageManager: javascript.NodePackageManager.NPM,
  projenVersion: "0.105.15",
  devDeps: ["@types/node@^18.19.0", "@types/vscode@^1.75.0", "typescript@^5.4.0"],
  licensed: false,
  release: false,
  depsUpgrade: false,
  buildWorkflow: false,
  githubOptions: { pullRequestLint: false },
  clobber: false,
  pullRequestTemplate: false,
  npmignoreEnabled: false,
  jest: false,
  package: false,
  gitignore: ["out/", "*.vsix", "*.tsbuildinfo", ".vscode-test/"],
});

project.addFields({
  displayName: "SSH Stats Monitor",
  description: "Live RTT, jitter, retransmission and up/down speed for your Remote-SSH session, with local history.",
  version: "0.1.0",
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
      { command: "sshStats.showHistory", title: "SSH Stats: Show History" },
    ],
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
project.testTask.exec("node --test");
project.addScripts({
  compile: "tsc -p ./",
  watch: "tsc -watch -p ./",
  test: "npm run compile && node --test",
  build: "projen build",
  package: "npm run compile && powershell -ExecutionPolicy Bypass -File scripts/package.ps1",
  deploy: "npm run package && powershell -ExecutionPolicy Bypass -File scripts/deploy.ps1",
});

const triggers = { push: {}, pullRequest: {}, workflowDispatch: {} };
// StepSecurity's run policy requires Harden-Runner to be the first step of every job.
const harden = { uses: "step-security/harden-runner@a0aec960f8e7f7f2a0335a089fb53d28a4bedeab" /* v2.24.0 */, with: { "egress-policy": "audit" } };
const setup = [
  harden,
  { uses: "actions/checkout@v4" },
  { uses: "actions/setup-node@v4", with: { "node-version": "24", cache: "npm" } },
  { run: "npm ci" },
];

const ci = project.github.addWorkflow("ci");
ci.on(triggers);
ci.addJob("build", {
  runsOn: ["ubuntu-latest"],
  permissions: { contents: JobPermission.READ },
  steps: [
    ...setup,
    { run: "npm run build" },
    {
      name: "Check generated files",
      run: 'git diff --exit-code && test -z "$(git status --porcelain --untracked-files=all)"',
    },
  ],
});

const vsix = project.github.addWorkflow("vsix");
vsix.on(triggers);
vsix.addJob("package", {
  runsOn: ["windows-latest"],
  permissions: { contents: JobPermission.READ },
  steps: [
    ...setup,
    { run: "npm run package" },
    {
      uses: "actions/upload-artifact@v4",
      with: { name: "ssh-stats-monitor-vsix", path: "*.vsix", "if-no-files-found": "error" },
    },
  ],
});

project.synth();
