import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildChangelogSection,
  extractChangelogSection,
  hasChangelogSection,
  inferBumpFromCommits,
  mergeChangelog,
  normalizeGitHubRepoUrl,
  parseConventionalCommit,
} from './changelog.js';
import type {
  CheckReleaseOptions,
  ConventionalCommit,
  FileUpdatePlan,
  GitStatusInfo,
  PrepareReleaseOptions,
  PrepareReleaseResult,
  ProofGateResult,
  ReleaseCheckResult,
  ReleaseNotesOptions,
  ReleaseNotesResult,
  TagReleaseOptions,
  TagReleaseResult,
  VersionPlan,
} from './types.js';
import {
  bumpSemver,
  compareSemver,
  detectTagScheme,
  detectTargets,
  detectVersionDrift,
  formatTag,
  getCanonicalTargetVersion,
  loadShipgateConfig,
  normalizeVersion,
  packageLockNeedsUpdate,
  parseTag,
  writeAppJsonVersion,
  writePackageJsonVersion,
  writePackageLockVersion,
} from './versions.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const MAX_BUFFER_BYTES = 20 * 1024 * 1024;
const DEFAULT_PROOF_TIMEOUT_MS = 300_000;
const IS_WIN = process.platform === 'win32';

function escapeCmdArg(arg: string): string {
  if (arg.length === 0) return '""';
  const needsQuotes = /[\s"]/.test(arg);
  if (!needsQuotes) {
    return arg.replace(/([%^|&<>()])/g, '^$1');
  }
  const escaped = arg.replace(/"/g, '\\"').replace(/%/g, '"^%"');
  return `"${escaped}"`;
}

function isSafeTagString(tag: string): boolean {
  return Boolean(tag) && !tag.startsWith('-') && !/[\s\x00-\x1f\x7f]/.test(tag);
}

function validateTagFormat(rootDir: string, tag: string, isGitRepo: boolean): string | null {
  if (!isSafeTagString(tag)) {
    return `Invalid git tag name "${tag}": must not start with "-" or contain whitespace/control characters.`;
  }
  if (isGitRepo) {
    const check = runGit(rootDir, ['check-ref-format', `refs/tags/${tag}`]);
    if (!check.ok) {
      return `Invalid git tag name "${tag}": rejected by git check-ref-format.`;
    }
  }
  return null;
}

function runGit(rootDir: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync('git', args, {
      cwd: rootDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: MAX_BUFFER_BYTES,
    });
    return { ok: true, stdout, stderr: '' };
  } catch (err) {
    const e = err as { stdout?: string | Buffer; stderr?: string | Buffer; message?: string };
    return {
      ok: false,
      stdout: e.stdout ? String(e.stdout) : '',
      stderr: e.stderr ? String(e.stderr) : (e.message ?? ''),
    };
  }
}

export function getGitStatus(rootDir: string): GitStatusInfo {
  const inside = runGit(rootDir, ['rev-parse', '--is-inside-work-tree']);
  if (!inside.ok || inside.stdout.trim() !== 'true') {
    return {
      isGitRepo: false,
      branch: null,
      isDefaultBranch: false,
      clean: false,
      dirtyFiles: [],
    };
  }

  const branchRes = runGit(rootDir, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const rawBranch = branchRes.ok ? branchRes.stdout.trim() : '';
  const branch = rawBranch && rawBranch !== 'HEAD' ? rawBranch : null;
  const isDefaultBranch = branch === 'main' || branch === 'master';

  const statusRes = runGit(rootDir, ['status', '--porcelain']);
  const dirtyFiles = statusRes.ok
    ? statusRes.stdout
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0)
        .map((line) => line.slice(3).trim())
    : [];

  return {
    isGitRepo: true,
    branch,
    isDefaultBranch,
    clean: statusRes.ok && dirtyFiles.length === 0,
    dirtyFiles,
  };
}

export function getGitTags(rootDir: string): string[] {
  const res = runGit(rootDir, ['tag', '--list']);
  if (!res.ok) return [];
  return res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export function inferGitHubRepoUrl(rootDir: string): string | null {
  const remoteRes = runGit(rootDir, ['remote', 'get-url', 'origin']);
  if (remoteRes.ok && remoteRes.stdout.trim()) {
    const normalized = normalizeGitHubRepoUrl(remoteRes.stdout.trim());
    if (normalized) return normalized;
  }

  const pkgPath = path.join(rootDir, 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
        repository?: string | { url?: string };
      };
      const rawRepo =
        typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url;
      if (rawRepo) {
        const normalized = normalizeGitHubRepoUrl(rawRepo);
        if (normalized) return normalized;
      }
    } catch {
      // Ignore malformed package.json
    }
  }

  return null;
}

export function getCommitsSinceTag(
  rootDir: string,
  latestTag: string | null,
): ConventionalCommit[] {
  if (latestTag && !isSafeTagString(latestTag)) {
    return [];
  }
  const range = latestTag ? `${latestTag}..HEAD` : 'HEAD';
  const res = runGit(rootDir, ['log', '--format=%H%x1f%s%x1f%b%x1e', '--end-of-options', range, '--']);
  if (!res.ok || !res.stdout.trim()) return [];

  const records = res.stdout.split('\x1e').filter((r) => r.trim().length > 0);
  const commits: ConventionalCommit[] = [];

  for (const record of records) {
    const [hash = '', subject = '', body = ''] = record.split('\x1f');
    if (!hash.trim() && !subject.trim()) continue;
    commits.push(parseConventionalCommit(hash, subject, body));
  }

  return commits;
}

function resolveProofRunner(rootDir: string): { command: string; argsPrefix: string[]; label: string } | null {
  const localJsEntry = path.join(rootDir, 'node_modules', '@saksia', 'proof', 'dist', 'index.js');
  if (existsSync(localJsEntry)) {
    return { command: process.execPath, argsPrefix: [localJsEntry], label: localJsEntry };
  }

  const siblingFromRoot = path.resolve(rootDir, '..', 'proof', 'dist', 'index.js');
  if (existsSync(siblingFromRoot)) {
    return { command: process.execPath, argsPrefix: [siblingFromRoot], label: siblingFromRoot };
  }

  const siblingFromShipgate = path.resolve(__dirname, '..', '..', 'proof', 'dist', 'index.js');
  if (existsSync(siblingFromShipgate)) {
    return { command: process.execPath, argsPrefix: [siblingFromShipgate], label: siblingFromShipgate };
  }

  const localBin = path.join(
    rootDir,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'proof.cmd' : 'proof',
  );
  if (existsSync(localBin)) {
    return { command: localBin, argsPrefix: [], label: localBin };
  }

  const locator = process.platform === 'win32' ? 'where' : 'which';
  const probe = spawnSync(locator, ['proof'], {
    cwd: rootDir,
    encoding: 'utf8',
    stdio: 'pipe',
  });
  if (!probe.error && probe.status === 0) {
    const resolvedLines = (probe.stdout ?? '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (process.platform === 'win32') {
      const winBin = resolvedLines.find((line) => /\.(cmd|bat|exe)$/i.test(line));
      const pathCmd = winBin ?? resolvedLines[0] ?? 'proof.cmd';
      return { command: pathCmd, argsPrefix: [], label: pathCmd };
    }
    const pathCmd = resolvedLines[0] ?? 'proof';
    return { command: pathCmd, argsPrefix: [], label: pathCmd };
  }

  return null;
}

function trimExcerpt(raw: string, maxLines = 25): string {
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.length > 0);
  if (lines.length <= maxLines) return lines.join('\n');
  return lines.slice(-maxLines).join('\n');
}

export async function runProofGate(
  rootDir: string,
  skipProof: boolean,
  timeoutMs = DEFAULT_PROOF_TIMEOUT_MS,
): Promise<ProofGateResult> {
  if (skipProof) {
    return {
      status: 'skipped',
      runner: null,
      durationMs: 0,
      summary: 'Pre-release proof gate skipped.',
    };
  }

  const startedAt = Date.now();
  const runner = resolveProofRunner(rootDir);
  if (!runner) {
    return {
      status: 'skipped',
      runner: null,
      durationMs: Date.now() - startedAt,
      summary: '@saksia/proof not found; pre-release proof gate skipped.',
    };
  }

  const runnerArgs = [...runner.argsPrefix, 'collect', '--dir', rootDir, '--json'];
  const useCmdWrapper = IS_WIN && /\.(cmd|bat)$/i.test(runner.command);
  const spawnCmd = useCmdWrapper ? 'cmd.exe' : runner.command;
  const spawnArgs = useCmdWrapper
    ? ['/d', '/s', '/c', `"${[escapeCmdArg(runner.command), ...runnerArgs.map(escapeCmdArg)].join(' ')}"`]
    : runnerArgs;

  return new Promise<ProofGateResult>((resolve) => {
    let stdout = '';
    let stderr = '';
    let totalBytes = 0;
    let settled = false;

    const child = spawn(spawnCmd, spawnArgs, {
      cwd: rootDir,
      shell: false,
      windowsVerbatimArguments: useCmdWrapper,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: !IS_WIN,
    });

    const appendCapped = (target: 'stdout' | 'stderr', chunk: Buffer): void => {
      if (totalBytes >= MAX_BUFFER_BYTES) return;
      const remaining = MAX_BUFFER_BYTES - totalBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      totalBytes += slice.length;
      const text = slice.toString('utf8');
      if (target === 'stdout') {
        stdout += text;
      } else {
        stderr += text;
      }
    };

    child.stdout?.on('data', (chunk: Buffer) => appendCapped('stdout', chunk));
    child.stderr?.on('data', (chunk: Buffer) => appendCapped('stderr', chunk));

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const finishTimeout = () => {
        const combined = `${stdout}\n${stderr}`.trim();
        resolve({
          status: 'fail',
          runner: runner.label,
          durationMs: Date.now() - startedAt,
          summary: `Pre-release @saksia/proof gate timed out after ${Math.round(timeoutMs / 1000)}s.`,
          excerpt: combined ? trimExcerpt(combined) : undefined,
        });
      };

      if (IS_WIN && child.pid) {
        const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
        });
        let done = false;
        const doneOnce = () => {
          if (done) return;
          done = true;
          finishTimeout();
        };
        killer.once('close', doneOnce);
        killer.once('error', () => {
          child.kill();
          doneOnce();
        });
      } else if (!IS_WIN && child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          child.kill('SIGKILL');
        }
        finishTimeout();
      } else {
        child.kill();
        finishTimeout();
      }
    }, timeoutMs);

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        status: 'fail',
        runner: runner.label,
        durationMs: Date.now() - startedAt,
        summary: `Pre-release @saksia/proof execution failed (${err.message}).`,
      });
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const durationMs = Date.now() - startedAt;

      if (code === 0) {
        resolve({
          status: 'pass',
          runner: runner.label,
          durationMs,
          summary: 'All @saksia/proof verification gates passed.',
        });
        return;
      }

      const combined = `${stdout}\n${stderr}`.trim();
      resolve({
        status: 'fail',
        runner: runner.label,
        durationMs,
        summary: `Pre-release @saksia/proof gate failed (exit code ${code ?? 'unknown'}).`,
        excerpt: trimExcerpt(combined),
      });
    });
  });
}

function buildVersionPlan(
  rootDir: string,
  options: { bump?: 'patch' | 'minor' | 'major'; version?: string; preid?: string; notes?: string },
  targets: ReturnType<typeof detectTargets>,
  tagScheme: ReturnType<typeof detectTagScheme>,
  commits: ConventionalCommit[],
): VersionPlan {
  const currentVersion = getCanonicalTargetVersion(targets, tagScheme);
  let nextVersion: string;
  let bump: VersionPlan['bump'];
  let reason: VersionPlan['reason'];

  if (options.version) {
    const normalized = normalizeVersion(options.version);
    if (!normalized) {
      throw new Error(
        `Invalid explicit version "${options.version}". Expected X.Y.Z or X.Y.Z-<preid>.<num>.`,
      );
    }
    nextVersion = normalized;
    bump = 'explicit';
    reason = 'explicit-version';
  } else if (options.bump) {
    nextVersion = bumpSemver(currentVersion, options.bump, options.preid);
    bump = options.bump;
    reason = 'explicit-bump';
  } else if (
    !options.preid &&
    targets.changelog.latestVersion &&
    compareSemver(targets.changelog.latestVersion, currentVersion) > 0
  ) {
    nextVersion = targets.changelog.latestVersion;
    bump = 'sync';
    reason = 'changelog-sync';
  } else {
    const inferred = inferBumpFromCommits(commits);
    if (inferred) {
      nextVersion = bumpSemver(currentVersion, inferred, options.preid);
      bump = inferred;
      reason = 'conventional-commits';
    } else {
      nextVersion = bumpSemver(currentVersion, 'patch', options.preid);
      bump = 'patch';
      reason = 'default-patch';
    }
  }

  const nextTag = formatTag(nextVersion, tagScheme);
  const changelogPath = path.join(rootDir, 'CHANGELOG.md');
  const existingChangelog = existsSync(changelogPath)
    ? readFileSync(changelogPath, 'utf8')
    : null;
  const preserveExistingChangelogSection =
    existingChangelog !== null && hasChangelogSection(existingChangelog, nextVersion, nextTag);

  const changelogSectionPreview = preserveExistingChangelogSection
    ? `Preserving existing CHANGELOG.md section for ${nextVersion}.`
    : buildChangelogSection(nextVersion, commits, { notes: options.notes });

  const filesToUpdate: FileUpdatePlan[] = [];
  if (targets.packageJson && targets.packageJson.version !== nextVersion) {
    filesToUpdate.push({
      file: 'package.json',
      summary: `version: ${targets.packageJson.version} -> ${nextVersion}`,
    });
  }
  const lockCheck = packageLockNeedsUpdate(rootDir, nextVersion);
  if (lockCheck.needed) {
    filesToUpdate.push({
      file: 'package-lock.json',
      summary: `version: ${lockCheck.currentVersion ?? 'unknown'} -> ${nextVersion}`,
    });
  }
  if (targets.appJson) {
    const parts = [`expo.version: ${targets.appJson.version} -> ${nextVersion}`];
    if (targets.appJson.androidVersionCode !== undefined) {
      parts.push(
        `android.versionCode: ${targets.appJson.androidVersionCode} -> ${targets.appJson.androidVersionCode + 1}`,
      );
    }
    if (
      targets.appJson.iosBuildNumber !== undefined &&
      /^\d+$/.test(targets.appJson.iosBuildNumber.trim())
    ) {
      const nextIos = String(Number(targets.appJson.iosBuildNumber.trim()) + 1);
      parts.push(`ios.buildNumber: "${targets.appJson.iosBuildNumber}" -> "${nextIos}"`);
    }
    filesToUpdate.push({
      file: 'app.json',
      summary: parts.join(', '),
    });
  }
  if (!preserveExistingChangelogSection) {
    filesToUpdate.push({
      file: 'CHANGELOG.md',
      summary: targets.changelog.exists
        ? `Insert ## [${nextVersion}] section`
        : `Create CHANGELOG.md with ## [${nextVersion}]`,
    });
  }

  return {
    currentVersion,
    nextVersion,
    nextTag,
    bump,
    reason,
    preserveExistingChangelogSection,
    changelogSectionPreview,
    filesToUpdate,
  };
}

function checkPackageLockDependencySyncFallback(rootDir: string): string | null {
  try {
    const pkg = JSON.parse(readFileSync(path.join(rootDir, 'package.json'), 'utf8')) as Record<
      string,
      unknown
    >;
    const lock = JSON.parse(readFileSync(path.join(rootDir, 'package-lock.json'), 'utf8')) as {
      packages?: Record<string, Record<string, unknown>>;
    };
    const rootEntry = lock.packages?.[''];
    if (!rootEntry || typeof rootEntry !== 'object') {
      return null;
    }
    const sections = [
      'dependencies',
      'devDependencies',
      'optionalDependencies',
      'peerDependencies',
    ] as const;
    for (const section of sections) {
      const pkgDeps = (pkg[section] as Record<string, string> | undefined) ?? {};
      const lockDeps = (rootEntry[section] as Record<string, string> | undefined) ?? {};
      const pkgKeys = Object.keys(pkgDeps).sort();
      const lockKeys = Object.keys(lockDeps).sort();
      if (pkgKeys.length !== lockKeys.length) {
        return `package-lock.json is out of sync with package.json (${section} mismatch). Run "npm install" to update the lockfile.`;
      }
      for (let i = 0; i < pkgKeys.length; i += 1) {
        const key = pkgKeys[i]!;
        if (key !== lockKeys[i] || pkgDeps[key] !== lockDeps[key]) {
          return `package-lock.json is out of sync with package.json (${section}.${key} mismatch). Run "npm install" to update the lockfile.`;
        }
      }
    }
    return null;
  } catch {
    return null;
  }
}

function checkPackageLockSync(rootDir: string): string | null {
  if (
    !existsSync(path.join(rootDir, 'package.json')) ||
    !existsSync(path.join(rootDir, 'package-lock.json'))
  ) {
    return null;
  }

  const res = spawnSync(IS_WIN ? 'npm.cmd' : 'npm', ['ci', '--dry-run', '--ignore-scripts'], {
    cwd: rootDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: IS_WIN,
    timeout: 30_000,
  });

  if (res.error) {
    return checkPackageLockDependencySyncFallback(rootDir);
  }

  if (res.status !== 0) {
    return 'package-lock.json is out of sync with package.json (npm ci --dry-run failed). Run "npm install" to update the lockfile.';
  }

  return null;
}

export async function checkRelease(options: CheckReleaseOptions): Promise<ReleaseCheckResult> {
  const rootDir = path.resolve(options.rootDir);
  const config = loadShipgateConfig(rootDir);
  const git = getGitStatus(rootDir);
  const tags = git.isGitRepo ? getGitTags(rootDir) : [];
  const tagScheme = detectTagScheme(tags, config);
  const targets = detectTargets(rootDir);
  const drift = detectVersionDrift(targets, tagScheme);
  const commitsSinceLastTag = git.isGitRepo
    ? getCommitsSinceTag(rootDir, tagScheme.latestTag)
    : [];

  const plan = buildVersionPlan(
    rootDir,
    { bump: options.bump, version: options.version, preid: options.preid, notes: options.notes },
    targets,
    tagScheme,
    commitsSinceLastTag,
  );

  const warnings: string[] = [];
  const errors: string[] = [];

  const tagError = validateTagFormat(rootDir, plan.nextTag, git.isGitRepo);
  if (tagError) {
    errors.push(tagError);
  }

  if (!git.isGitRepo) {
    errors.push(`Not a git repository: ${rootDir}`);
  } else {
    if (!git.clean) {
      warnings.push(`Working tree is dirty (${git.dirtyFiles.length} uncommitted file(s)).`);
    }
    if (git.branch && !git.isDefaultBranch) {
      warnings.push(`Current branch "${git.branch}" is not main or master.`);
    }
    if (tags.includes(plan.nextTag)) {
      errors.push(`Target git tag "${plan.nextTag}" already exists.`);
    }
  }

  if (!targets.packageJson && !targets.appJson) {
    warnings.push('No package.json or Expo app.json version target detected.');
  }

  for (const issue of drift) {
    warnings.push(`Drift (${issue.kind}): ${issue.message}`);
  }

  const lockSyncWarning = checkPackageLockSync(rootDir);
  if (lockSyncWarning) {
    warnings.push(lockSyncWarning);
  }

  const releaseWorkflowPath = path.join(rootDir, '.github', 'workflows', 'release.yml');
  if (existsSync(releaseWorkflowPath)) {
    try {
      const workflowContent = readFileSync(releaseWorkflowPath, 'utf8');
      if (
        workflowContent.includes('gh release create') &&
        workflowContent.includes('--generate-notes') &&
        !workflowContent.includes('--notes-file')
      ) {
        warnings.push(
          'Workflow .github/workflows/release.yml uses "gh release create ... --generate-notes" without "--notes-file"; consider extracting CHANGELOG.md notes with "shipgate notes" and passing "--notes-file".',
        );
      }
    } catch {
      // Ignore unreadable workflow file
    }
  }

  let proof: ProofGateResult | undefined;
  if (options.withProof) {
    const skip = Boolean(options.skipProof || config.skipProof);
    proof = await runProofGate(rootDir, skip);
    if (proof.status === 'fail') {
      errors.push(proof.summary);
    }
  }

  return {
    ok: errors.length === 0,
    rootDir,
    git,
    targets,
    tagScheme,
    drift,
    commitsSinceLastTag,
    plan,
    proof,
    warnings,
    errors,
  };
}

interface RelayTaskLike {
  id?: unknown;
  status?: unknown;
  title?: unknown;
  ref?: unknown;
  note?: unknown;
}

interface RelayHistoryLike {
  savedAt?: unknown;
  branch?: unknown;
  headCommit?: unknown;
  summary?: unknown;
  nextStepsCount?: unknown;
}

interface RelayStateLike {
  updatedAt?: unknown;
  current?: {
    branch?: unknown;
    headCommit?: unknown;
    summary?: unknown;
    nextSteps?: unknown;
    blockers?: unknown;
    decisions?: unknown;
  } | null;
  tasks?: unknown;
  history?: unknown;
}

function relaySingleLine(value: string): string {
  return value.replace(/\r?\n+/g, ' ').replace(/\s+/g, ' ').trim();
}

function relayEscapeCell(value: string): string {
  return relaySingleLine(value).replace(/\|/g, '\\|');
}

function relayShortHash(hash: unknown): string {
  return typeof hash === 'string' && hash.length > 0 ? hash.slice(0, 7) : 'none';
}

function renderRelayHandoffMarkdown(state: RelayStateLike): string {
  const lines: string[] = ['# Relay Handoff', ''];
  const current = state.current && typeof state.current === 'object' ? state.current : null;
  const updatedAt = typeof state.updatedAt === 'string' ? state.updatedAt : new Date().toISOString();

  const meta: string[] = [`**Updated:** ${updatedAt}`];
  if (typeof current?.branch === 'string' && current.branch.length > 0) {
    meta.push(`**Branch:** \`${current.branch}\``);
  }
  if (typeof current?.headCommit === 'string' && current.headCommit.length > 0) {
    meta.push(`**Commit:** \`${relayShortHash(current.headCommit)}\``);
  }
  lines.push(meta.join(' · '));

  lines.push('');
  lines.push('## Summary');
  lines.push(
    typeof current?.summary === 'string' && current.summary.length > 0
      ? current.summary
      : '_No session summary saved yet._',
  );

  if (Array.isArray(current?.nextSteps) && current.nextSteps.length > 0) {
    lines.push('');
    lines.push('## Next Steps');
    for (const step of current.nextSteps) {
      if (typeof step === 'string') {
        lines.push(`- [ ] ${relaySingleLine(step)}`);
      }
    }
  }

  if (Array.isArray(current?.blockers) && current.blockers.length > 0) {
    lines.push('');
    lines.push('## Blockers');
    for (const blocker of current.blockers) {
      if (typeof blocker === 'string') {
        lines.push(`- ${relaySingleLine(blocker)}`);
      }
    }
  }

  if (Array.isArray(current?.decisions) && current.decisions.length > 0) {
    lines.push('');
    lines.push('## Decisions');
    for (const decision of current.decisions) {
      if (typeof decision === 'string') {
        lines.push(`- ${relaySingleLine(decision)}`);
      }
    }
  }

  const tasks = Array.isArray(state.tasks) ? (state.tasks as RelayTaskLike[]) : [];
  if (tasks.length > 0) {
    lines.push('');
    lines.push('## Tasks');
    lines.push('| ID | Status | Title | Ref | Note |');
    lines.push('| --- | --- | --- | --- | --- |');
    for (const task of tasks) {
      const id = typeof task.id === 'string' ? relayEscapeCell(task.id) : '';
      const status = typeof task.status === 'string' ? task.status : '';
      const title = typeof task.title === 'string' ? relayEscapeCell(task.title) : '';
      const ref = typeof task.ref === 'string' && task.ref.length > 0 ? relayEscapeCell(task.ref) : '';
      const note = typeof task.note === 'string' && task.note.length > 0 ? relayEscapeCell(task.note) : '';
      lines.push(`| ${id} | \`${status}\` | ${title} | ${ref} | ${note} |`);
    }
  }

  const history = Array.isArray(state.history) ? (state.history as RelayHistoryLike[]) : [];
  if (history.length > 0) {
    lines.push('');
    lines.push(`## Recent History (${history.length})`);
    for (const entry of history) {
      const refBits = [
        typeof entry.branch === 'string' && entry.branch.length > 0 ? `\`${entry.branch}\`` : null,
        typeof entry.headCommit === 'string' && entry.headCommit.length > 0
          ? `\`${relayShortHash(entry.headCommit)}\``
          : null,
      ]
        .filter(Boolean)
        .join(' ');
      const savedAt = typeof entry.savedAt === 'string' ? entry.savedAt : '';
      const prefix = refBits ? `${savedAt} (${refBits})` : savedAt;
      const summary = typeof entry.summary === 'string' ? relaySingleLine(entry.summary) : '';
      const nextCount = typeof entry.nextStepsCount === 'number' ? entry.nextStepsCount : 0;
      lines.push(`- **${prefix}:** ${summary} _(${nextCount} next step(s))_`);
    }
  }

  return `${lines.join('\n')}\n`;
}

/**
 * Best-effort cleanup of completed (`status === 'done'`) tasks in `.relay/state.json`.
 * Also re-renders `.relay/HANDOFF.md` when it exists so it stays in sync.
 * Never throws or fails a release; returns the number of pruned tasks.
 */
export function pruneRelayDoneTasks(rootDir: string): number {
  const relayDir = path.join(path.resolve(rootDir), '.relay');
  const statePath = path.join(relayDir, 'state.json');
  const handoffPath = path.join(relayDir, 'HANDOFF.md');
  let tmpPath: string | null = null;
  let handoffTmpPath: string | null = null;
  try {
    if (!existsSync(statePath)) return 0;
    const raw = readFileSync(statePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return 0;
    }

    const state = parsed as Record<string, unknown>;
    if (!Array.isArray(state.tasks)) {
      return 0;
    }

    const beforeCount = state.tasks.length;
    const remaining = state.tasks.filter((task) => {
      if (!task || typeof task !== 'object' || Array.isArray(task)) return true;
      return (task as Record<string, unknown>).status !== 'done';
    });

    const removedCount = beforeCount - remaining.length;
    if (removedCount === 0) {
      return 0;
    }

    const updated = {
      ...state,
      updatedAt: new Date().toISOString(),
      tasks: remaining,
    };

    const stamp = `${process.pid}.${Date.now()}`;
    tmpPath = `${statePath}.${stamp}.tmp`;
    writeFileSync(tmpPath, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');
    renameSync(tmpPath, statePath);
    tmpPath = null;

    if (existsSync(handoffPath)) {
      handoffTmpPath = `${handoffPath}.${stamp}.tmp`;
      writeFileSync(handoffTmpPath, renderRelayHandoffMarkdown(updated), 'utf8');
      renameSync(handoffTmpPath, handoffPath);
      handoffTmpPath = null;
    }

    return removedCount;
  } catch {
    for (const leftover of [tmpPath, handoffTmpPath]) {
      if (leftover) {
        try {
          rmSync(leftover, { force: true });
        } catch {
          // Ignore cleanup failure
        }
      }
    }
    return 0;
  }
}

export async function prepareRelease(
  options: PrepareReleaseOptions,
): Promise<PrepareReleaseResult> {
  const rootDir = path.resolve(options.rootDir);
  const config = loadShipgateConfig(rootDir);
  const check = await checkRelease({
    rootDir,
    bump: options.bump,
    version: options.version,
    preid: options.preid,
    notes: options.notes,
    withProof: false,
  });

  const warnings = [...check.warnings];
  const errors = [...check.errors];
  const noTag = Boolean(options.noTag || options.branch);

  // Idempotency for PR-based release workflow (#6):
  // If already on a `release/v*` branch matching package.json / app.json / CHANGELOG.md,
  // avoid creating another `release/v*` branch and double-bumping the version.
  const currentBranch = check.git.branch;
  const releaseBranchMatch = currentBranch ? /^release\/v(.+)$/.exec(currentBranch) : null;
  const requestedSameBranch =
    options.branch === true ||
    (typeof options.branch === 'string' &&
      (options.branch.trim() === '' || options.branch.trim() === currentBranch));
  if (releaseBranchMatch && requestedSameBranch && !options.bump) {
    const branchVersion = releaseBranchMatch[1];
    const pkgVer = check.targets.packageJson
      ? normalizeVersion(check.targets.packageJson.version)
      : null;
    const appVer = check.targets.appJson ? normalizeVersion(check.targets.appJson.version) : null;
    const changelogVer = check.targets.changelog.latestVersion;
    const hasManifestMatch =
      (pkgVer !== null || appVer !== null) &&
      (!pkgVer || pkgVer === branchVersion) &&
      (!appVer || appVer === branchVersion);
    const hasChangelogMatch = !check.targets.changelog.exists || changelogVer === branchVersion;
    const matchesExplicitVersion =
      !options.version ||
      normalizeVersion(options.version) === branchVersion ||
      options.version === branchVersion;

    if (hasManifestMatch && hasChangelogMatch && matchesExplicitVersion) {
      if (check.git.isGitRepo && !check.git.clean && !options.allowDirty) {
        errors.push('Working tree is not clean. Commit or stash changes, or pass --allow-dirty.');
      }

      const skipProof = Boolean(options.skipProof || config.skipProof);
      const proof =
        errors.length === 0 && !options.dryRun
          ? await runProofGate(rootDir, skipProof)
          : {
              status: 'skipped' as const,
              runner: null,
              durationMs: 0,
              summary:
                errors.length > 0
                  ? 'Skipped proof gate because pre-flight guardrails failed.'
                  : 'Skipped proof gate in dry-run mode.',
            };
      if (proof.status === 'fail') {
        errors.push(proof.summary);
      }

      const existingTag = formatTag(branchVersion, check.tagScheme);
      const idempotentPlan: VersionPlan = {
        ...check.plan,
        currentVersion: branchVersion,
        nextVersion: branchVersion,
        nextTag: existingTag,
        filesToUpdate: [],
      };

      if (errors.length > 0) {
        return {
          ok: false,
          dryRun: Boolean(options.dryRun),
          rootDir,
          version: branchVersion,
          tag: existingTag,
          tagCreated: false,
          branch: currentBranch,
          commitSha: null,
          updatedFiles: [],
          plan: idempotentPlan,
          proof,
          warnings,
          errors,
        };
      }

      const headShaRes = runGit(rootDir, ['rev-parse', '--short', 'HEAD']);
      const currentHeadSha = headShaRes.ok ? headShaRes.stdout.trim() || null : null;
      return {
        ok: true,
        dryRun: Boolean(options.dryRun),
        rootDir,
        version: branchVersion,
        tag: existingTag,
        tagCreated: false,
        branch: currentBranch,
        commitSha: options.dryRun ? null : currentHeadSha,
        updatedFiles: [],
        plan: idempotentPlan,
        proof,
        warnings: [
          ...warnings,
          `Already on release branch "${currentBranch}" matching version ${branchVersion}; skipping duplicate bump.`,
        ],
        errors: [],
      };
    }
  }

  const targetBranch =
    options.branch === true || (typeof options.branch === 'string' && options.branch.trim() === '')
      ? `release/v${check.plan.nextVersion}`
      : typeof options.branch === 'string'
        ? options.branch.trim()
        : null;

  if (targetBranch && check.git.isGitRepo) {
    const refCheck = runGit(rootDir, ['check-ref-format', `refs/heads/${targetBranch}`]);
    if (!refCheck.ok) {
      errors.push(`Invalid release branch name "${targetBranch}".`);
    } else {
      const existsRes = runGit(rootDir, [
        'show-ref',
        '--verify',
        '--quiet',
        `refs/heads/${targetBranch}`,
      ]);
      if (existsRes.ok) {
        errors.push(`Release branch "${targetBranch}" already exists.`);
      }
    }
  }

  if (check.git.isGitRepo && !check.git.clean && !options.allowDirty) {
    errors.push('Working tree is not clean. Commit or stash changes, or pass --allow-dirty.');
  }

  const skipProof = Boolean(options.skipProof || config.skipProof);
  const proof =
    errors.length === 0
      ? await runProofGate(rootDir, skipProof)
      : {
          status: 'skipped' as const,
          runner: null,
          durationMs: 0,
          summary: 'Skipped proof gate because pre-flight guardrails failed.',
        };

  if (proof.status === 'fail') {
    errors.push(proof.summary);
  }

  if (errors.length > 0) {
    return {
      ok: false,
      dryRun: Boolean(options.dryRun),
      rootDir,
      version: check.plan.nextVersion,
      tag: check.plan.nextTag,
      tagCreated: false,
      branch: targetBranch,
      commitSha: null,
      updatedFiles: [],
      plan: check.plan,
      proof,
      warnings,
      errors,
    };
  }

  if (options.dryRun) {
    return {
      ok: true,
      dryRun: true,
      rootDir,
      version: check.plan.nextVersion,
      tag: check.plan.nextTag,
      tagCreated: false,
      branch: targetBranch,
      commitSha: null,
      updatedFiles: check.plan.filesToUpdate.map((f) => f.file),
      plan: check.plan,
      proof,
      warnings,
      errors: [],
    };
  }

  const candidateFiles = [
    'package.json',
    'package-lock.json',
    'app.json',
    'CHANGELOG.md',
    '.relay/state.json',
    '.relay/HANDOFF.md',
  ];
  const snapshots = new Map<string, string | null>();
  for (const rel of candidateFiles) {
    const abs = path.join(rootDir, rel);
    snapshots.set(rel, existsSync(abs) ? readFileSync(abs, 'utf8') : null);
  }

  const previousBranch = check.git.branch;
  const previousHeadSha = check.git.isGitRepo
    ? runGit(rootDir, ['rev-parse', 'HEAD']).stdout.trim() || null
    : null;
  let branchCreated = false;
  let commitCreated = false;
  const rollback = (): void => {
    if (commitCreated) {
      const hasParent = runGit(rootDir, ['rev-parse', '--verify', 'HEAD~1']).ok;
      if (hasParent) {
        runGit(rootDir, ['reset', '--soft', 'HEAD~1']);
      } else {
        runGit(rootDir, ['update-ref', '-d', 'HEAD']);
      }
    }
    for (const [rel, original] of snapshots.entries()) {
      const abs = path.join(rootDir, rel);
      try {
        if (original === null) {
          if (existsSync(abs)) {
            rmSync(abs, { force: true });
          }
        } else {
          writeFileSync(abs, original, 'utf8');
        }
      } catch {
        // Best-effort restore
      }
    }
    runGit(rootDir, ['reset', 'HEAD', '--', ...candidateFiles]);
    if (branchCreated && targetBranch) {
      if (previousBranch) {
        runGit(rootDir, ['checkout', previousBranch]);
      } else if (previousHeadSha) {
        runGit(rootDir, ['checkout', '--detach', previousHeadSha]);
      }
      runGit(rootDir, ['branch', '-D', targetBranch]);
    }
  };

  const updatedFiles: string[] = [];
  let commitSha: string | null = null;
  let prunedRelayTasks = 0;
  let tagCreated = false;

  try {
    if (targetBranch) {
      const branchRes = runGit(rootDir, ['checkout', '-b', targetBranch]);
      if (!branchRes.ok) {
        throw new Error(
          `Failed to create release branch ${targetBranch}: ${branchRes.stderr || branchRes.stdout}`,
        );
      }
      branchCreated = true;
    }

    if (check.targets.packageJson) {
      if (writePackageJsonVersion(rootDir, check.plan.nextVersion)) {
        updatedFiles.push('package.json');
      }
    }

    if (writePackageLockVersion(rootDir, check.plan.nextVersion)) {
      updatedFiles.push('package-lock.json');
    }

    if (check.targets.appJson) {
      const expoOutcome = writeAppJsonVersion(rootDir, check.plan.nextVersion);
      if (expoOutcome.updated) {
        updatedFiles.push('app.json');
      }
    }

    const changelogPath = path.join(rootDir, 'CHANGELOG.md');
    const existingChangelog = existsSync(changelogPath)
      ? readFileSync(changelogPath, 'utf8')
      : null;
    const repoUrl = inferGitHubRepoUrl(rootDir);
    const prevTag =
      check.tagScheme.latestTag ??
      (check.targets.changelog.latestVersion
        ? formatTag(check.targets.changelog.latestVersion, check.tagScheme)
        : null);
    const merged = mergeChangelog(
      existingChangelog,
      check.plan.nextVersion,
      check.plan.changelogSectionPreview,
      check.plan.nextTag,
      {
        repoUrl,
        prevTag,
        newTag: check.plan.nextTag,
      },
    );

    if (!merged.preserved) {
      writeFileSync(changelogPath, merged.content, 'utf8');
      updatedFiles.push('CHANGELOG.md');
    }

    if (options.pruneRelay !== false) {
      prunedRelayTasks = pruneRelayDoneTasks(rootDir);
      if (prunedRelayTasks > 0) {
        if (runGit(rootDir, ['ls-files', '--error-unmatch', '.relay/state.json']).ok) {
          updatedFiles.push('.relay/state.json');
        }
        if (runGit(rootDir, ['ls-files', '--error-unmatch', '.relay/HANDOFF.md']).ok) {
          updatedFiles.push('.relay/HANDOFF.md');
        }
      }
    }

    if (updatedFiles.length > 0) {
      const addRes = runGit(rootDir, ['add', '--', ...updatedFiles]);
      if (!addRes.ok) {
        throw new Error(`Failed to stage release files: ${addRes.stderr}`);
      }
    }

    const commitArgs =
      updatedFiles.length > 0
        ? ['commit', '--only', '-m', `chore(release): ${check.plan.nextTag}`, '--', ...updatedFiles]
        : ['commit', '--allow-empty', '-m', `chore(release): ${check.plan.nextTag}`];

    const commitRes = runGit(rootDir, commitArgs);
    if (!commitRes.ok) {
      throw new Error(`Failed to create release commit: ${commitRes.stderr || commitRes.stdout}`);
    }
    commitCreated = true;

    const shaRes = runGit(rootDir, ['rev-parse', '--short', 'HEAD']);
    commitSha = shaRes.ok ? shaRes.stdout.trim() : null;

    if (!noTag) {
      const tagRes = runGit(rootDir, [
        'tag',
        '-a',
        '-m',
        `Release ${check.plan.nextTag}`,
        '--end-of-options',
        check.plan.nextTag,
      ]);
      if (!tagRes.ok) {
        throw new Error(`Failed to create annotated tag ${check.plan.nextTag}: ${tagRes.stderr}`);
      }
      tagCreated = true;
    }
  } catch (err) {
    rollback();
    throw err;
  }

  return {
    ok: true,
    dryRun: false,
    rootDir,
    version: check.plan.nextVersion,
    tag: check.plan.nextTag,
    tagCreated,
    branch: targetBranch,
    commitSha,
    updatedFiles,
    plan: check.plan,
    proof,
    prunedRelayTasks,
    warnings,
    errors: [],
  };
}

export async function tagRelease(options: TagReleaseOptions): Promise<TagReleaseResult> {
  const rootDir = path.resolve(options.rootDir);
  const git = getGitStatus(rootDir);
  const warnings: string[] = [];
  const errors: string[] = [];

  if (!git.isGitRepo) {
    errors.push(`Not a git repository: ${rootDir}`);
    return {
      ok: false,
      dryRun: Boolean(options.dryRun),
      rootDir,
      version: null,
      tag: null,
      tagCreated: false,
      branch: null,
      commitSha: null,
      warnings,
      errors,
    };
  }

  if (!git.clean) {
    errors.push(
      `Working tree is not clean (${git.dirtyFiles.length} uncommitted file(s)). Commit or stash changes before tagging.`,
    );
  }

  if (!git.isDefaultBranch && !options.allowNonDefaultBranch) {
    errors.push(
      `Current branch "${git.branch ?? 'detached'}" is not main or master. Switch to main/master or pass allowNonDefaultBranch.`,
    );
  }

  const config = loadShipgateConfig(rootDir);
  const tags = getGitTags(rootDir);
  const tagScheme = detectTagScheme(tags, config);
  const targets = detectTargets(rootDir);

  const pkgVersion = targets.packageJson
    ? (normalizeVersion(targets.packageJson.version) ?? targets.packageJson.version)
    : null;
  const appVersion = targets.appJson
    ? (normalizeVersion(targets.appJson.version) ?? targets.appJson.version)
    : null;

  if (!pkgVersion && !appVersion) {
    errors.push('No package.json or Expo app.json version target detected.');
  } else if (pkgVersion && appVersion && pkgVersion !== appVersion) {
    errors.push(
      `Version drift: package.json is ${pkgVersion} but app.json is ${appVersion}.`,
    );
  }

  const version = pkgVersion ?? appVersion;

  if (version) {
    if (!targets.changelog.exists || !targets.changelog.latestVersion) {
      errors.push(
        `CHANGELOG.md is missing or has no version header matching ${version}.`,
      );
    } else if (targets.changelog.latestVersion !== version) {
      errors.push(
        `Version drift: manifest is ${version} but CHANGELOG.md latest is ${targets.changelog.latestVersion}.`,
      );
    }
  }

  const tag = version ? formatTag(version, tagScheme) : null;
  if (tag) {
    const tagErr = validateTagFormat(rootDir, tag, git.isGitRepo);
    if (tagErr) {
      errors.push(tagErr);
    } else if (tags.includes(tag)) {
      errors.push(`Git tag "${tag}" already exists.`);
    }
  }

  const shaRes = runGit(rootDir, ['rev-parse', '--short', 'HEAD']);
  const commitSha = shaRes.ok ? shaRes.stdout.trim() : null;

  if (errors.length > 0) {
    return {
      ok: false,
      dryRun: Boolean(options.dryRun),
      rootDir,
      version,
      tag,
      tagCreated: false,
      branch: git.branch,
      commitSha,
      warnings,
      errors,
    };
  }

  if (options.dryRun || !tag) {
    return {
      ok: true,
      dryRun: Boolean(options.dryRun),
      rootDir,
      version,
      tag,
      tagCreated: false,
      branch: git.branch,
      commitSha,
      warnings,
      errors: [],
    };
  }

  const tagRes = runGit(rootDir, [
    'tag',
    '-a',
    '-m',
    `Release ${tag}`,
    '--end-of-options',
    tag,
  ]);
  if (!tagRes.ok) {
    errors.push(`Failed to create annotated tag ${tag}: ${tagRes.stderr || tagRes.stdout}`);
    return {
      ok: false,
      dryRun: false,
      rootDir,
      version,
      tag,
      tagCreated: false,
      branch: git.branch,
      commitSha,
      warnings,
      errors,
    };
  }

  return {
    ok: true,
    dryRun: false,
    rootDir,
    version,
    tag,
    tagCreated: true,
    branch: git.branch,
    commitSha,
    warnings,
    errors: [],
  };
}

export function getReleaseNotes(options: ReleaseNotesOptions): ReleaseNotesResult {
  const rootDir = path.resolve(options.rootDir);
  const changelogPath = path.join(rootDir, 'CHANGELOG.md');

  let tag = options.tag?.trim() || null;
  let version = options.version?.trim() ? (normalizeVersion(options.version) ?? options.version.trim()) : null;

  if (!version && tag) {
    const parsed = parseTag(tag);
    version = parsed ? parsed.version : normalizeVersion(tag);
  }

  if (!version && !tag) {
    const targets = detectTargets(rootDir);
    if (targets.packageJson?.version) {
      version = normalizeVersion(targets.packageJson.version) ?? targets.packageJson.version;
    }
  }

  if (!existsSync(changelogPath) || (!version && !tag)) {
    return {
      ok: true,
      found: false,
      rootDir,
      version,
      tag,
      notes: null,
      changelogPath,
    };
  }

  const content = readFileSync(changelogPath, 'utf8');
  const notes = extractChangelogSection(content, version ?? '', tag ?? undefined);

  return {
    ok: true,
    found: notes !== null,
    rootDir,
    version,
    tag,
    notes,
    changelogPath,
  };
}

export function formatCheckMarkdown(result: ReleaseCheckResult): string {
  const lines: string[] = [];
  const badge = result.ok ? 'READY' : 'BLOCKED';
  lines.push(`## Shipgate Check [${badge}]`);
  lines.push('');
  lines.push(`- **Branch:** \`${result.git.branch ?? 'detached'}\` (${result.git.clean ? 'clean' : 'dirty'})`);
  lines.push(
    `- **Tag Scheme:** prefix \`${result.tagScheme.prefix || '(none)'}\`, padding \`${result.tagScheme.padding}\` (${result.tagScheme.source})${result.tagScheme.latestTag ? ` — latest \`${result.tagScheme.latestTag}\`` : ''}`,
  );
  lines.push(
    `- **Proposed Release:** \`${result.plan.currentVersion}\` -> **\`${result.plan.nextVersion}\`** (tag \`${result.plan.nextTag}\`, reason: \`${result.plan.reason}\`)`,
  );
  lines.push(`- **Commits Since Last Tag:** ${result.commitsSinceLastTag.length}`);
  lines.push('');

  lines.push('### Version Targets');
  lines.push('| Target | Detected Version | Details |');
  lines.push('| --- | --- | --- |');
  if (result.targets.packageJson) {
    lines.push(`| \`package.json\` | \`${result.targets.packageJson.version}\` | Node package |`);
  }
  if (result.targets.appJson) {
    const extra: string[] = [];
    if (result.targets.appJson.androidVersionCode !== undefined) {
      extra.push(`versionCode=${result.targets.appJson.androidVersionCode}`);
    }
    if (result.targets.appJson.iosBuildNumber !== undefined) {
      extra.push(`buildNumber=${result.targets.appJson.iosBuildNumber}`);
    }
    lines.push(`| \`app.json\` | \`${result.targets.appJson.version}\` | Expo ${extra.join(', ')} |`);
  }
  lines.push(
    `| \`CHANGELOG.md\` | ${result.targets.changelog.latestVersion ? `\`${result.targets.changelog.latestVersion}\`` : '_none_'} | ${result.targets.changelog.exists ? 'Present' : 'Will be created'} |`,
  );

  if (result.plan.filesToUpdate.length > 0) {
    lines.push('');
    lines.push('### Planned File Updates');
    for (const item of result.plan.filesToUpdate) {
      lines.push(`- \`${item.file}\`: ${item.summary}`);
    }
  }

  if (result.proof) {
    lines.push('');
    lines.push(`### Pre-Release Proof Gate: **${result.proof.status.toUpperCase()}** (${result.proof.durationMs}ms)`);
    lines.push(`- ${result.proof.summary}`);
    if (result.proof.excerpt) {
      lines.push('');
      lines.push('```text');
      lines.push(result.proof.excerpt);
      lines.push('```');
    }
  }

  if (result.warnings.length > 0) {
    lines.push('');
    lines.push('### Warnings');
    for (const w of result.warnings) {
      lines.push(`- ${w}`);
    }
  }

  if (result.errors.length > 0) {
    lines.push('');
    lines.push('### Errors');
    for (const e of result.errors) {
      lines.push(`- ${e}`);
    }
  }

  return lines.join('\n');
}

export function formatPrepareMarkdown(result: PrepareReleaseResult): string {
  const lines: string[] = [];
  const label = result.dryRun ? (result.ok ? 'DRY RUN' : 'BLOCKED') : result.ok ? 'PREPARED' : 'FAILED';
  lines.push(`## Shipgate Prepare [${label}]`);
  lines.push('');
  lines.push(`- **Version:** \`${result.version}\``);
  lines.push(`- **Tag:** \`${result.tag}\`${result.tagCreated ? '' : ' (not created)'}`);
  if (result.branch) {
    lines.push(`- **Branch:** \`${result.branch}\``);
  }
  if (result.commitSha) {
    lines.push(`- **Commit:** \`${result.commitSha}\``);
  }
  lines.push(`- **Proof Gate:** **${result.proof.status.toUpperCase()}** — ${result.proof.summary}`);
  if (result.prunedRelayTasks && result.prunedRelayTasks > 0) {
    lines.push(
      `- **Relay Cleanup:** Pruned ${result.prunedRelayTasks} completed task(s) from \`.relay/state.json\``,
    );
  }

  if (result.updatedFiles.length > 0) {
    lines.push('');
    lines.push(result.dryRun ? '### Files That Would Be Updated' : '### Updated Files');
    for (const file of result.updatedFiles) {
      lines.push(`- \`${file}\``);
    }
  }

  if (result.warnings.length > 0) {
    lines.push('');
    lines.push('### Warnings');
    for (const w of result.warnings) {
      lines.push(`- ${w}`);
    }
  }

  if (result.errors.length > 0) {
    lines.push('');
    lines.push('### Errors');
    for (const e of result.errors) {
      lines.push(`- ${e}`);
    }
  }

  if (result.ok && !result.dryRun) {
    lines.push('');
    if (result.branch) {
      lines.push(
        `> Release branch \`${result.branch}\` created and committed. Push the branch, open a PR, and run \`shipgate tag\` after merge.`,
      );
    } else if (!result.tagCreated) {
      lines.push(
        '> Local release commit created (tag skipped). Remote was not modified; run `shipgate tag` when ready to tag.',
      );
    } else {
      lines.push(
        '> Local release commit and annotated tag created. Remote was not modified; publish manually when ready.',
      );
    }
  }

  return lines.join('\n');
}

export function formatTagMarkdown(result: TagReleaseResult): string {
  const lines: string[] = [];
  const label = result.dryRun ? (result.ok ? 'DRY RUN' : 'BLOCKED') : result.ok ? 'TAGGED' : 'FAILED';
  lines.push(`## Shipgate Tag [${label}]`);
  lines.push('');
  if (result.version) {
    lines.push(`- **Version:** \`${result.version}\``);
  }
  if (result.tag) {
    lines.push(`- **Tag:** \`${result.tag}\``);
  }
  if (result.branch) {
    lines.push(`- **Branch:** \`${result.branch}\``);
  }
  if (result.commitSha) {
    lines.push(`- **Commit:** \`${result.commitSha}\``);
  }

  if (result.warnings.length > 0) {
    lines.push('');
    lines.push('### Warnings');
    for (const w of result.warnings) {
      lines.push(`- ${w}`);
    }
  }

  if (result.errors.length > 0) {
    lines.push('');
    lines.push('### Errors');
    for (const e of result.errors) {
      lines.push(`- ${e}`);
    }
  }

  if (result.ok && !result.dryRun && result.tagCreated) {
    lines.push('');
    lines.push(`> Annotated git tag \`${result.tag}\` created locally. Remote was not modified; push manually when ready.`);
  }

  return lines.join('\n');
}
