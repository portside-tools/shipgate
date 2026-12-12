<p align="center">
  <img src="assets/shipgate-pixel.svg" alt="shipgate" width="112" height="112" />
</p>

# shipgate — Opinionated Release-Ready Gate CLI, MCP Server & Skill

[![TypeScript](https://img.shields.io/badge/TypeScript-7.0-3178C6?style=flat&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20-339933?style=flat&logo=node.js&logoColor=white)](https://nodejs.org/)
[![MCP SDK](https://img.shields.io/badge/MCP-SDK_1.32-111111?style=flat&logo=modelcontextprotocol&logoColor=white)](https://modelcontextprotocol.io/)
[![Zod](https://img.shields.io/badge/Zod-4.6-3E67B1?style=flat&logo=zod&logoColor=white)](https://zod.dev/)
[![Vitest](https://img.shields.io/badge/Vitest-5.1-6E9F18?style=flat&logo=vitest&logoColor=white)](https://vitest.dev/)
[![GitHub Actions](https://img.shields.io/badge/CI-GitHub_Actions-2088FF?style=flat&logo=githubactions&logoColor=white)](https://github.com/portside-tools/shipgate/actions)
[![Agent-Agnostic](https://img.shields.io/badge/Agents-Antigravity_%7C_Claude_%7C_Cursor-6C47FF?style=flat)](https://modelcontextprotocol.io/)

An agent-agnostic **CLI, MCP server, and Skill bundle** that audits **Version Drift**, enforces a hard `@saksia/proof` **Pre-Release Gate**, atomically synchronizes `package.json`, Expo `app.json`, and `CHANGELOG.md`, and creates a local release commit and annotated git tag — **without ever pushing to a remote**.

---

## Why It Exists

Preparing releases across TypeScript packages and Expo apps breaks in predictable ways:
- `package.json`, Expo `app.json` (`expo.version`, `expo.android.versionCode`, `expo.ios.buildNumber`), `CHANGELOG.md`, and git tags silently drift out of sync.
- Not every repo uses `vX.Y.Z` tags — many use zero-padded custom prefixes like `NS.00.01.00`.
- Hand-written changelogs get overwritten or duplicated, or tags get cut before verification gates run.
- AI coding agents should never push release tags to remotes unreviewed.

`shipgate` turns release preparation into a deterministic, reversible local step guarded by `@saksia/proof`.

---

## Core Design

- **Zero-Config Version Target & Tag Scheme Detection (+ optional `.shipgate.json`)**:
  - Detects `package.json` (`version`), syncs `package-lock.json` root `version` and `packages[""].version` when present alongside `package.json`, Expo `app.json` (`expo.version`, `expo.android.versionCode`, `expo.ios.buildNumber`), and `CHANGELOG.md` latest `## [X]` header.
  - Auto-detects **Tag Scheme** from existing git tags: standard SemVer (`vX.Y.Z`) or zero-padded prefixed schemes like `NS.XX.YY.ZZ` (`NS.00.01.00`), with optional `.shipgate.json` overrides (`tagPrefix`, `versionPadding`, `skipProof`).
  - Reports **Version Drift** across manifests, `CHANGELOG.md`, and latest git tag.
- **Smart Next-Version & Changelog Engine**:
  - If `CHANGELOG.md` already has a newer version header ahead of `package.json`/`app.json` (e.g. `0.4.8` ahead of `0.4.7`), proposes syncing to that version (`changelog-sync`) and preserves the existing section.
  - Otherwise infers bump from conventional commits since the last tag (`!:` or `BREAKING CHANGE:` -> `major`, `feat` -> `minor`, `fix`/`perf` -> `patch`), always overridable with `--bump`, `--version`, or prerelease `--preid <alpha|beta|rc>` (e.g. `0.4.7` -> `0.5.0-rc.0` -> `0.5.0-rc.1`).
  - Generates grouped Markdown (`Breaking Changes`, `Features`, `Bug Fixes`, `Performance Optimizations`) or accepts custom `--notes` / `--notes-file <path>`, inserting cleanly before the first `## [` entry.
  - Infers GitHub repository URLs from `git remote get-url origin` (or `package.json` `repository`) and appends/updates Keep a Changelog comparison footer links (`[X.Y.Z]: https://github.com/org/repo/compare/<prevTag>...<newTag>`).
  - For Expo `app.json`, bumps `expo.version` and monotonically increments existing `expo.android.versionCode` (+1) and `expo.ios.buildNumber` (+1 as string).
- **Hard Pre-Release Gate & Local-Only Guardrails**:
  - Invokes `@saksia/proof` (`proof collect`) by default (checks `node_modules/.bin/proof`, sibling `../proof/dist/index.js`, or `PATH`; degrades gracefully to `skipped` if unavailable; `--skip-proof` / `skipProof: true` override).
  - Requires a clean working tree by default (`--allow-dirty` override), warns (never blocks) if not on `main`/`master`, commits bumped files + `CHANGELOG.md`, creates an annotated git tag (unless `--no-tag` or `--branch` is set), and **never pushes**.
  - Supports PR-based release workflows: `shipgate prepare --branch [name]` creates a release branch (default `release/v<nextVersion>`) without tagging, and `shipgate tag` (or `tag_release` MCP tool) cuts the annotated tag on `main`/`master` after the PR merges.
  - Best-effort `.relay/state.json` cleanup: before cutting a local release commit, `prepareRelease` automatically prunes completed (`done`) tasks from `.relay/state.json` (and stages it if tracked) while keeping `open`/`in_progress`/`blocked` tasks intact (opt out with `--no-prune-relay` / `pruneRelay: false`).
- **Changelog Release Notes Extraction & Workflow Convention**:
  - `shipgate notes` (and `get_release_notes` MCP tool) extracts the Markdown body for a version or tag from `CHANGELOG.md` so CI workflows can pass `--notes-file` to `gh release create` instead of relying solely on `--generate-notes`.
  - `shipgate check` emits a non-blocking warning if `.github/workflows/release.yml` runs `gh release create ... --generate-notes` without `--notes-file`.

---

## MCP Tools (Agent-First Loop)

| Tool | When to Call | What It Returns |
|---|---|---|
| `check_release` | **Before bumping** (read-only; optional `withProof`) | Detected **Version Targets**, **Tag Scheme**, **Version Drift**, conventional commits, proposed **Release Plan**, and Markdown summary |
| `prepare_release` | **To preview or cut a local release** (`dryRun: true` for preview, `branch` / `noTag` for PR workflows) | **Pre-Release Gate** outcome, updated files, release commit SHA, branch, annotated git tag status, and Markdown summary (never pushes) |
| `tag_release` | **After a release PR merges to `main`/`master`** | Verifies clean tree, default branch, and zero version drift, then creates the local annotated git tag (never pushes) |
| `get_release_notes` | **When publishing or inspecting notes** | Extracted `CHANGELOG.md` body for a given `version` or `tag` (defaults to `package.json` version) |

---

## CLI Usage

```bash
# Audit version targets, tag scheme, drift, and proposed next version
shipgate check [--dir <path>] [--with-proof] [--bump patch|minor|major] [--version <v>] [--preid <alpha|beta|rc>] [--notes <md>] [--skip-proof] [--json]

# Preview a release without mutating files or git
shipgate prepare --dry-run [--dir <path>] [--bump patch|minor|major] [--version <v>] [--preid <alpha|beta|rc>] [--notes <md>] [--notes-file <path>]

# Run proof gate, bump versions & changelog, commit, and create annotated tag locally
shipgate prepare [--dir <path>] [--bump patch|minor|major] [--version <v>] [--preid <alpha|beta|rc>] [--notes <md>] [--notes-file <path>] [--skip-proof] [--allow-dirty] [--prune-relay|--no-prune-relay] [--branch [name]] [--no-tag] [--json]

# PR-based release workflow: prepare on a release branch (skips tag), then tag main after merge
shipgate prepare --branch
# ...push branch, open PR, merge to main...
shipgate tag [--dir <path>] [--dry-run] [--allow-non-default-branch] [--json]

# Extract release notes for a version or tag from CHANGELOG.md
shipgate notes [--dir <path>] [--version <v>] [--tag <tag>] [--out <file>] [--json]

# Start the MCP server over stdio
shipgate mcp
```

### GitHub Release Notes Convention

In `.github/workflows/release.yml`, extract the matching `CHANGELOG.md` section into `.release-notes.md` and pass `--notes-file` to `gh release create` (with `--generate-notes` as a fallback if empty):

```yaml
- name: Extract Release Notes
  run: node dist/index.js notes --tag "${GITHUB_REF_NAME}" --out .release-notes.md
- name: Create GitHub Release
  run: |
    if [ -s .release-notes.md ]; then
      gh release create "${GITHUB_REF_NAME}" --notes-file .release-notes.md
    else
      gh release create "${GITHUB_REF_NAME}" --generate-notes
    fi
  env:
    GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}
```

---

## Optional `.shipgate.json`

Most repositories need zero config. To override tag scheme detection, proof gate defaults, or nested monorepo app targets, add `.shipgate.json`:

```json
{
  "tagPrefix": "NS.",
  "versionPadding": 2,
  "skipProof": false,
  "targets": {
    "packageJson": "apps/mobile/package.json",
    "appJson": "apps/mobile/app.json",
    "changelog": "apps/mobile/CHANGELOG.md"
  }
}
```

For monorepos with multiple independently released packages or apps, you can also pass `--dir <subpath>` (e.g. `shipgate check --dir apps/mobile`) to target a specific workspace directory directly.

---

## Setup

### 1. Run via `npx` or Build Locally

```bash
npx @saksia/shipgate check
```

Or from source:

```bash
npm install
npm run build
npm link
shipgate check
```

### 2. Optional: Register MCP Server

> **CLI-first by default:** Because releases are infrequent, `shipgate` is designed to run **CLI-first** (via `node .../shipgate/dist/index.js` or `npx @saksia/shipgate`) with its `SKILL.md` so it adds zero idle MCP processes or schema tokens. If you prefer calling `check_release` / `prepare_release` over MCP (or installed via `portside-tools` `--profile full`), add `"shipgate"` to your MCP client config:

```json
{
  "mcpServers": {
    "shipgate": {
      "command": "node",
      "args": ["/absolute/path/to/shipgate/dist/index.js"]
    }
  }
}
```

### 3. Add to Agent Instructions

```markdown
## shipgate

Before tagging or preparing a release:
1. Call shipgate's `check_release` MCP tool to inspect version drift and the proposed Release Plan.
2. Call `prepare_release` (preview with `dryRun: true` first) to run the proof gate, sync versions and `CHANGELOG.md`, and create the local release commit and annotated tag. Never push tags automatically.
```

---

## Architecture

1. **Types & Domain Contracts** (`src/types.ts`): Shared interfaces for **Version Targets**, **Tag Scheme**, **Version Drift**, **Release Plan**, and **Pre-Release Gate** results.
2. **Version & Tag Engine** (`src/versions.ts`): SemVer + prerelease (`--preid`) parser/comparator, `vX.Y.Z` and zero-padded `NS.XX.YY.ZZ` tag scheme detection, `.shipgate.json` loader, target discovery, drift checks, and atomic writers for `package.json`, `package-lock.json`, and Expo `app.json`.
3. **Changelog Engine** (`src/changelog.ts`): Conventional commit parser, bump inference, grouped Markdown generator, and smart `CHANGELOG.md` merger (preserving `## [Unreleased]` and CRLF line endings).
4. **Release Checker & Preparer** (`src/release.ts`): Git inspection, async fail-closed `@saksia/proof` pre-release gate runner, guardrails, transactional rollback on failure, local `--only` commit + annotated tag creation, and Markdown formatters.
5. **CLI, MCP Server & Skill** (`src/cli.ts`, `src/server.ts`, `src/index.ts`, `skills/shipgate/SKILL.md`): Exposes `check_release` and `prepare_release` over stdio MCP and `shipgate check` / `shipgate prepare` on the CLI.
