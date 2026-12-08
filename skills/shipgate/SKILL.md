---
name: shipgate
description: Audit version drift, enforce pre-release @saksia/proof verification, sync package.json / package-lock.json / Expo app.json / CHANGELOG.md, and create a local release commit and annotated git tag without pushing.
---

# shipgate Workflow (CLI-First)

Run `shipgate` via its CLI to avoid always-on MCP overhead for infrequent release tasks (invoke via `node <workspace>/shipgate/dist/index.js` for local clones or `npx -y @saksia/shipgate` — on Windows PowerShell 5.1, prefer `node <path>/dist/index.js` or `npx.cmd` to avoid `.ps1` execution-policy errors).

*(If the `shipgate` MCP server is explicitly enabled in this session via `--profile full`, you may call `check_release` / `prepare_release` instead.)*

## 1. Audit Release Readiness

- Run the read-only audit first:
  ```bash
  shipgate check --dir <repo> --json
  ```
- Inspect **Version Targets** (`package.json`, `package-lock.json`, Expo `app.json` + `versionCode`/`buildNumber`, `CHANGELOG.md`), **Version Drift**, and the proposed **Release Plan** (supports `--preid alpha|beta|rc` and `--with-proof`).

## 2. Preview, Then Prepare Release

- Preview without writing files or git state:
  ```bash
  shipgate prepare --dir <repo> --dry-run
  ```
- Prepare the local release (enforces `@saksia/proof`, bumps targets atomically with rollback safety, smart-merges `CHANGELOG.md`, commits, and creates an annotated git tag):
  ```bash
  shipgate prepare --dir <repo> [--bump patch|minor|major] [--version <v>] [--preid rc] [--notes-file <path>]
  ```
- `shipgate` **never pushes** to remotes — leave remote publishing to the developer.
