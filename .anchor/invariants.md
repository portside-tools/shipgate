# Invariants

## Keep stdout clean in MCP server and core modules
- **paths**: `src/types.ts`, `src/versions.ts`, `src/changelog.ts`, `src/release.ts`, `src/server.ts`, `src/cli.ts`
- **forbid**: `/console\.log\(/`
- **reason**: MCP stdio transport uses stdout for JSON-RPC frames; never write console.log from core or server modules.

## Never push to git remotes automatically
- **paths**: `src/**/*.ts`
- **forbid**: `/\bgit\s+push\b/`
- **reason**: shipgate prepares local release commits and annotated tags only; pushing to remotes is always an explicit human decision.
