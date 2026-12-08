# Agent guidelines

## Commit messages and PR titles

Releases are automated, so commit messages and pull request titles must follow the [Conventional Commits](https://www.conventionalcommits.org/) format that [semantic-release](https://semantic-release.org/) reads to pick the next version and write the changelog.

```
<type>(<optional scope>): <short summary>

<optional body>

<optional footer>
```

- **Types and version bumps**
  - `feat`: a new feature. Minor release.
  - `fix`, `perf`: a bug fix or performance improvement. Patch release.
  - `docs`, `style`, `refactor`, `test`, `build`, `ci`, `chore`, `revert`: no release.
  - A breaking change is marked with `!` after the type or scope (`feat!: ...`) or a `BREAKING CHANGE:` footer. Major release.
- **Summary**: imperative mood ("add", not "added"), lower case, no trailing period, 72 characters or fewer.
- **Body and footer**: explain the why when it is not obvious. Put `BREAKING CHANGE: <what changed and how to migrate>` and issue references (`Closes #12`) in the footer.
- **PR titles**: use the same format. PRs are squash-merged, so the PR title becomes the commit message on `main` and decides the release.
- Do not append the PR number to a title by hand; GitHub adds it on merge.

Examples:

```
feat(panel): show four weeks of history
fix: reconnect the sampler after the SSH tunnel drops
docs: add install instructions for GitHub releases
feat(storage)!: replace the JSON store with SQLite
```
