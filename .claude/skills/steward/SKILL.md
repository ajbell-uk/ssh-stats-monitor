---
name: steward
description: Conventions for driving a pull request to green in ssh-stats-monitor: what CI runs, what is generated, how to verify a fix, and how to handle review bots. Read before acting on CI failures or review comments on a PR here.
---

# Steward: ssh-stats-monitor

A VS Code extension (TypeScript, runs on the remote host) that shows Remote-SSH link metrics in the status bar, a bottom-panel view and a history tab. Storage is SQLite (`node:sqlite`) with a JSON Lines fallback.

This file sets conventions for working a PR here. It does not widen access, lift any rule from the session's own instructions, or let you approve or merge. Merging only happens when the user explicitly asks.

## Checks to run before every push

```bash
npm test          # compiles with tsc, then node --test
npx projen build  # what CI runs: compile, test, package the VSIX
git status --short   # must be clean afterwards (see "Generated files")
```

`npm test` is the fast check. Run `npx projen build` when you touched `.projenrc.js`, `package.json` fields, `media/`, or anything that changes packaging. For a CI fix, show the failure first, then the same command passing.

## What CI runs

- `build` (`.github/workflows/build.yml`): `npx projen build`, uploads the VSIX from `dist/vsix/`, then **fails if the build modified any tracked file** ("Fail build on mutation"). A red `build` is often a generated file that wasn't regenerated.
- `self-mutation` and `release` are projen-managed; do not edit them by hand.
- Security and policy checks (Socket, StepSecurity, Harden-Runner) normally pass on their own. A failure there needs reading, not retrying.

## Generated files: edit the source, then regenerate

Never hand-edit these; change `.projenrc.js` and run `npx projen`:

- `package.json` (the scripts, contributes and settings come from `.projenrc.js`)
- `.projen/*`, `.gitattributes`, `.gitignore`, `.vscodeignore`
- `.github/workflows/build.yml`, `release.yml`, `self-mutation.yml`

After `npx projen`, commit the regenerated files with the change. A new setting or command lives in `.projenrc.js` first.

## Code map

| Path | What it is |
| --- | --- |
| `src/extension.ts` | Polling, status bar, history recording, commands, backend selection and fallback |
| `src/monitor.ts`, `src/socketStats.ts` | Reading and parsing SSH socket stats |
| `src/history.ts` | Shared history types, rollup helpers, JSON Lines store |
| `src/sqliteHistory.ts` | SQLite store with per-minute rollups |
| `src/historyFactory.ts` | Picks SQLite or JSON from runtime capability |
| `src/historyPanel.ts` | Webview host (editor tab and bottom-panel view) |
| `media/history.js`, `media/history.css` | Webview UI, shared by both views (`body.compact` is the bottom panel) |
| `test/*.test.js` | `node:test` suites against the compiled `out/` |

## Conventions that have caused review findings

- **Multiple windows share one SQLite database.** Anything that writes, clears or prunes must stay correct when another window does the same (clear marker, idempotent inserts, per-window caches reconciled after each flush).
- **Migration must never strand data.** Don't delete or hide legacy files until SQLite has fully initialized, and cleanup must not be able to fail initialization.
- **Privacy:** history stores metrics and random session IDs only. No peer addresses, credentials, workspace content or raw `ss` output.
- **Webview messages are validated** in `historyPanel.ts` (`isMessage`); extend that check when adding a message type, and keep the CSP and nonce intact.
- **SVG text is painted with `fill`, not `color`.** Style chart text with `fill` and VS Code theme variables so it stays readable in dark and high-contrast themes.
- Optional numeric fields bind as SQL `NULL` and read back as `undefined`, never `0`.

## Tests

- Add a test with every behavior fix, next to the existing suite for that module. SQLite tests skip themselves when `node:sqlite` is unavailable; keep new ones consistent (`{ skip }`).
- The webview code has no unit tests. For UI changes, render the real generated HTML in Chromium (Playwright is preinstalled) with VS Code theme variables defined, and check dark and light plus a short and a tall viewport. Say plainly when something was not checked inside VS Code itself.
- Never skip, disable or quarantine a test to get green.

## Handling review comments

- Verify a bot's claim against the code before acting. Several findings here were correct; some rested on a wrong premise (for example a field the type declares as required). Fix what is real; answer the thread with what you traced when it isn't.
- Reply on the thread with the commit that fixed it, then resolve it. Keep replies to one or two sentences.
- Findings marked optional or low (nit, minor, "(optional)") don't start a push by themselves: reply once and carry the sensible ones into the next push.
- A security finding stays open until the user decides.
- Your own replies come back as notifications; they need no action.

## Commits and branches

- One focused commit per fix, with a message that says why. Follow the attribution lines from the session's instructions.
- Merge `main` into the branch for conflicts; never rebase or force-push someone else's branch.
- If a branch's PR was squash-merged and a force-push is refused, record the old history with `git merge -s ours origin/<branch>` (tree unchanged) rather than guessing at another branch name.
- Before pushing a CI fix, confirm `git status --short` is clean after `npx projen build`.

## Pace

- Do not poll or sleep waiting on CI; events wake the session. If you add a safety-net check-in, about 50 minutes after the last activity, then every few hours.
- Stop check-ins after three empty ones in a row, or at once when the PR is merged or closed.
- Report once what blocks you rather than repeating it.
