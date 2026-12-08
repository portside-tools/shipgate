import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildChangelogSection,
  extractLatestChangelogVersion,
  inferBumpFromCommits,
  mergeChangelog,
  parseConventionalCommit,
} from '../src/changelog.js';
import { parseCheckArgs, parsePrepareArgs } from '../src/cli.js';
import { checkRelease, formatPrepareMarkdown, prepareRelease } from '../src/release.js';
import {
  bumpSemver,
  compareSemver,
  detectTagScheme,
  formatTag,
  loadShipgateConfig,
  parseSemver,
  parseTag,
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
