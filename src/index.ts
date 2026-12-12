#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { parseCheckArgs, parseNotesArgs, parsePrepareArgs, parseTagArgs } from './cli.js';
import {
  checkRelease,
  formatCheckMarkdown,
  formatPrepareMarkdown,
  formatTagMarkdown,
  getReleaseNotes,
  prepareRelease,
  tagRelease,
} from './release.js';
import { createShipgateServer } from './server.js';

const USAGE = `shipgate - Opinionated release-ready gate CLI and MCP server

Usage:
  shipgate                Start the MCP server over stdio
  shipgate mcp            Start the MCP server over stdio
  shipgate check [--dir <path>] [--with-proof] [--bump patch|minor|major] [--version <v>] [--preid <alpha|beta|rc>] [--notes <md>] [--skip-proof] [--json]
                          Audit version targets, tag scheme, drift, and next-version plan
  shipgate prepare [--dir <path>] [--bump patch|minor|major] [--version <v>] [--preid <alpha|beta|rc>] [--notes <md>] [--notes-file <path>] [--dry-run] [--skip-proof] [--allow-dirty] [--prune-relay|--no-prune-relay] [--branch [name]] [--no-tag] [--json]
                          Run pre-release proof gate, bump versions & changelog, commit, and tag locally (never pushes)
  shipgate tag [--dir <path>] [--dry-run] [--allow-non-default-branch] [--json]
                          Create an annotated git tag for the current synced version on main/master
  shipgate notes [--dir <path>] [--version <v>] [--tag <tag>] [--out <file>] [--json]
                          Extract release notes for a version or tag from CHANGELOG.md`;

async function main(): Promise<void> {
  const [, , command, ...args] = process.argv;
  const defaultRoot = process.cwd();

  if (command === '--help' || command === '-h') {
    console.log(USAGE);
    return;
  }

  if (command === 'check') {
    if (args.includes('--help') || args.includes('-h')) {
      console.log(USAGE);
      return;
    }
    const parsed = parseCheckArgs(args);
    const result = await checkRelease({
      rootDir: parsed.rootDir ?? defaultRoot,
      withProof: parsed.withProof,
      skipProof: parsed.skipProof,
      bump: parsed.bump,
      version: parsed.version,
      preid: parsed.preid,
      notes: parsed.notes,
    });
    console.log(parsed.json ? JSON.stringify(result, null, 2) : formatCheckMarkdown(result));
    process.exitCode = result.ok ? 0 : 1;
    return;
  }

  if (command === 'prepare') {
    if (args.includes('--help') || args.includes('-h')) {
      console.log(USAGE);
      return;
    }
    const parsed = parsePrepareArgs(args);
    if (parsed.notes && parsed.notesFile) {
      throw new Error('Cannot specify both --notes and --notes-file.');
    }
    const notes = parsed.notesFile
      ? readFileSync(
          path.isAbsolute(parsed.notesFile)
            ? parsed.notesFile
            : path.resolve(defaultRoot, parsed.notesFile),
          'utf8',
        )
      : parsed.notes;
    const result = await prepareRelease({
      rootDir: parsed.rootDir ?? defaultRoot,
      bump: parsed.bump,
      version: parsed.version,
      preid: parsed.preid,
      notes,
      dryRun: parsed.dryRun,
      skipProof: parsed.skipProof,
      allowDirty: parsed.allowDirty,
      pruneRelay: parsed.pruneRelay,
      branch: parsed.branch,
      noTag: parsed.noTag,
    });
    console.log(parsed.json ? JSON.stringify(result, null, 2) : formatPrepareMarkdown(result));
    process.exitCode = result.ok ? 0 : 1;
    return;
  }

  if (command === 'tag') {
    if (args.includes('--help') || args.includes('-h')) {
      console.log(USAGE);
      return;
    }
    const parsed = parseTagArgs(args);
    const result = await tagRelease({
      rootDir: parsed.rootDir ?? defaultRoot,
      dryRun: parsed.dryRun,
      allowNonDefaultBranch: parsed.allowNonDefaultBranch,
    });
    console.log(parsed.json ? JSON.stringify(result, null, 2) : formatTagMarkdown(result));
    process.exitCode = result.ok ? 0 : 1;
    return;
  }

  if (command === 'notes') {
    if (args.includes('--help') || args.includes('-h')) {
      console.log(USAGE);
      return;
    }
    const parsed = parseNotesArgs(args);
    const result = getReleaseNotes({
      rootDir: parsed.rootDir ?? defaultRoot,
      version: parsed.version,
      tag: parsed.tag,
    });
    if (parsed.out) {
      const outPath = path.isAbsolute(parsed.out)
        ? parsed.out
        : path.resolve(defaultRoot, parsed.out);
      writeFileSync(outPath, result.notes ? `${result.notes}\n` : '', 'utf8');
    }
    if (parsed.json) {
      console.log(JSON.stringify(result, null, 2));
    } else if (!parsed.out) {
      if (result.notes) {
        console.log(result.notes);
      } else {
        console.error(
          `No changelog section found for ${result.tag ?? result.version ?? 'unknown version'} in ${result.changelogPath}.`,
        );
      }
    }
    return;
  }

  if (!command || command === 'mcp') {
    const server = createShipgateServer(defaultRoot);
    const transport = new StdioServerTransport();
    await server.connect(transport);
    return;
  }

  console.error(`Unknown command: ${command}\nRun "shipgate --help" for usage.`);
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
