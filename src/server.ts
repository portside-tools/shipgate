import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  checkRelease,
  formatCheckMarkdown,
  formatPrepareMarkdown,
  formatTagMarkdown,
  getReleaseNotes,
  prepareRelease,
  tagRelease,
} from './release.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function readPackageVersion(): string {
  try {
    const pkgPath = path.resolve(__dirname, '..', 'package.json');
    const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: unknown };
    return typeof parsed.version === 'string' && parsed.version.trim()
      ? parsed.version.trim()
      : '0.1.0';
  } catch {
    return '0.1.0';
  }
}

function assertRootExists(rootDir: string): void {
  if (!existsSync(rootDir)) {
    throw new Error(`Repository root does not exist: ${rootDir}`);
  }
}

function errorResult(err: unknown) {
  const text = err instanceof Error ? err.message : String(err);
  return {
    isError: true as const,
    content: [{ type: 'text' as const, text }],
  };
}

/**
 * Create a shipgate MCP server bound to a default repository root.
 */
export function createShipgateServer(defaultRoot = process.cwd()): McpServer {
  const server = new McpServer({
    name: 'shipgate',
    version: readPackageVersion(),
  });

  server.registerTool(
    'check_release',
    {
      title: 'Check Release Readiness & Plan',
      description:
        'Read-only audit of version targets (package.json, Expo app.json, CHANGELOG.md), git tag scheme, version drift, conventional commits since last tag, and proposed next-version Release Plan. Optionally runs the @saksia/proof gate.',
      inputSchema: {
        rootDir: z
          .string()
          .optional()
          .describe('Repository root directory (defaults to current working directory).'),
        bump: z
          .enum(['patch', 'minor', 'major'])
          .optional()
          .describe('Optional explicit SemVer bump override.'),
        version: z
          .string()
          .optional()
          .describe('Optional exact target version override (e.g. "0.5.0" or "0.5.0-rc.0").'),
        preid: z
          .string()
          .regex(/^[A-Za-z][A-Za-z0-9-]*$/)
          .optional()
          .describe('Optional prerelease identifier (e.g. "alpha", "beta", "rc").'),
        notes: z
          .string()
          .optional()
          .describe('Optional custom Markdown notes for the changelog preview.'),
        withProof: z
          .boolean()
          .default(false)
          .describe('Run @saksia/proof pre-release gate during the check.'),
        skipProof: z
          .boolean()
          .default(false)
          .describe('Skip @saksia/proof even if withProof is true.'),
      },
    },
    async ({ rootDir, bump, version, preid, notes, withProof, skipProof }) => {
      try {
        const root = rootDir ?? defaultRoot;
        assertRootExists(root);
        const result = await checkRelease({
          rootDir: root,
          bump,
          version,
          preid,
          notes,
          withProof,
          skipProof,
        });
        const markdown = formatCheckMarkdown(result);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ ...result, markdown }, null, 2),
            },
          ],
        };
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'prepare_release',
    {
      title: 'Prepare Local Release Commit & Tag',
      description:
        'Enforce the @saksia/proof pre-release gate and clean-tree guardrails, atomically sync package.json, Expo app.json (versionCode/buildNumber), and CHANGELOG.md, and create a local release commit and annotated git tag without pushing. Supports dryRun: true preview.',
      inputSchema: {
        rootDir: z
          .string()
          .optional()
          .describe('Repository root directory (defaults to current working directory).'),
        bump: z
          .enum(['patch', 'minor', 'major'])
          .optional()
          .describe('Optional explicit SemVer bump override.'),
        version: z
          .string()
          .optional()
          .describe('Optional exact target version override (e.g. "0.5.0" or "0.5.0-rc.0").'),
        preid: z
          .string()
          .regex(/^[A-Za-z][A-Za-z0-9-]*$/)
          .optional()
          .describe('Optional prerelease identifier (e.g. "alpha", "beta", "rc").'),
        notes: z
          .string()
          .optional()
          .describe('Optional custom Markdown release notes for CHANGELOG.md.'),
        dryRun: z
          .boolean()
          .default(false)
          .describe('Preview planned changes and run guardrails without mutating files or git.'),
        skipProof: z
          .boolean()
          .default(false)
          .describe('Bypass the @saksia/proof pre-release gate.'),
        allowDirty: z
          .boolean()
          .default(false)
          .describe('Allow preparing a release when the git working tree has uncommitted changes.'),
        pruneRelay: z
          .boolean()
          .default(true)
          .describe('Prune completed ("done") tasks from .relay/state.json before committing (default: true).'),
        branch: z
          .union([z.string(), z.boolean()])
          .optional()
          .describe(
            'Create and switch to a release branch before committing (true defaults to "release/v<version>"). Implies noTag: true.',
          ),
        noTag: z
          .boolean()
          .default(false)
          .describe('Skip creating an annotated git tag (useful for PR-based release workflows).'),
      },
    },
    async ({
      rootDir,
      bump,
      version,
      preid,
      notes,
      dryRun,
      skipProof,
      allowDirty,
      pruneRelay,
      branch,
      noTag,
    }) => {
      try {
        const root = rootDir ?? defaultRoot;
        assertRootExists(root);
        const result = await prepareRelease({
          rootDir: root,
          bump,
          version,
          preid,
          notes,
          dryRun,
          skipProof,
          allowDirty,
          pruneRelay,
          branch,
          noTag,
        });
        const markdown = formatPrepareMarkdown(result);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ ...result, markdown }, null, 2),
            },
          ],
        };
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'get_release_notes',
    {
      title: 'Extract Release Notes from CHANGELOG.md',
      description:
        'Extract the Markdown release notes body for a specific version or git tag from CHANGELOG.md (defaults to package.json version if neither version nor tag is provided).',
      inputSchema: {
        rootDir: z
          .string()
          .optional()
          .describe('Repository root directory (defaults to current working directory).'),
        version: z
          .string()
          .optional()
          .describe('Target version (e.g. "0.4.0").'),
        tag: z
          .string()
          .optional()
          .describe('Target git tag (e.g. "v0.4.0" or "NS.00.04.00").'),
      },
    },
    async ({ rootDir, version, tag }) => {
      try {
        const root = rootDir ?? defaultRoot;
        assertRootExists(root);
        const result = getReleaseNotes({
          rootDir: root,
          version,
          tag,
        });
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'tag_release',
    {
      title: 'Create Annotated Release Tag on Default Branch',
      description:
        'Verify clean git state on main/master with no version drift between manifests and CHANGELOG.md, and create a local annotated git tag (never pushes). Supports dryRun: true preview.',
      inputSchema: {
        rootDir: z
          .string()
          .optional()
          .describe('Repository root directory (defaults to current working directory).'),
        dryRun: z
          .boolean()
          .default(false)
          .describe('Preview tag creation and run guardrails without creating a git tag.'),
        allowNonDefaultBranch: z
          .boolean()
          .default(false)
          .describe('Allow creating the release tag when not on main or master.'),
      },
    },
    async ({ rootDir, dryRun, allowNonDefaultBranch }) => {
      try {
        const root = rootDir ?? defaultRoot;
        assertRootExists(root);
        const result = await tagRelease({
          rootDir: root,
          dryRun,
          allowNonDefaultBranch,
        });
        const markdown = formatTagMarkdown(result);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ ...result, markdown }, null, 2),
            },
          ],
        };
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  return server;
}
