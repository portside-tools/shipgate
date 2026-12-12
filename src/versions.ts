import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { extractLatestChangelogVersion } from './changelog.js';
import type {
  BumpKind,
  DetectedTargets,
  DriftIssue,
  ExpoTarget,
  PackageTarget,
  SemverParts,
  ShipgateConfig,
  TagScheme,
} from './types.js';

const PREID_RE = /^[A-Za-z][A-Za-z0-9-]*$/;

export function parseSemver(raw: string): SemverParts | null {
  const trimmed = raw.trim().replace(/^v/i, '');
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([A-Za-z][A-Za-z0-9-]*)\.(\d+))?$/.exec(trimmed);
  if (!match) return null;
  const parts: SemverParts = {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
  if (match[4] !== undefined && match[5] !== undefined) {
    parts.preid = match[4];
    parts.preNum = Number(match[5]);
  }
  return parts;
}

export function normalizeVersion(raw: string): string | null {
  const parsed = parseSemver(raw);
  if (!parsed) return null;
  const base = `${parsed.major}.${parsed.minor}.${parsed.patch}`;
  return parsed.preid !== undefined && parsed.preNum !== undefined
    ? `${base}-${parsed.preid}.${parsed.preNum}`
    : base;
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    return a.localeCompare(b);
  }
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;

  const aPre = pa.preid !== undefined;
  const bPre = pb.preid !== undefined;
  if (!aPre && !bPre) return 0;
  if (!aPre && bPre) return 1;
  if (aPre && !bPre) return -1;

  if (pa.preid !== pb.preid) {
    return (pa.preid ?? '').localeCompare(pb.preid ?? '');
  }
  const aNum = pa.preNum ?? 0;
  const bNum = pb.preNum ?? 0;
  if (aNum !== bNum) return aNum > bNum ? 1 : -1;
  return 0;
}

export function bumpSemver(version: string, bump: BumpKind, preid?: string): string {
  const parsed = parseSemver(version);
  if (!parsed) {
    throw new Error(`Invalid semantic version: "${version}"`);
  }
  if (preid !== undefined) {
    if (!PREID_RE.test(preid)) {
      throw new Error(`Invalid prerelease identifier: "${preid}"`);
    }
    if (parsed.preid !== undefined) {
      const nextNum = parsed.preid === preid ? (parsed.preNum ?? 0) + 1 : 0;
      return `${parsed.major}.${parsed.minor}.${parsed.patch}-${preid}.${nextNum}`;
    }
    const base =
      bump === 'major'
        ? `${parsed.major + 1}.0.0`
        : bump === 'minor'
          ? `${parsed.major}.${parsed.minor + 1}.0`
          : `${parsed.major}.${parsed.minor}.${parsed.patch + 1}`;
    return `${base}-${preid}.0`;
  }
  if (bump === 'major') {
    return `${parsed.major + 1}.0.0`;
  }
  if (bump === 'minor') {
    return `${parsed.major}.${parsed.minor + 1}.0`;
  }
  return `${parsed.major}.${parsed.minor}.${parsed.patch + 1}`;
}

export interface ParsedTag {
  tag: string;
  prefix: string;
  padding: number;
  version: string;
}

export function parseTag(tag: string): ParsedTag | null {
  const trimmed = tag.trim();
  const match = /^([^\d]*)(\d+)\.(\d+)\.(\d+)(?:-([A-Za-z][A-Za-z0-9-]*)\.(\d+))?$/.exec(trimmed);
  if (!match) return null;

  const [, prefix, sMaj, sMin, sPat, preid, preNum] = match;
  const segments = [sMaj, sMin, sPat];
  const zeroPadded = segments.find((seg) => seg.length > 1 && seg.startsWith('0'));
  const padding = zeroPadded ? zeroPadded.length : 0;

  const baseVersion = `${Number(sMaj)}.${Number(sMin)}.${Number(sPat)}`;
  return {
    tag: trimmed,
    prefix,
    padding,
    version: preid !== undefined && preNum !== undefined ? `${baseVersion}-${preid}.${Number(preNum)}` : baseVersion,
  };
}

export function formatTag(
  version: string,
  scheme: Pick<TagScheme, 'prefix' | 'padding'>,
): string {
  const parsed = parseSemver(version);
  if (!parsed) {
    throw new Error(`Invalid semantic version for tag formatting: "${version}"`);
  }
  const pad = (n: number): string =>
    scheme.padding > 0 ? String(n).padStart(scheme.padding, '0') : String(n);
  const base = `${scheme.prefix}${pad(parsed.major)}.${pad(parsed.minor)}.${pad(parsed.patch)}`;
  return parsed.preid !== undefined && parsed.preNum !== undefined
    ? `${base}-${parsed.preid}.${parsed.preNum}`
    : base;
}

export function loadShipgateConfig(rootDir: string): ShipgateConfig {
  const configPath = path.join(rootDir, '.shipgate.json');
  if (!existsSync(configPath)) return {};

  let parsed: unknown;
  try {
    const raw = readFileSync(configPath, 'utf8');
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {};
  }

  const data = parsed as Record<string, unknown>;
  const config: ShipgateConfig = {};

  if (typeof data.tagPrefix === 'string') {
    config.tagPrefix = data.tagPrefix;
  }
  if (typeof data.versionPadding === 'number' && Number.isInteger(data.versionPadding) && data.versionPadding >= 0) {
    config.versionPadding = data.versionPadding;
  }
  if (typeof data.skipProof === 'boolean') {
    config.skipProof = data.skipProof;
  }

  return config;
}

export function detectTagScheme(tags: string[], config: ShipgateConfig = {}): TagScheme {
  const parsedTags = tags
    .map((t) => parseTag(t))
    .filter((t): t is ParsedTag => t !== null);

  const sortByVersionDesc = (list: ParsedTag[]): ParsedTag[] =>
    [...list].sort((a, b) => compareSemver(b.version, a.version));

  const hasConfigOverride =
    config.tagPrefix !== undefined || config.versionPadding !== undefined;

  if (hasConfigOverride) {
    const matching =
      config.tagPrefix !== undefined
        ? sortByVersionDesc(parsedTags.filter((t) => t.prefix === config.tagPrefix))
        : sortByVersionDesc(parsedTags);
    const latest = matching[0] ?? sortByVersionDesc(parsedTags)[0] ?? null;
    return {
      prefix: config.tagPrefix ?? latest?.prefix ?? 'v',
      padding: config.versionPadding ?? latest?.padding ?? 0,
      source: 'config',
      latestTag: latest?.tag ?? null,
      latestVersion: latest?.version ?? null,
    };
  }

  const sorted = sortByVersionDesc(parsedTags);
  const latest = sorted[0] ?? null;

  if (latest) {
    return {
      prefix: latest.prefix,
      padding: latest.padding,
      source: 'git-tags',
      latestTag: latest.tag,
      latestVersion: latest.version,
    };
  }

  return {
    prefix: 'v',
    padding: 0,
    source: 'default',
    latestTag: null,
    latestVersion: null,
  };
}

function readJsonObject(filePath: string): Record<string, unknown> | null {
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function detectTargets(rootDir: string): DetectedTargets {
  let packageJson: PackageTarget | null = null;
  const pkgPath = path.join(rootDir, 'package.json');
  const pkgData = readJsonObject(pkgPath);
  if (pkgData && typeof pkgData.version === 'string' && pkgData.version.trim()) {
    packageJson = {
      path: 'package.json',
      version: pkgData.version.trim(),
    };
  }

  let appJson: ExpoTarget | null = null;
  const appPath = path.join(rootDir, 'app.json');
  const appData = readJsonObject(appPath);
  if (appData && appData.expo && typeof appData.expo === 'object') {
    const expo = appData.expo as Record<string, unknown>;
    if (typeof expo.version === 'string' && expo.version.trim()) {
      const android =
        expo.android && typeof expo.android === 'object'
          ? (expo.android as Record<string, unknown>)
          : undefined;
      const ios =
        expo.ios && typeof expo.ios === 'object'
          ? (expo.ios as Record<string, unknown>)
          : undefined;

      appJson = {
        path: 'app.json',
        version: expo.version.trim(),
        androidVersionCode:
          typeof android?.versionCode === 'number' && Number.isInteger(android.versionCode)
            ? android.versionCode
            : undefined,
        iosBuildNumber:
          typeof ios?.buildNumber === 'string' ? ios.buildNumber : undefined,
      };
    }
  }

  const changelogPath = path.join(rootDir, 'CHANGELOG.md');
  const changelogExists = existsSync(changelogPath);
  let latestVersion: string | null = null;
  let rawHeader: string | null = null;
  if (changelogExists) {
    const extracted = extractLatestChangelogVersion(readFileSync(changelogPath, 'utf8'));
    if (extracted) {
      latestVersion = extracted.version;
      rawHeader = extracted.rawHeader;
    }
  }

  return {
    packageJson,
    appJson,
    changelog: {
      path: 'CHANGELOG.md',
      exists: changelogExists,
      latestVersion,
      rawHeader,
    },
  };
}

export function getCanonicalTargetVersion(
  targets: DetectedTargets,
  tagScheme: TagScheme,
): string {
  const pkgVer = targets.packageJson ? normalizeVersion(targets.packageJson.version) : null;
  const appVer = targets.appJson ? normalizeVersion(targets.appJson.version) : null;
  if (pkgVer && appVer) {
    return compareSemver(pkgVer, appVer) >= 0 ? pkgVer : appVer;
  }
  return pkgVer ?? appVer ?? tagScheme.latestVersion ?? '0.0.0';
}

export function detectVersionDrift(
  targets: DetectedTargets,
  tagScheme: TagScheme,
): DriftIssue[] {
  const issues: DriftIssue[] = [];
  const pkgVer = targets.packageJson ? normalizeVersion(targets.packageJson.version) : null;
  const appVer = targets.appJson ? normalizeVersion(targets.appJson.version) : null;

  if (pkgVer && appVer && compareSemver(pkgVer, appVer) !== 0) {
    issues.push({
      kind: 'target-mismatch',
      message: `package.json (${pkgVer}) does not match app.json expo.version (${appVer}).`,
    });
  }

  const targetVer =
    pkgVer && appVer
      ? compareSemver(pkgVer, appVer) >= 0
        ? pkgVer
        : appVer
      : (pkgVer ?? appVer);
  if (targetVer && targets.changelog.latestVersion) {
    const cmp = compareSemver(targets.changelog.latestVersion, targetVer);
    if (cmp > 0) {
      issues.push({
        kind: 'changelog-ahead',
        message: `CHANGELOG.md (${targets.changelog.latestVersion}) is ahead of version target (${targetVer}).`,
      });
    } else if (cmp < 0) {
      issues.push({
        kind: 'changelog-behind',
        message: `CHANGELOG.md (${targets.changelog.latestVersion}) is behind version target (${targetVer}).`,
      });
    }
  }

  if (targetVer && tagScheme.latestVersion) {
    const cmp = compareSemver(tagScheme.latestVersion, targetVer);
    if (cmp > 0) {
      issues.push({
        kind: 'tag-ahead',
        message: `Latest git tag ${tagScheme.latestTag} (${tagScheme.latestVersion}) is ahead of version target (${targetVer}).`,
      });
    } else if (cmp < 0) {
      issues.push({
        kind: 'tag-behind',
        message: `Latest git tag ${tagScheme.latestTag} (${tagScheme.latestVersion}) is behind version target (${targetVer}).`,
      });
    }
  }

  return issues;
}

function detectIndent(raw: string): string {
  const match = /\n([ \t]+)"/.exec(raw);
  return match ? match[1] : '  ';
}

function formatJsonWithOriginalEol(data: unknown, raw: string): string {
  const indent = detectIndent(raw);
  const useCrlf = raw.includes('\r\n');
  const serialized = `${JSON.stringify(data, null, indent)}\n`;
  return useCrlf ? serialized.replace(/\n/g, '\r\n') : serialized;
}

export function packageLockNeedsUpdate(
  rootDir: string,
  nextVersion: string,
): { needed: boolean; currentVersion: string | null } {
  const lockPath = path.join(rootDir, 'package-lock.json');
  const data = readJsonObject(lockPath);
  if (!data) {
    return { needed: false, currentVersion: null };
  }

  let currentVersion: string | null =
    typeof data.version === 'string' && data.version.trim() ? data.version.trim() : null;
  let needed = typeof data.version === 'string' && data.version !== nextVersion;

  if (data.packages && typeof data.packages === 'object' && !Array.isArray(data.packages)) {
    const rootEntry = (data.packages as Record<string, unknown>)[''];
    if (rootEntry && typeof rootEntry === 'object' && !Array.isArray(rootEntry)) {
      const rootPkg = rootEntry as Record<string, unknown>;
      if (typeof rootPkg.version === 'string') {
        if (!currentVersion && rootPkg.version.trim()) {
          currentVersion = rootPkg.version.trim();
        }
        if (rootPkg.version !== nextVersion) {
          needed = true;
        }
      }
    }
  }

  return { needed, currentVersion };
}

export function writePackageJsonVersion(rootDir: string, nextVersion: string): boolean {
  const pkgPath = path.join(rootDir, 'package.json');
  if (!existsSync(pkgPath)) return false;

  const raw = readFileSync(pkgPath, 'utf8');
  const data = JSON.parse(raw) as Record<string, unknown>;
  if (typeof data.version !== 'string' || data.version === nextVersion) return false;

  data.version = nextVersion;
  writeFileSync(pkgPath, formatJsonWithOriginalEol(data, raw), 'utf8');
  return true;
}

export function writePackageLockVersion(rootDir: string, nextVersion: string): boolean {
  const lockPath = path.join(rootDir, 'package-lock.json');
  if (!existsSync(lockPath)) return false;

  const raw = readFileSync(lockPath, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;

  const data = parsed as Record<string, unknown>;
  let changed = false;

  if (typeof data.version === 'string' && data.version !== nextVersion) {
    data.version = nextVersion;
    changed = true;
  }

  if (data.packages && typeof data.packages === 'object' && !Array.isArray(data.packages)) {
    const packages = data.packages as Record<string, unknown>;
    const rootEntry = packages[''];
    if (rootEntry && typeof rootEntry === 'object' && !Array.isArray(rootEntry)) {
      const rootPkg = rootEntry as Record<string, unknown>;
      if (typeof rootPkg.version === 'string' && rootPkg.version !== nextVersion) {
        rootPkg.version = nextVersion;
        changed = true;
      }
    }
  }

  if (!changed) return false;
  writeFileSync(lockPath, formatJsonWithOriginalEol(data, raw), 'utf8');
  return true;
}

export interface ExpoBumpOutcome {
  updated: boolean;
  androidVersionCode?: number;
  iosBuildNumber?: string;
}

export function writeAppJsonVersion(rootDir: string, nextVersion: string): ExpoBumpOutcome {
  const appPath = path.join(rootDir, 'app.json');
  if (!existsSync(appPath)) return { updated: false };

  const raw = readFileSync(appPath, 'utf8');
  const data = JSON.parse(raw) as Record<string, unknown>;
  if (!data.expo || typeof data.expo !== 'object') return { updated: false };

  const expo = data.expo as Record<string, unknown>;
  if (typeof expo.version !== 'string') return { updated: false };

  expo.version = nextVersion;

  let androidVersionCode: number | undefined;
  if (expo.android && typeof expo.android === 'object') {
    const android = expo.android as Record<string, unknown>;
    if (typeof android.versionCode === 'number' && Number.isInteger(android.versionCode)) {
      androidVersionCode = android.versionCode + 1;
      android.versionCode = androidVersionCode;
    }
  }

  let iosBuildNumber: string | undefined;
  if (expo.ios && typeof expo.ios === 'object') {
    const ios = expo.ios as Record<string, unknown>;
    if (typeof ios.buildNumber === 'string' && /^\d+$/.test(ios.buildNumber.trim())) {
      iosBuildNumber = String(Number(ios.buildNumber.trim()) + 1);
      ios.buildNumber = iosBuildNumber;
    }
  }

  writeFileSync(appPath, formatJsonWithOriginalEol(data, raw), 'utf8');
  return {
    updated: true,
    androidVersionCode,
    iosBuildNumber,
  };
}
