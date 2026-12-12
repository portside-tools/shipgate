import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildChangelogSection,
  extractChangelogSection,
  extractLatestChangelogVersion,
  inferBumpFromCommits,
  mergeChangelog,
  normalizeGitHubRepoUrl,
  parseConventionalCommit,
} from '../src/changelog.js';
import { parseCheckArgs, parseNotesArgs, parsePrepareArgs, parseTagArgs } from '../src/cli.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  checkRelease,
  formatPrepareMarkdown,
  getReleaseNotes,
  prepareRelease,
  pruneRelayDoneTasks,
  tagRelease,
} from '../src/release.js';
import { createShipgateServer } from '../src/server.js';
import {
  bumpSemver,
  compareSemver,
  detectTagScheme,
  formatTag,
  loadShipgateConfig,
  parseSemver,
  parseTag,
  writeAppJsonVersion,
  writePackageJsonVersion,
  writePackageLockVersion,
} from '../src/versions.js';

const tempDirs: string[] = [];

function makeTempRepo(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'shipgate-test-'));
  tempDirs.push(dir);
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@shipgate.local'], {
    cwd: dir,
    stdio: 'ignore',
  });
  execFileSync('git', ['config', 'user.name', 'Shipgate Test'], {
    cwd: dir,
    stdio: 'ignore',
  });
  return dir;
}

function commitAll(dir: string, message: string): void {
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', message], { cwd: dir, stdio: 'ignore' });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('versions & tag schemes', () => {
  it('parses, compares, and bumps SemVer cleanly', () => {
    expect(compareSemver('0.4.8', '0.4.7')).toBe(1);
    expect(compareSemver('1.0.0', '1.0.0')).toBe(0);
    expect(compareSemver('0.9.9', '1.0.0')).toBe(-1);

    expect(bumpSemver('0.4.7', 'patch')).toBe('0.4.8');
    expect(bumpSemver('0.4.7', 'minor')).toBe('0.5.0');
    expect(bumpSemver('0.4.7', 'major')).toBe('1.0.0');
  });

  it('auto-detects standard vX.Y.Z and zero-padded NS.XX.YY.ZZ tag schemes', () => {
    const semverScheme = detectTagScheme(['v0.1.0', 'v0.2.3', 'v0.2.1']);
    expect(semverScheme).toMatchObject({
      prefix: 'v',
      padding: 0,
      source: 'git-tags',
      latestTag: 'v0.2.3',
      latestVersion: '0.2.3',
    });
    expect(formatTag('0.2.4', semverScheme)).toBe('v0.2.4');

    const nsTag = parseTag('NS.00.01.00');
    expect(nsTag).toMatchObject({
      prefix: 'NS.',
      padding: 2,
      version: '0.1.0',
    });

    const nsScheme = detectTagScheme(['NS.00.00.05', 'NS.00.01.00']);
    expect(nsScheme).toMatchObject({
      prefix: 'NS.',
      padding: 2,
      source: 'git-tags',
      latestTag: 'NS.00.01.00',
      latestVersion: '0.1.0',
    });
    expect(formatTag('0.1.1', nsScheme)).toBe('NS.00.01.01');
    expect(formatTag('1.2.0', nsScheme)).toBe('NS.01.02.00');
  });

  it('respects .shipgate.json config overrides for tag scheme', () => {
    const scheme = detectTagScheme(['v0.1.0'], {
      tagPrefix: 'REL.',
      versionPadding: 2,
    });
    expect(scheme.source).toBe('config');
    expect(formatTag('0.2.0', scheme)).toBe('REL.00.02.00');
  });
});

describe('changelog smart merge & conventional commits', () => {
  it('infers bump levels from conventional commits', () => {
    const patchCommits = [parseConventionalCommit('abc', 'fix(auth): handle token expiry')];
    expect(inferBumpFromCommits(patchCommits)).toBe('patch');

    const minorCommits = [
      parseConventionalCommit('abc', 'fix: typo'),
      parseConventionalCommit('def', 'feat(ui): add dark mode toggle'),
    ];
    expect(inferBumpFromCommits(minorCommits)).toBe('minor');

    const majorCommits = [
      parseConventionalCommit('abc', 'feat!: drop Node 18 support'),
    ];
    expect(inferBumpFromCommits(majorCommits)).toBe('major');

    const bodyBreaking = [
      parseConventionalCommit('abc', 'refactor: rewrite api', 'BREAKING CHANGE: removed v1'),
    ];
    expect(inferBumpFromCommits(bodyBreaking)).toBe('major');
  });

  it('builds grouped Markdown sections and inserts before the first ## [ entry', () => {
    const commits = [
      parseConventionalCommit('1', 'feat(cli): add dry-run mode'),
      parseConventionalCommit('2', 'fix: handle missing changelog'),
      parseConventionalCommit('3', 'perf(git): batch log parsing'),
    ];
    const section = buildChangelogSection('0.2.0', commits, { date: '2026-12-08' });
    expect(section).toContain('## [0.2.0] - 2026-12-08');
    expect(section).toContain('### Features');
    expect(section).toContain('- **cli:** add dry-run mode');
    expect(section).toContain('### Bug Fixes');
    expect(section).toContain('### Performance Optimizations');

    const existing = `# Changelog\n\nIntro line.\n\n## [0.1.0] - 2026-11-01\n\n- Initial release.\n`;
    const merged = mergeChangelog(existing, '0.2.0', section);
    expect(merged.preserved).toBe(false);
    expect(merged.content.indexOf('## [0.2.0]')).toBeLessThan(
      merged.content.indexOf('## [0.1.0]'),
    );
  });

  it('preserves existing CHANGELOG.md section if target version header already exists', () => {
    const existing = `# Changelog\n\n## [0.4.8] - 2026-12-08\n\n### Features\n\n- Handcrafted release notes.\n\n## [0.4.7] - 2026-11-20\n\n- Previous release.\n`;
    expect(extractLatestChangelogVersion(existing)?.version).toBe('0.4.8');

    const merged = mergeChangelog(existing, '0.4.8', '## [0.4.8] - 2026-12-08\n\n- Auto');
    expect(merged.preserved).toBe(true);
    expect(merged.content).toBe(existing);
  });
});

describe('release check & prepare end-to-end in temp git repos', () => {
  it('proposes changelog-sync when CHANGELOG.md is ahead of package.json and app.json', async () => {
    const dir = makeTempRepo();
    writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'demo-app', version: '0.4.7' }, null, 2) + '\n',
    );
    writeFileSync(
      path.join(dir, 'app.json'),
      JSON.stringify(
        {
          expo: {
            name: 'Demo',
            version: '0.4.7',
            android: { versionCode: 12 },
            ios: { buildNumber: '12' },
          },
        },
        null,
        2,
      ) + '\n',
    );
    writeFileSync(
      path.join(dir, 'CHANGELOG.md'),
      `# Changelog\n\n## [0.4.8] - 2026-12-08\n\n### Features\n\n- Ready to ship.\n\n## [0.4.7] - 2026-11-01\n\n- Old.\n`,
    );
    commitAll(dir, 'chore: initial commit');
    execFileSync('git', ['tag', '-a', 'v0.4.7', '-m', 'v0.4.7'], { cwd: dir });

    const check = await checkRelease({ rootDir: dir });
    expect(check.ok).toBe(true);
    expect(check.drift.some((d) => d.kind === 'changelog-ahead')).toBe(true);
    expect(check.plan.reason).toBe('changelog-sync');
    expect(check.plan.nextVersion).toBe('0.4.8');
    expect(check.plan.nextTag).toBe('v0.4.8');
    expect(check.plan.preserveExistingChangelogSection).toBe(true);

    // Dry-run does not mutate files or create tags
    const dry = await prepareRelease({ rootDir: dir, dryRun: true, skipProof: true });
    expect(dry.ok).toBe(true);
    expect(dry.dryRun).toBe(true);
    expect(dry.commitSha).toBeNull();
    expect(JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')).version).toBe('0.4.7');

    // Real prepare updates package.json + app.json (versionCode & buildNumber), preserves CHANGELOG.md, commits & tags
    const prepared = await prepareRelease({ rootDir: dir, skipProof: true });
    expect(prepared.ok).toBe(true);
    expect(prepared.version).toBe('0.4.8');
    expect(prepared.tag).toBe('v0.4.8');
    expect(prepared.commitSha).toBeTruthy();
    expect(prepared.updatedFiles).toEqual(['package.json', 'app.json']);

    const pkgAfter = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
    expect(pkgAfter.version).toBe('0.4.8');

    const appAfter = JSON.parse(readFileSync(path.join(dir, 'app.json'), 'utf8'));
    expect(appAfter.expo.version).toBe('0.4.8');
    expect(appAfter.expo.android.versionCode).toBe(13);
    expect(appAfter.expo.ios.buildNumber).toBe('13');

    const tags = execFileSync('git', ['tag', '--list'], { cwd: dir, encoding: 'utf8' });
    expect(tags.split(/\r?\n/)).toContain('v0.4.8');

    const lastMsg = execFileSync('git', ['log', '-1', '--pretty=%s'], {
      cwd: dir,
      encoding: 'utf8',
    }).trim();
    expect(lastMsg).toBe('chore(release): v0.4.8');
  });

  it('supports NS.XX.YY.ZZ tags, conventional commit inference, non-default branch warning, and dirty guardrail', async () => {
    const dir = makeTempRepo();
    writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'ns-app', version: '0.1.0' }, null, 2) + '\n',
    );
    commitAll(dir, 'chore: init');
    execFileSync('git', ['tag', '-a', 'NS.00.01.00', '-m', 'NS.00.01.00'], { cwd: dir });

    // Switch to a feature branch (should warn, NOT block)
    execFileSync('git', ['checkout', '-b', 'release/next'], { cwd: dir, stdio: 'ignore' });
    writeFileSync(path.join(dir, 'feature.txt'), 'hello\n');
    commitAll(dir, 'feat(core): add offline sync');

    // Create an uncommitted file to verify dirty guardrail
    writeFileSync(path.join(dir, 'untracked.tmp'), 'dirty\n');
    const blocked = await prepareRelease({ rootDir: dir, skipProof: true });
    expect(blocked.ok).toBe(false);
    expect(blocked.errors.some((e) => e.includes('not clean'))).toBe(true);

    // Clean up dirty file and run prepare
    rmSync(path.join(dir, 'untracked.tmp'));
    const prepared = await prepareRelease({ rootDir: dir, skipProof: true });
    expect(prepared.ok).toBe(true);
    expect(prepared.version).toBe('0.2.0');
    expect(prepared.tag).toBe('NS.00.02.00');
    expect(prepared.warnings.some((w) => w.includes('release/next'))).toBe(true);

    const changelog = readFileSync(path.join(dir, 'CHANGELOG.md'), 'utf8');
    expect(changelog).toContain('## [0.2.0]');
    expect(changelog).toContain('- **core:** add offline sync');

    const tags = execFileSync('git', ['tag', '--list'], { cwd: dir, encoding: 'utf8' });
    expect(tags.split(/\r?\n/)).toContain('NS.00.02.00');
  });
});

describe('CLI flag parsing', () => {
  it('parses check and prepare arguments', () => {
    const check = parseCheckArgs(['--dir', './app', '--with-proof', '--bump', 'minor', '--json']);
    expect(check).toMatchObject({
      rootDir: './app',
      withProof: true,
      bump: 'minor',
      json: true,
    });

    const prep = parsePrepareArgs([
      '--dir',
      './app',
      '--version',
      '1.2.3',
      '--notes',
      '- Custom note',
      '--dry-run',
      '--skip-proof',
      '--allow-dirty',
      '--json',
    ]);
    expect(prep).toMatchObject({
      rootDir: './app',
      version: '1.2.3',
      notes: '- Custom note',
      dryRun: true,
      skipProof: true,
      allowDirty: true,
      json: true,
    });
  });
});

describe('Security & hardening regressions', () => {
  it('inserts new changelog section below ## [Unreleased] and preserves CRLF line endings', () => {
    const existing = [
      '# Changelog',
      '',
      '## [Unreleased]',
      '',
      '- Upcoming item',
      '',
      '## [0.1.0] - 2026-11-01',
      '',
      '- Initial release.',
      '',
    ].join('\r\n');

    const section = '## [0.2.0] - 2026-12-08\n\n### Features\n\n- Added feature.';
    const merged = mergeChangelog(existing, '0.2.0', section);
    expect(merged.preserved).toBe(false);
    expect(merged.content).toContain('\r\n');
    expect(merged.content.replace(/\r\n/g, '')).not.toContain('\n');

    const idxUnreleased = merged.content.indexOf('## [Unreleased]');
    const idxNew = merged.content.indexOf('## [0.2.0]');
    const idxOld = merged.content.indexOf('## [0.1.0]');
    expect(idxUnreleased).toBeLessThan(idxNew);
    expect(idxNew).toBeLessThan(idxOld);
  });

  it('does not commit unrelated pre-staged files when --allow-dirty is enabled', async () => {
    const dir = makeTempRepo();
    writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'dirty-safe', version: '0.1.0' }, null, 2) + '\n',
    );
    commitAll(dir, 'chore: init');
    execFileSync('git', ['tag', '-a', 'v0.1.0', '-m', 'v0.1.0'], { cwd: dir });

    // Stage an unrelated WIP file before running prepareRelease with allowDirty
    writeFileSync(path.join(dir, 'wip.txt'), 'not ready to ship\n');
    execFileSync('git', ['add', 'wip.txt'], { cwd: dir, stdio: 'ignore' });

    const prepared = await prepareRelease({
      rootDir: dir,
      bump: 'patch',
      allowDirty: true,
      skipProof: true,
    });
    expect(prepared.ok).toBe(true);

    const committedFiles = execFileSync(
      'git',
      ['show', '--name-only', '--pretty=format:', 'HEAD'],
      { cwd: dir, encoding: 'utf8' },
    )
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    expect(committedFiles).not.toContain('wip.txt');
    expect(committedFiles).toContain('package.json');
  });

  it('does not crash commit when package.json is already at target version', async () => {
    const dir = makeTempRepo();
    writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'already-at-version', version: '1.0.0' }, null, 2) + '\n',
    );
    writeFileSync(
      path.join(dir, 'CHANGELOG.md'),
      '# Changelog\n\n## [1.0.0] - 2026-12-08\n\n- Already documented.\n',
    );
    commitAll(dir, 'chore: init');

    const prepared = await prepareRelease({
      rootDir: dir,
      version: '1.0.0',
      skipProof: true,
    });
    expect(prepared.ok).toBe(true);
    expect(prepared.updatedFiles).toEqual([]);
    expect(prepared.tag).toBe('v1.0.0');
  });

  it('rejects invalid tagPrefix values that could inject git options', async () => {
    const dir = makeTempRepo();
    writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'bad-prefix', version: '0.1.0' }, null, 2) + '\n',
    );
    writeFileSync(
      path.join(dir, '.shipgate.json'),
      JSON.stringify({ tagPrefix: '--force-' }),
    );
    commitAll(dir, 'chore: init');

    const check = await checkRelease({ rootDir: dir });
    expect(check.ok).toBe(false);
    expect(check.errors.some((e) => e.includes('Invalid git tag name'))).toBe(true);
  });

  it('handles malformed or non-object .shipgate.json safely', () => {
    const dir = makeTempRepo();
    writeFileSync(path.join(dir, '.shipgate.json'), '{not-valid-json');
    expect(loadShipgateConfig(dir)).toEqual({});

    writeFileSync(path.join(dir, '.shipgate.json'), 'null');
    expect(loadShipgateConfig(dir)).toEqual({});

    writeFileSync(path.join(dir, '.shipgate.json'), '["array"]');
    expect(loadShipgateConfig(dir)).toEqual({});
  });
});

describe('v0.3 features: package-lock.json sync, prerelease SemVer, and --notes-file', () => {
  it('syncs package-lock.json root version and packages[""].version when package.json is bumped', async () => {
    const dir = makeTempRepo();
    writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'lock-sync-app', version: '0.4.7' }, null, 2) + '\n',
    );
    writeFileSync(
      path.join(dir, 'package-lock.json'),
      JSON.stringify(
        {
          name: 'lock-sync-app',
          version: '0.4.7',
          lockfileVersion: 3,
          packages: {
            '': {
              name: 'lock-sync-app',
              version: '0.4.7',
            },
            'node_modules/foo': {
              version: '1.0.0',
            },
          },
        },
        null,
        2,
      ) + '\n',
    );
    commitAll(dir, 'chore: init');
    execFileSync('git', ['tag', '-a', 'v0.4.7', '-m', 'v0.4.7'], { cwd: dir });

    const dry = await prepareRelease({
      rootDir: dir,
      bump: 'patch',
      dryRun: true,
      skipProof: true,
    });
    expect(dry.ok).toBe(true);
    expect(dry.updatedFiles).toContain('package.json');
    expect(dry.updatedFiles).toContain('package-lock.json');

    const prepared = await prepareRelease({
      rootDir: dir,
      bump: 'patch',
      skipProof: true,
    });
    expect(prepared.ok).toBe(true);
    expect(prepared.version).toBe('0.4.8');
    expect(prepared.updatedFiles).toContain('package.json');
    expect(prepared.updatedFiles).toContain('package-lock.json');

    const lockAfter = JSON.parse(readFileSync(path.join(dir, 'package-lock.json'), 'utf8'));
    expect(lockAfter.version).toBe('0.4.8');
    expect(lockAfter.packages[''].version).toBe('0.4.8');
    expect(lockAfter.packages['node_modules/foo'].version).toBe('1.0.0');
  });

  it('supports prerelease SemVer parsing, comparison, and --preid rc bumps (0.4.7 -> 0.5.0-rc.0 -> 0.5.0-rc.1)', async () => {
    expect(parseSemver('0.5.0-rc.0')).toEqual({
      major: 0,
      minor: 5,
      patch: 0,
      preid: 'rc',
      preNum: 0,
    });
    expect(compareSemver('0.5.0-rc.1', '0.5.0-rc.0')).toBe(1);
    expect(compareSemver('0.5.0', '0.5.0-rc.1')).toBe(1);
    expect(bumpSemver('0.4.7', 'minor', 'rc')).toBe('0.5.0-rc.0');
    expect(bumpSemver('0.5.0-rc.0', 'minor', 'rc')).toBe('0.5.0-rc.1');
    expect(formatTag('0.5.0-rc.0', { prefix: 'v', padding: 0 })).toBe('v0.5.0-rc.0');

    const dir = makeTempRepo();
    writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'pre-app', version: '0.4.7' }, null, 2) + '\n',
    );
    commitAll(dir, 'chore: init');
    execFileSync('git', ['tag', '-a', 'v0.4.7', '-m', 'v0.4.7'], { cwd: dir });

    const rc0 = await prepareRelease({
      rootDir: dir,
      bump: 'minor',
      preid: 'rc',
      skipProof: true,
    });
    expect(rc0.ok).toBe(true);
    expect(rc0.version).toBe('0.5.0-rc.0');
    expect(rc0.tag).toBe('v0.5.0-rc.0');

    const rc1 = await prepareRelease({
      rootDir: dir,
      bump: 'minor',
      preid: 'rc',
      skipProof: true,
    });
    expect(rc1.ok).toBe(true);
    expect(rc1.version).toBe('0.5.0-rc.1');
    expect(rc1.tag).toBe('v0.5.0-rc.1');
  });

  it('parses --preid and --notes-file CLI flags cleanly', () => {
    const check = parseCheckArgs(['--bump', 'minor', '--preid', 'rc']);
    expect(check).toMatchObject({
      bump: 'minor',
      preid: 'rc',
    });

    const prep = parsePrepareArgs([
      '--bump',
      'minor',
      '--preid',
      'beta',
      '--notes-file',
      'RELEASE_NOTES.md',
      '--dry-run',
    ]);
    expect(prep).toMatchObject({
      bump: 'minor',
      preid: 'beta',
      notesFile: 'RELEASE_NOTES.md',
      dryRun: true,
    });

    expect(() => parseCheckArgs(['--preid', '123bad'])).toThrow(/Invalid prerelease identifier/);
  });

  it('prunes completed tasks in .relay/state.json after prepareRelease while keeping open/in_progress tasks intact', async () => {
    const dir = makeTempRepo();
    writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'relay-cleanup-app', version: '0.1.0' }, null, 2) + '\n',
    );
    mkdirSync(path.join(dir, '.relay'), { recursive: true });
    writeFileSync(
      path.join(dir, '.relay', 'state.json'),
      JSON.stringify(
        {
          version: 1,
          updatedAt: '2026-12-08T00:00:00.000Z',
          current: {
            summary: 'Ready to cut 0.1.1',
            nextSteps: [],
            blockers: [],
            decisions: [],
            savedAt: '2026-12-08T00:00:00.000Z',
          },
          tasks: [
            { id: 't1', title: 'Shipped feature', status: 'done', updatedAt: '2026-12-08T00:00:00.000Z' },
            { id: 't2', title: 'Follow-up work', status: 'open', updatedAt: '2026-12-08T00:00:00.000Z' },
            { id: 't3', title: 'Active investigation', status: 'in_progress', updatedAt: '2026-12-08T00:00:00.000Z' },
            { id: 't4', title: 'Another completed task', status: 'done', updatedAt: '2026-12-08T00:00:00.000Z' },
          ],
          history: [],
        },
        null,
        2,
      ) + '\n',
    );
    commitAll(dir, 'chore: init');
    execFileSync('git', ['tag', '-a', 'v0.1.0', '-m', 'v0.1.0'], { cwd: dir });

    const prepared = await prepareRelease({
      rootDir: dir,
      bump: 'patch',
      skipProof: true,
    });
    expect(prepared.ok).toBe(true);
    expect(prepared.prunedRelayTasks).toBe(2);

    const stateAfter = JSON.parse(
      readFileSync(path.join(dir, '.relay', 'state.json'), 'utf8'),
    ) as { tasks: Array<{ id: string; status: string }> };
    expect(stateAfter.tasks.map((t) => t.id)).toEqual(['t2', 't3']);
    expect(stateAfter.tasks.map((t) => t.status)).toEqual(['open', 'in_progress']);

    const md = formatPrepareMarkdown(prepared);
    expect(md).toContain('Pruned 2 completed task(s)');
  });
});

describe('v0.4.x fixes, changelog extractor, and notes command', () => {
  it('extractChangelogSection extracts body up to next ## [ or footer reference links', () => {
    const md = [
      '# Changelog',
      '',
      '## [Unreleased]',
      '',
      '- WIP item',
      '',
      '## [0.4.0] - 2026-12-08',
      '',
      '### Features',
      '',
      '- prune completed .relay tasks',
      '',
      '## [0.3.0] - 2026-12-01',
      '',
      '- older release',
      '',
      '[0.4.0]: https://example.com/compare/v0.3.0...v0.4.0',
      '[0.3.0]: https://example.com/releases/v0.3.0',
      '',
    ].join('\r\n');

    expect(extractChangelogSection(md, '0.4.0')).toBe(
      '### Features\n\n- prune completed .relay tasks',
    );
    expect(extractChangelogSection(md, '', 'v0.4.0')).toBe(
      '### Features\n\n- prune completed .relay tasks',
    );
    expect(extractChangelogSection(md, '0.3.0')).toBe('- older release');
    expect(extractChangelogSection(md, '9.9.9')).toBeNull();
  });

  it('getReleaseNotes defaults to package.json version when version and tag are omitted', () => {
    const dir = makeTempRepo();
    writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'notes-app', version: '0.4.0' }, null, 2) + '\n',
    );
    writeFileSync(
      path.join(dir, 'CHANGELOG.md'),
      '# Changelog\n\n## [0.4.0] - 2026-12-08\n\n- Default version notes.\n',
    );

    const res = getReleaseNotes({ rootDir: dir });
    expect(res.found).toBe(true);
    expect(res.version).toBe('0.4.0');
    expect(res.notes).toBe('- Default version notes.');
  });

  it('parses notes CLI args and --prune-relay / --no-prune-relay flags', () => {
    const notesArgs = parseNotesArgs([
      '--dir',
      './repo',
      '--tag',
      'v0.4.0',
      '--out',
      '.release-notes.md',
      '--json',
    ]);
    expect(notesArgs).toEqual({
      rootDir: './repo',
      tag: 'v0.4.0',
      out: '.release-notes.md',
      json: true,
    });

    expect(parsePrepareArgs(['--prune-relay']).pruneRelay).toBe(true);
    expect(parsePrepareArgs(['--no-prune-relay']).pruneRelay).toBe(false);
  });

  it('warns in checkRelease when release.yml uses --generate-notes without --notes-file', async () => {
    const dir = makeTempRepo();
    writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'wf-app', version: '0.1.0' }, null, 2) + '\n',
    );
    mkdirSync(path.join(dir, '.github', 'workflows'), { recursive: true });
    writeFileSync(
      path.join(dir, '.github', 'workflows', 'release.yml'),
      'name: Release\njobs:\n  pub:\n    steps:\n      - run: gh release create "${GITHUB_REF_NAME}" --generate-notes\n',
    );
    commitAll(dir, 'chore: init');

    const warned = await checkRelease({ rootDir: dir });
    expect(warned.ok).toBe(true);
    expect(warned.warnings.some((w) => w.includes('--notes-file'))).toBe(true);

    writeFileSync(
      path.join(dir, '.github', 'workflows', 'release.yml'),
      'name: Release\njobs:\n  pub:\n    steps:\n      - run: gh release create "${GITHUB_REF_NAME}" --notes-file .release-notes.md\n',
    );
    const clean = await checkRelease({ rootDir: dir });
    expect(clean.warnings.some((w) => w.includes('--notes-file'))).toBe(false);
  });

  it('does not infer zero-padding when all SemVer segments are >= 10', () => {
    expect(parseTag('v10.12.14')).toMatchObject({
      prefix: 'v',
      padding: 0,
      version: '10.12.14',
    });
    expect(parseTag('NS.00.12.14')).toMatchObject({
      prefix: 'NS.',
      padding: 2,
      version: '0.12.14',
    });
  });

  it('preserves CRLF line endings in package.json, package-lock.json, and app.json', () => {
    const dir = makeTempRepo();
    writeFileSync(
      path.join(dir, 'package.json'),
      '{\r\n  "name": "crlf-app",\r\n  "version": "0.1.0"\r\n}\r\n',
    );
    writeFileSync(
      path.join(dir, 'package-lock.json'),
      '{\r\n  "name": "crlf-app",\r\n  "version": "0.1.0",\r\n  "packages": {\r\n    "": {\r\n      "version": "0.1.0"\r\n    }\r\n  }\r\n}\r\n',
    );
    writeFileSync(
      path.join(dir, 'app.json'),
      '{\r\n  "expo": {\r\n    "name": "CRLF",\r\n    "version": "0.1.0"\r\n  }\r\n}\r\n',
    );

    expect(writePackageJsonVersion(dir, '0.2.0')).toBe(true);
    expect(writePackageLockVersion(dir, '0.2.0')).toBe(true);
    expect(writeAppJsonVersion(dir, '0.2.0').updated).toBe(true);

    for (const file of ['package.json', 'package-lock.json', 'app.json']) {
      const content = readFileSync(path.join(dir, file), 'utf8');
      expect(content).toContain('\r\n');
      expect(content.replace(/\r\n/g, '')).not.toContain('\n');
    }
  });

  it('updates package-lock.json even when package.json is already at target version, and leaves git clean after relay pruning', async () => {
    const dir = makeTempRepo();
    writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'lock-only', version: '0.2.0' }, null, 2) + '\n',
    );
    writeFileSync(
      path.join(dir, 'package-lock.json'),
      JSON.stringify(
        {
          name: 'lock-only',
          version: '0.1.0',
          packages: { '': { version: '0.1.0' } },
        },
        null,
        2,
      ) + '\n',
    );
    mkdirSync(path.join(dir, '.relay'), { recursive: true });
    writeFileSync(
      path.join(dir, '.relay', 'state.json'),
      JSON.stringify(
        {
          version: 1,
          tasks: [{ id: 'done-1', title: 'Done', status: 'done' }],
        },
        null,
        2,
      ) + '\n',
    );
    commitAll(dir, 'chore: init');

    const dry = await prepareRelease({
      rootDir: dir,
      version: '0.2.0',
      dryRun: true,
      skipProof: true,
    });
    expect(dry.updatedFiles).toContain('package-lock.json');

    const prepared = await prepareRelease({
      rootDir: dir,
      version: '0.2.0',
      skipProof: true,
    });
    expect(prepared.ok).toBe(true);
    expect(prepared.updatedFiles).toContain('package-lock.json');
    expect(prepared.updatedFiles).toContain('.relay/state.json');

    const status = execFileSync('git', ['status', '--porcelain'], {
      cwd: dir,
      encoding: 'utf8',
    }).trim();
    expect(status).toBe('');
  });

  it('parses --branch, --no-tag, and shipgate tag CLI args', () => {
    expect(parsePrepareArgs(['--branch']).branch).toBe(true);
    expect(parsePrepareArgs(['--branch', '--json'])).toMatchObject({
      branch: true,
      json: true,
    });
    expect(parsePrepareArgs(['--branch', 'release/custom', '--no-tag'])).toMatchObject({
      branch: 'release/custom',
      noTag: true,
    });
    expect(parseTagArgs(['--dir', './app', '--dry-run', '--json'])).toEqual({
      rootDir: './app',
      dryRun: true,
      allowNonDefaultBranch: false,
      json: true,
    });
  });

  it('supports prepareRelease with --no-tag and --branch + tagRelease workflow', async () => {
    const dir = makeTempRepo();
    writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'pr-workflow-app', version: '0.1.0' }, null, 2) + '\n',
    );
    commitAll(dir, 'chore: init');
    execFileSync('git', ['tag', '-a', 'v0.1.0', '-m', 'Release v0.1.0'], { cwd: dir });

    // 1. --no-tag commits on current branch without creating a tag
    const noTagRes = await prepareRelease({
      rootDir: dir,
      bump: 'patch',
      noTag: true,
      skipProof: true,
    });
    expect(noTagRes.ok).toBe(true);
    expect(noTagRes.version).toBe('0.1.1');
    expect(noTagRes.tagCreated).toBe(false);
    expect(noTagRes.commitSha).toBeTruthy();

    const tagsAfterNoTag = execFileSync('git', ['tag', '--list'], {
      cwd: dir,
      encoding: 'utf8',
    }).split(/\r?\n/);
    expect(tagsAfterNoTag).not.toContain('v0.1.1');

    // Tag it via tagRelease
    const taggedFirst = await tagRelease({ rootDir: dir });
    expect(taggedFirst.ok).toBe(true);
    expect(taggedFirst.tag).toBe('v0.1.1');
    expect(taggedFirst.tagCreated).toBe(true);

    // 2. --branch creates release/v0.2.0, implies noTag, and leaves main untouched
    const mainShaBefore = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: dir,
      encoding: 'utf8',
    }).trim();

    const branchRes = await prepareRelease({
      rootDir: dir,
      bump: 'minor',
      branch: true,
      skipProof: true,
    });
    expect(branchRes.ok).toBe(true);
    expect(branchRes.version).toBe('0.2.0');
    expect(branchRes.branch).toBe('release/v0.2.0');
    expect(branchRes.tagCreated).toBe(false);
    expect(formatPrepareMarkdown(branchRes)).toContain('shipgate tag');

    const currentBranch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: dir,
      encoding: 'utf8',
    }).trim();
    expect(currentBranch).toBe('release/v0.2.0');

    const mainShaAfter = execFileSync('git', ['rev-parse', 'main'], {
      cwd: dir,
      encoding: 'utf8',
    }).trim();
    expect(mainShaAfter).toBe(mainShaBefore);

    // tagRelease blocks on non-default branch
    const blockedOnBranch = await tagRelease({ rootDir: dir });
    expect(blockedOnBranch.ok).toBe(false);
    expect(blockedOnBranch.errors.some((e) => e.includes('not main or master'))).toBe(true);

    // Simulate PR merge into main
    execFileSync('git', ['checkout', 'main'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['merge', '--no-ff', 'release/v0.2.0', '-m', 'Merge release PR'], {
      cwd: dir,
      stdio: 'ignore',
    });

    // Dry-run tagRelease
    const dryTag = await tagRelease({ rootDir: dir, dryRun: true });
    expect(dryTag.ok).toBe(true);
    expect(dryTag.dryRun).toBe(true);
    expect(dryTag.tagCreated).toBe(false);

    // Real tagRelease
    const taggedSecond = await tagRelease({ rootDir: dir });
    expect(taggedSecond.ok).toBe(true);
    expect(taggedSecond.tag).toBe('v0.2.0');
    expect(taggedSecond.tagCreated).toBe(true);

    // Duplicate tag is blocked
    const dupTag = await tagRelease({ rootDir: dir });
    expect(dupTag.ok).toBe(false);
    expect(dupTag.errors.some((e) => e.includes('already exists'))).toBe(true);
  });

  it('normalizes GitHub URLs and generates Keep a Changelog comparison footer links', async () => {
    expect(normalizeGitHubRepoUrl('git@github.com:portside-tools/shipgate.git')).toBe(
      'https://github.com/portside-tools/shipgate',
    );
    expect(normalizeGitHubRepoUrl('https://github.com/portside-tools/shipgate.git')).toBe(
      'https://github.com/portside-tools/shipgate',
    );
    expect(normalizeGitHubRepoUrl('git+https://github.com/portside-tools/shipgate.git')).toBe(
      'https://github.com/portside-tools/shipgate',
    );
    expect(normalizeGitHubRepoUrl('https://gitlab.com/org/repo.git')).toBeNull();

    const existing = [
      '# Changelog',
      '',
      '## [Unreleased]',
      '',
      '## [0.1.0] - 2026-11-01',
      '',
      '- Initial release.',
      '',
      '[Unreleased]: https://github.com/org/repo/compare/v0.1.0...HEAD',
      '[0.1.0]: https://github.com/org/repo/releases/tag/v0.1.0',
      '',
    ].join('\n');

    const section = buildChangelogSection('0.2.0', [parseConventionalCommit('1', 'feat: add tags')], {
      date: '2026-12-12',
    });
    const merged = mergeChangelog(existing, '0.2.0', section, 'v0.2.0', {
      repoUrl: 'git@github.com:org/repo.git',
      prevTag: 'v0.1.0',
      newTag: 'v0.2.0',
    });
    expect(merged.content).toContain('[Unreleased]: https://github.com/org/repo/compare/v0.2.0...HEAD');
    expect(merged.content).toContain('[0.2.0]: https://github.com/org/repo/compare/v0.1.0...v0.2.0');
    expect(merged.content).toContain('[0.1.0]: https://github.com/org/repo/releases/tag/v0.1.0');

    // End-to-end prepareRelease infers GitHub remote URL
    const dir = makeTempRepo();
    writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'compare-app', version: '0.1.0' }, null, 2) + '\n',
    );
    execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:acme/compare-app.git'], {
      cwd: dir,
      stdio: 'ignore',
    });
    commitAll(dir, 'chore: init');
    execFileSync('git', ['tag', '-a', 'v0.1.0', '-m', 'v0.1.0'], { cwd: dir });

    const prepared = await prepareRelease({
      rootDir: dir,
      bump: 'patch',
      skipProof: true,
    });
    expect(prepared.ok).toBe(true);
    const changelog = readFileSync(path.join(dir, 'CHANGELOG.md'), 'utf8');
    expect(changelog).toContain('[0.1.1]: https://github.com/acme/compare-app/compare/v0.1.0...v0.1.1');
  });

  it('re-renders .relay/HANDOFF.md when pruneRelayDoneTasks prunes done tasks', async () => {
    const dir = makeTempRepo();
    writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'relay-sync-app', version: '0.1.0' }, null, 2) + '\n',
    );
    mkdirSync(path.join(dir, '.relay'), { recursive: true });
    writeFileSync(
      path.join(dir, '.relay', 'state.json'),
      JSON.stringify(
        {
          version: 1,
          updatedAt: '2026-12-01T00:00:00.000Z',
          current: {
            branch: 'main',
            headCommit: 'abcdef1234567',
            summary: 'Ready for release',
            nextSteps: ['Cut v0.1.1'],
            blockers: [],
            decisions: [],
          },
          tasks: [
            { id: 'R-01', status: 'done', title: 'Finished task' },
            { id: 'R-02', status: 'todo', title: 'Remaining task' },
          ],
          history: [],
        },
        null,
        2,
      ) + '\n',
    );
    writeFileSync(
      path.join(dir, '.relay', 'HANDOFF.md'),
      '# Relay Handoff\n\n| R-01 | `done` | Finished task | | |\n| R-02 | `todo` | Remaining task | | |\n',
    );
    commitAll(dir, 'chore: init');

    const pruned = pruneRelayDoneTasks(dir);
    expect(pruned).toBe(1);

    const handoff = readFileSync(path.join(dir, '.relay', 'HANDOFF.md'), 'utf8');
    expect(handoff).not.toContain('Finished task');
    expect(handoff).toContain('Remaining task');
    expect(handoff).toContain('Ready for release');

    // Reset and verify prepareRelease stages/commits both .relay/state.json and .relay/HANDOFF.md
    writeFileSync(
      path.join(dir, '.relay', 'state.json'),
      JSON.stringify(
        {
          version: 1,
          updatedAt: '2026-12-01T00:00:00.000Z',
          current: { branch: 'main', summary: 'Release prep', nextSteps: [], blockers: [], decisions: [] },
          tasks: [{ id: 'R-03', status: 'done', title: 'Stale done task' }],
          history: [],
        },
        null,
        2,
      ) + '\n',
    );
    writeFileSync(
      path.join(dir, '.relay', 'HANDOFF.md'),
      '# Relay Handoff\n\n| R-03 | `done` | Stale done task | | |\n',
    );
    commitAll(dir, 'chore: add done task');

    const prepared = await prepareRelease({ rootDir: dir, bump: 'patch', skipProof: true });
    expect(prepared.ok).toBe(true);
    expect(prepared.updatedFiles).toContain('.relay/state.json');
    expect(prepared.updatedFiles).toContain('.relay/HANDOFF.md');
    expect(readFileSync(path.join(dir, '.relay', 'HANDOFF.md'), 'utf8')).not.toContain('Stale done task');
    const status = execFileSync('git', ['status', '--porcelain'], { cwd: dir, encoding: 'utf8' }).trim();
    expect(status).toBe('');
  });

  it('returns compact JSON without markdown for MCP tools and plain Markdown for get_release_notes', async () => {
    const dir = makeTempRepo();
    writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'mcp-compact', version: '0.1.0' }, null, 2) + '\n',
    );
    writeFileSync(
      path.join(dir, 'CHANGELOG.md'),
      '# Changelog\n\n## [0.1.0] - 2026-12-01\n\n- Initial release.\n',
    );
    commitAll(dir, 'chore: init');

    const server = createShipgateServer(dir);
    const client = new Client({ name: 'test-client', version: '0.1.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const checkRes = await client.callTool({ name: 'check_release', arguments: { rootDir: dir } });
      const checkText = (checkRes.content as Array<{ type: string; text: string }>)[0]!.text;
      expect(checkText).not.toContain('\n');
      const checkJson = JSON.parse(checkText) as Record<string, unknown>;
      expect(checkJson.markdown).toBeUndefined();

      const notesRes = await client.callTool({
        name: 'get_release_notes',
        arguments: { rootDir: dir, version: '0.1.0' },
      });
      const notesText = (notesRes.content as Array<{ type: string; text: string }>)[0]!.text;
      expect(notesText).toBe('- Initial release.');

      const missingNotesRes = await client.callTool({
        name: 'get_release_notes',
        arguments: { rootDir: dir, version: '9.9.9' },
      });
      const missingText = (missingNotesRes.content as Array<{ type: string; text: string }>)[0]!.text;
      expect(missingText).not.toContain('\n');
      expect((JSON.parse(missingText) as { found: boolean }).found).toBe(false);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  it('makes prepareRelease with branch idempotent when already on a matching release/v* branch', async () => {
    const dir = makeTempRepo();
    writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'idempotent-branch', version: '0.4.0' }, null, 2) + '\n',
    );
    writeFileSync(
      path.join(dir, 'CHANGELOG.md'),
      '# Changelog\n\n## [0.4.0] - 2026-12-01\n\n- Initial release.\n',
    );
    commitAll(dir, 'chore: init');
    execFileSync('git', ['tag', '-a', 'v0.4.0', '-m', 'v0.4.0'], { cwd: dir });

    writeFileSync(path.join(dir, 'index.js'), 'export const x = 1;\n');
    commitAll(dir, 'fix: handle edge case');

    const first = await prepareRelease({
      rootDir: dir,
      branch: true,
      skipProof: true,
    });
    expect(first.ok).toBe(true);
    expect(first.version).toBe('0.4.1');
    expect(first.branch).toBe('release/v0.4.1');
    expect(first.updatedFiles).toContain('package.json');

    const second = await prepareRelease({
      rootDir: dir,
      branch: true,
      skipProof: true,
    });
    expect(second.ok).toBe(true);
    expect(second.version).toBe('0.4.1');
    expect(second.branch).toBe('release/v0.4.1');
    expect(second.updatedFiles).toEqual([]);
    expect(second.warnings.some((w) => w.includes('skipping duplicate bump'))).toBe(true);

    const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')) as { version: string };
    expect(pkg.version).toBe('0.4.1');
    const currentBranch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: dir,
      encoding: 'utf8',
    }).trim();
    expect(currentBranch).toBe('release/v0.4.1');
  });

  it('warns in checkRelease when package-lock.json is out of sync with package.json', async () => {
    const dir = makeTempRepo();
    writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify(
        {
          name: 'lock-sync-app',
          version: '0.1.0',
          dependencies: { zod: '^4.0.0' },
        },
        null,
        2,
      ) + '\n',
    );
    writeFileSync(
      path.join(dir, 'package-lock.json'),
      JSON.stringify(
        {
          name: 'lock-sync-app',
          version: '0.1.0',
          lockfileVersion: 3,
          requires: true,
          packages: {
            '': {
              name: 'lock-sync-app',
              version: '0.1.0',
            },
          },
        },
        null,
        2,
      ) + '\n',
    );
    commitAll(dir, 'chore: init');

    const res = await checkRelease({ rootDir: dir });
    expect(res.ok).toBe(true);
    expect(res.warnings.some((w) => w.includes('package-lock.json is out of sync'))).toBe(true);
  });
});
