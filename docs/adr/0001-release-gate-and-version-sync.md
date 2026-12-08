# ADR 0001: Release Gate, Version Sync, and Local-Only Tagging

## Status

Accepted

## Context

Shipping releases across TypeScript packages and Expo mobile apps often fails in small, avoidable ways:
- `package.json`, Expo `app.json` (`expo.version`, `expo.android.versionCode`, `expo.ios.buildNumber`), `CHANGELOG.md`, and git tags drift apart.
- Projects do not all use `vX.Y.Z` tags; some use zero-padded prefixed schemes like `NS.00.01.00`.
- Developers or AI agents sometimes tag a release without running verification gates or accidentally push an unreviewed tag to a remote.

## Decision

1. **Zero-Config Detection with `.shipgate.json` Override**: Auto-detect `package.json`, Expo `app.json`, `CHANGELOG.md`, and git tag conventions (`vX.Y.Z` or zero-padded prefixed schemes like `NS.XX.YY.ZZ`). Allow optional `.shipgate.json` overrides (`tagPrefix`, `versionPadding`, `skipProof`).
2. **Smart Next-Version & Changelog Merge**: If `CHANGELOG.md` already has a newer top version header ahead of manifest files, propose syncing to that version; otherwise infer the bump from conventional commits since the last tag, with explicit `--bump` and `--version` overrides. Preserve existing changelog sections for the target version instead of duplicating them.
3. **Hard Pre-Release Gate via `@saksia/proof`**: Run `proof collect` before mutating files by default, degrading gracefully to `skipped` when `@saksia/proof` is unavailable and supporting `--skip-proof` / `skipProof: true`.
4. **Local-Only Release Commits & Tags**: Require a clean working tree by default (`--allow-dirty` override), warn (never block) on non-default branches, commit bumped files and `CHANGELOG.md`, create an annotated tag, and **never** push to any remote.

## Consequences

- Agents and developers get a deterministic, reversible local release commit and tag.
- Expo native build counters (`versionCode`, `buildNumber`) advance monotonically on every release without manual edits.
- Remote pushes remain strictly under human control.
