import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildChangelogSection,
  hasChangelogSection,
  inferBumpFromCommits,
  mergeChangelog,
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
  VersionPlan,
} from './types.js';
import {
  bumpSemver,
  compareSemver,
  detectTagScheme,
  detectTargets,
  detectVersionDrift,
  formatTag,
  getCanonicalManifestVersion,
  loadShipgateConfig,
  normalizeVersion,
  writeAppJsonVersion,
  writePackageJsonVersion,
} from './versions.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function runGit(rootDir: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync('git', args, {
      cwd: rootDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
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
    clean: dirtyFiles.length === 0,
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

export function getCommitsSinceTag(
  rootDir: string,
  latestTag: string | null,
): ConventionalCommit[] {
  const range = latestTag ? `${latestTag}..HEAD` : 'HEAD';
  const res = runGit(rootDir, ['log', range, '--format=%H%x1f%s%x1f%b%x1e']);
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
  const localBin = path.join(
    rootDir,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'proof.cmd' : 'proof',
  );
  if (existsSync(localBin)) {
    return { command: localBin, argsPrefix: [], label: localBin };
  }

  const siblingFromRoot = path.resolve(rootDir, '..', 'proof', 'dist', 'index.js');
  if (existsSync(siblingFromRoot)) {
    return { command: process.execPath, argsPrefix: [siblingFromRoot], label: siblingFromRoot };
  }

  const siblingFromShipgate = path.resolve(__dirname, '..', '..', 'proof', 'dist', 'index.js');
  if (existsSync(siblingFromShipgate)) {
    return { command: process.execPath, argsPrefix: [siblingFromShipgate], label: siblingFromShipgate };
  }

  const pathCmd = process.platform === 'win32' ? 'proof.cmd' : 'proof';
  const probe = spawnSync(pathCmd, ['--help'], {
    cwd: rootDir,
    encoding: 'utf8',
    shell: process.platform === 'win32',
    stdio: 'pipe',
  });
  if (!probe.error && probe.status === 0) {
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

export function runProofGate(rootDir: string, skipProof: boolean): ProofGateResult {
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

  const useShell = process.platform === 'win32' && runner.command.toLowerCase().endsWith('.cmd');
  const res = spawnSync(
    runner.command,
    [...runner.argsPrefix, 'collect', '--dir', rootDir, '--json'],
    {
      cwd: rootDir,
      encoding: 'utf8',
      shell: useShell,
      stdio: 'pipe',
    },
  );

  const durationMs = Date.now() - startedAt;

  if (res.error) {
    return {
      status: 'skipped',
      runner: runner.label,
      durationMs,
      summary: `Unable to execute @saksia/proof (${res.error.message}); gate skipped.`,
    };
  }

  if (res.status === 0) {
    return {
      status: 'pass',
      runner: runner.label,
      durationMs,
      summary: 'All @saksia/proof verification gates passed.',
    };
  }

  const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim();
  return {
    status: 'fail',
    runner: runner.label,
    durationMs,
    summary: `Pre-release @saksia/proof gate failed (exit code ${res.status ?? 'unknown'}).`,
    excerpt: trimExcerpt(combined),
  };
}

function buildVersionPlan(
  rootDir: string,
  options: { bump?: 'patch' | 'minor' | 'major'; version?: string; notes?: string },
  targets: ReturnType<typeof detectTargets>,
  tagScheme: ReturnType<typeof detectTagScheme>,
  commits: ConventionalCommit[],
): VersionPlan {
  const currentVersion = getCanonicalManifestVersion(targets, tagScheme);
  let nextVersion: string;
  let bump: VersionPlan['bump'];
  let reason: VersionPlan['reason'];

  if (options.version) {
    const normalized = normalizeVersion(options.version);
    if (!normalized) {
      throw new Error(`Invalid explicit version "${options.version}". Expected X.Y.Z.`);
    }
    nextVersion = normalized;
    bump = 'explicit';
    reason = 'explicit-version';
  } else if (options.bump) {
    nextVersion = bumpSemver(currentVersion, options.bump);
    bump = options.bump;
    reason = 'explicit-bump';
  } else if (
    targets.changelog.latestVersion &&
    compareSemver(targets.changelog.latestVersion, currentVersion) > 0
  ) {
    nextVersion = targets.changelog.latestVersion;
    bump = 'sync';
    reason = 'changelog-sync';
  } else {
    const inferred = inferBumpFromCommits(commits);
    if (inferred) {
      nextVersion = bumpSemver(currentVersion, inferred);
      bump = inferred;
      reason = 'conventional-commits';
    } else {
      nextVersion = bumpSemver(currentVersion, 'patch');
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
  if (targets.packageJson) {
    filesToUpdate.push({
      file: 'package.json',
      summary: `version: ${targets.packageJson.version} -> ${nextVersion}`,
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
    { bump: options.bump, version: options.version, notes: options.notes },
    targets,
    tagScheme,
    commitsSinceLastTag,
  );

  const warnings: string[] = [];
  const errors: string[] = [];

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

  let proof: ProofGateResult | undefined;
  if (options.withProof) {
    const skip = Boolean(options.skipProof || config.skipProof);
    proof = runProofGate(rootDir, skip);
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

export async function prepareRelease(
  options: PrepareReleaseOptions,
): Promise<PrepareReleaseResult> {
  const rootDir = path.resolve(options.rootDir);
  const config = loadShipgateConfig(rootDir);
  const check = await checkRelease({
    rootDir,
    bump: options.bump,
    version: options.version,
    notes: options.notes,
    withProof: false,
  });

  const warnings = [...check.warnings];
  const errors = [...check.errors];

  if (check.git.isGitRepo && !check.git.clean && !options.allowDirty) {
    errors.push('Working tree is not clean. Commit or stash changes, or pass --allow-dirty.');
  }

  const skipProof = Boolean(options.skipProof || config.skipProof);
  const proof =
    errors.length === 0
      ? runProofGate(rootDir, skipProof)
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
      commitSha: null,
      updatedFiles: check.plan.filesToUpdate.map((f) => f.file),
      plan: check.plan,
      proof,
      warnings,
      errors: [],
    };
  }

  const updatedFiles: string[] = [];

  if (check.targets.packageJson) {
    if (writePackageJsonVersion(rootDir, check.plan.nextVersion)) {
      updatedFiles.push('package.json');
    }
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
  const merged = mergeChangelog(
    existingChangelog,
    check.plan.nextVersion,
    check.plan.changelogSectionPreview,
    check.plan.nextTag,
  );

  if (!merged.preserved) {
    writeFileSync(changelogPath, merged.content, 'utf8');
    updatedFiles.push('CHANGELOG.md');
  }

  if (updatedFiles.length > 0) {
    const addRes = runGit(rootDir, ['add', '--', ...updatedFiles]);
    if (!addRes.ok) {
      throw new Error(`Failed to stage release files: ${addRes.stderr}`);
    }
  }

  const commitArgs =
    updatedFiles.length > 0
      ? ['commit', '-m', `chore(release): ${check.plan.nextTag}`]
      : ['commit', '--allow-empty', '-m', `chore(release): ${check.plan.nextTag}`];

  const commitRes = runGit(rootDir, commitArgs);
  if (!commitRes.ok) {
    throw new Error(`Failed to create release commit: ${commitRes.stderr || commitRes.stdout}`);
  }

  const shaRes = runGit(rootDir, ['rev-parse', '--short', 'HEAD']);
  const commitSha = shaRes.ok ? shaRes.stdout.trim() : null;

  const tagRes = runGit(rootDir, [
    'tag',
    '-a',
    check.plan.nextTag,
    '-m',
    `Release ${check.plan.nextTag}`,
  ]);
  if (!tagRes.ok) {
    throw new Error(`Failed to create annotated tag ${check.plan.nextTag}: ${tagRes.stderr}`);
  }

  return {
    ok: true,
    dryRun: false,
    rootDir,
    version: check.plan.nextVersion,
    tag: check.plan.nextTag,
    commitSha,
    updatedFiles,
    plan: check.plan,
    proof,
    warnings,
    errors: [],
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
  lines.push(`- **Tag:** \`${result.tag}\``);
  if (result.commitSha) {
    lines.push(`- **Commit:** \`${result.commitSha}\``);
  }
  lines.push(`- **Proof Gate:** **${result.proof.status.toUpperCase()}** — ${result.proof.summary}`);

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
    lines.push('> Local release commit and annotated tag created. Remote was not modified; publish manually when ready.');
  }

  return lines.join('\n');
}
