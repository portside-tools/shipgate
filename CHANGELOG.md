# Changelog

All notable changes to this project will be documented in this file.

## [0.4.1] - 2026-12-12

### Features

- implement v0.4.1 milestone issues (#4-#10) (#12)
- compact MCP responses, sync relay HANDOFF.md on prune, update SKILL.md (#3)
- add PR release branch workflow, shipgate tag, comparison links, and CI matrix (#2)

### Bug Fixes

- apply 0.4.x fixes, backfill changelog, and use CHANGELOG.md in release workflow

## [0.4.0] - 2026-12-08

### Features

- **Automatic `.relay/state.json` Cleanup on Release (`prepareRelease` / `prepare_release`)**:
  - Automatically prunes completed (`done`) tasks from `.relay/state.json` before cutting a local release commit, while keeping `open`, `in_progress`, and `blocked` tasks intact.
  - Stages `.relay/state.json` alongside the bumped release files when tracked by git, and reports `prunedRelayTasks` in the release result.
  - Added `--prune-relay` / `--no-prune-relay` CLI flags on `shipgate prepare` and the `pruneRelay` boolean option (default `true`) on the `prepare_release` MCP tool.
- **Release Notes Extraction (`shipgate notes` & `get_release_notes`)**:
  - Added `extractChangelogSection` in `src/changelog.ts` and `getReleaseNotes` in `src/release.ts` to extract the Markdown body for a given version or tag from `CHANGELOG.md`.
  - Added the `shipgate notes [--dir <path>] [--version <v>] [--tag <tag>] [--out <file>] [--json]` CLI command and the `get_release_notes` MCP tool (defaults to `package.json` version when neither `--version` nor `--tag` is provided).
  - Updated `.github/workflows/release.yml` to extract `.release-notes.md` via `shipgate notes` and pass `--notes-file .release-notes.md` to `gh release create` (falling back to `--generate-notes` if empty).
  - Added a non-blocking warning in `shipgate check` when `.github/workflows/release.yml` uses `gh release create ... --generate-notes` without `--notes-file`.

### Bug Fixes

- **Release Safety & Windows Compatibility**:
  - Improved `package-lock.json` sync detection via `packageLockNeedsUpdate` and preserved original indentation and CRLF/LF line endings across `package.json`, `package-lock.json`, and `app.json` writes.
  - Fixed Windows `proof` binary resolution in `resolveProofRunner` to prefer `.cmd`/`.bat`/`.exe` shims from `where proof`.
  - Hardened transactional rollback in `prepareRelease` to soft-reset `HEAD~1` (or delete `HEAD` on initial commits) if tagging fails after commit creation.

## [0.3.0] - 2026-12-08

### Features

- **`package-lock.json` Version Synchronization**:
  - Automatically detects `package-lock.json` alongside `package.json` and updates both root `version` and `packages[""].version` atomically during `shipgate prepare` / `prepare_release`.
- **Prerelease SemVer Support (`--preid`)**:
  - Added `--preid <alpha|beta|rc>` CLI flag (on `shipgate check` and `shipgate prepare`) and `preid` MCP parameter to compute prerelease bumps (e.g. `0.4.7` -> `0.5.0-rc.0` -> `0.5.0-rc.1`).
- **Custom Release Notes File (`--notes-file`)**:
  - Added `--notes-file <path>` on `shipgate prepare` to supply release notes from a Markdown file in addition to inline `--notes <md>`.
- **Async Fail-Closed `@saksia/proof` Gate**:
  - Upgraded the pre-release `@saksia/proof` (`proof collect`) runner to execute asynchronously and fail closed on non-zero exit codes or malformed gate output, while still degrading to `skipped` when `proof` is unavailable or `--skip-proof` / `skipProof: true` is set.
- **CLI-First Skill & Documentation**:
  - Updated `skills/shipgate/SKILL.md` and `README.md` to document the CLI-first workflow with optional stdio MCP registration.

## [0.2.0] - 2026-12-08

### Bug Fixes & Hardening

- **Release Safety & Transactional Rollback**:
  - Hardened `shipgate` git operations (`check-ref-format` tag validation, `--end-of-options` git log parsing, `--only` commit staging) and added transactional rollback in `src/release.ts` to restore modified files if commit or tag creation fails.
  - Added `validateTagFormat`, safe `.shipgate.json` config parsing, integer checks for Expo `android.versionCode`, and `target-mismatch` / `changelog-ahead` / `changelog-behind` / `tag-ahead` / `tag-behind` drift reporting.
- **Smart `CHANGELOG.md` Merging**:
  - Updated `mergeChangelog` in `src/changelog.ts` to preserve `## [Unreleased]` sections at the top, insert new release sections before the first versioned `## [` heading, and retain CRLF line endings when present.
- **CI/CD & Packaging**:
  - Added `.github/workflows/release.yml` for tag-triggered (`v*`) npm publishing with provenance and GitHub Release creation, and updated `ci.yml`, `README.md`, `assets/shipgate-pixel.svg`, and UTF-8 encoding across `README.md` and `package.json`.

## [0.1.0] - 2026-12-08

### Features

- **Version, Tag Scheme & Changelog Engine (`src/types.ts`, `src/versions.ts`, `src/changelog.ts`)**:
  - Implemented SemVer parsing/comparison, zero-config discovery for `package.json`, Expo `app.json` (`expo.version`, `expo.android.versionCode`, `expo.ios.buildNumber`), and `CHANGELOG.md` headers, plus optional `.shipgate.json` overrides (`tagPrefix`, `versionPadding`, `skipProof`).
  - Added tag scheme auto-detection for standard SemVer (`vX.Y.Z`) and zero-padded prefixed schemes (e.g. `NS.XX.YY.ZZ`), plus conventional commit parsing (`!:` / `BREAKING CHANGE:` -> `major`, `feat` -> `minor`, `fix` / `perf` -> `patch`) and grouped Markdown generation.
- **Release Checker, Preparer & Proof Gate (`src/release.ts`)**:
  - Added `checkRelease` (read-only audit of version targets, tag scheme, version drift, and proposed release plan) and `prepareRelease` (clean-tree check with `--allow-dirty` override, `@saksia/proof` pre-release gate, version & changelog updates, local commit, and annotated git tag without ever pushing).
- **CLI, MCP Server & Agent Skill (`src/cli.ts`, `src/server.ts`, `src/index.ts`, `skills/shipgate/SKILL.md`)**:
  - Added `shipgate check`, `shipgate prepare` (including `--dry-run`, `--bump`, `--version`, `--notes`, `--skip-proof`, `--allow-dirty`, `--json`), and `shipgate mcp`.
  - Exposed `check_release` and `prepare_release` over the stdio MCP server, backed by the `test/shipgate.test.ts` Vitest suite and Anchor governance (`GLOSSARY.md`, `.anchor/invariants.md`, `docs/adr/0001-release-gate-and-version-sync.md`).

[0.4.1]: https://github.com/portside-tools/shipgate/compare/v0.4.0...v0.4.1
