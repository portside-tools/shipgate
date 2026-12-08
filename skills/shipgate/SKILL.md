---
name: shipgate
description: Audit version drift, enforce pre-release @saksia/proof verification, sync package.json / Expo app.json / CHANGELOG.md, and create a local release commit and annotated git tag without pushing.
---

# shipgate Workflow

Use `shipgate`'s MCP tools whenever preparing a release or checking version alignment across manifests, `CHANGELOG.md`, and git tags.

## 1. Audit Release Readiness (`check_release`)

- Call `check_release` first (read-only) to inspect:
  - Detected **Version Targets** (`package.json`, Expo `app.json` + `versionCode`/`buildNumber`, `CHANGELOG.md`).
  - Auto-detected **Tag Scheme** (`vX.Y.Z`, `NS.XX.YY.ZZ`, or `.shipgate.json` override).
  - **Version Drift** across manifests, changelog, and latest git tag.
  - Proposed **Release Plan** (syncing to a newer `CHANGELOG.md` header, or inferring bump from conventional commits).
- Pass `withProof: true` if you want to run the `@saksia/proof` **Pre-Release Gate** during the audit.
- Pass `preid` (e.g. `"alpha"`, `"beta"`, `"rc"`, or CLI `--preid <id>`) to compute prerelease SemVer versions (`0.4.7` -> `0.5.0-rc.0` -> `0.5.0-rc.1`).

## 2. Preview or Prepare Release (`prepare_release`)

- Call `prepare_release` with `dryRun: true` first to preview exact file updates, changelog section, and tag name.
- Call `prepare_release` (default `dryRun: false`) to:
  1. Enforce the `@saksia/proof` **Pre-Release Gate** and clean working tree guardrails.
  2. Atomically bump `package.json` (plus `package-lock.json` root `version` and `packages[""].version` when present), Expo `app.json` (`expo.version`, `android.versionCode` +1, `ios.buildNumber` +1), and smart-merge `CHANGELOG.md` (supports `--notes-file <path>` on CLI for multi-line release notes).
  3. Create a local release commit (`chore(release): <tag>`) and annotated git tag.
- `shipgate` **never pushes** to remotes — leave remote publishing to the developer.
