---
name: shipgate
description: Audit version drift, enforce pre-release @saksia/proof verification, sync package.json / package-lock.json / Expo app.json / CHANGELOG.md, and create a local release commit and annotated git tag without pushing.
---

# shipgate Workflow (CLI-First)

Run `shipgate` via its CLI to avoid always-on MCP overhead for infrequent release tasks (`node <workspace>/shipgate/dist/index.js` or `npx -y @saksia/shipgate`; on Windows PowerShell 5.1 prefer `node` or `npx.cmd`).

*(If the `shipgate` MCP server is enabled via `--profile full`, you may call `check_release`, `prepare_release`, `tag_release`, or `get_release_notes` instead.)*

## 1. Audit Release Readiness

- Run the read-only audit first:
  ```bash
  shipgate check --dir <repo> --json
  ```
- Inspect version targets (`package.json`, `package-lock.json`, Expo `app.json`, `CHANGELOG.md`), version drift, and the proposed release plan (supports `--preid alpha|beta|rc` and `--with-proof`).

## 2. Preview, Prepare & Tag Release

- Preview without writing files or git state:
  ```bash
  shipgate prepare --dir <repo> --dry-run
  ```
- Prepare the local release (enforces `@saksia/proof`, syncs targets atomically, smart-merges `CHANGELOG.md`, prunes done `.relay/` tasks, commits, and tags unless `--no-tag` / `--branch` is set):
  ```bash
  shipgate prepare --dir <repo> [--bump patch|minor|major] [--version <v>] [--preid rc] [--notes-file <path>] [--branch [name]] [--no-tag]
  ```
- For PR-based workflows (`--branch`), merge the release PR then tag the default branch:
  ```bash
  shipgate tag --dir <repo> [--dry-run]
  ```
- Extract release notes from `CHANGELOG.md` (plain Markdown by default):
  ```bash
  shipgate notes --dir <repo> [--version <v> | --tag <t>]
  ```
- `shipgate` **never pushes** to remotes — leave remote publishing to the developer.
