import type { BumpKind, ConventionalCommit } from './types.js';
import { normalizeVersion, parseTag } from './versions.js';

export interface ExtractedChangelogVersion {
  version: string;
  rawHeader: string;
}

function parseHeaderVersion(label: string): string | null {
  const trimmed = label.trim();
  if (!trimmed || /^unreleased$/i.test(trimmed)) return null;
  const direct = normalizeVersion(trimmed);
  if (direct) return direct;
  const tagged = parseTag(trimmed);
  return tagged ? tagged.version : null;
}

export function extractLatestChangelogVersion(content: string): ExtractedChangelogVersion | null {
  const regex = /^##\s+\[([^\]]+)\][^\r\n]*/gm;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(content)) !== null) {
    const parsed = parseHeaderVersion(match[1]);
    if (parsed) {
      return {
        version: parsed,
        rawHeader: match[0].trim(),
      };
    }
  }
  return null;
}

export function hasChangelogSection(
  content: string,
  version: string,
  tag?: string,
): boolean {
  const targetNorm = normalizeVersion(version) ?? version;
  const regex = /^##\s+\[([^\]]+)\]/gm;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(content)) !== null) {
    const label = match[1].trim();
    if (tag && label === tag) return true;
    const parsed = parseHeaderVersion(label);
    if (parsed && parsed === targetNorm) return true;
  }
  return false;
}

/**
 * Extract the Markdown body under `## [<version>]` (or `## [<tag>]`) up to
 * the next `## [` heading or footer reference link definitions.
 * Returns `null` if no matching section is found or the body is empty.
 */
export function extractChangelogSection(
  content: string,
  version: string,
  tag?: string,
): string | null {
  const normalized = content.replace(/\r\n/g, '\n');
  const targetNorm = version.trim() ? (normalizeVersion(version) ?? version.trim()) : null;
  const tagTrimmed = tag?.trim() || null;
  const tagNorm = tagTrimmed ? (parseHeaderVersion(tagTrimmed) ?? tagTrimmed) : null;

  const headingRegex = /^##\s+\[([^\]]+)\][^\n]*/gm;
  let match: RegExpExecArray | null;
  let bodyStart: number | null = null;

  while ((match = headingRegex.exec(normalized)) !== null) {
    const label = match[1].trim();
    const parsed = parseHeaderVersion(label);

    const matchesTag =
      tagTrimmed !== null &&
      (label === tagTrimmed || (parsed !== null && tagNorm !== null && parsed === tagNorm));
    const matchesVersion =
      targetNorm !== null &&
      (label === targetNorm || (parsed !== null && parsed === targetNorm));

    if (matchesTag || matchesVersion) {
      bodyStart = match.index + match[0].length;
      break;
    }
  }

  if (bodyStart === null) {
    return null;
  }

  const rest = normalized.slice(bodyStart);
  const lines = rest.split('\n');
  const bodyLines: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (i === 0 && line.trim() === '') {
      continue;
    }
    if (/^##\s+\[/.test(line) || /^\[[^\]]+\]:\s*\S+/.test(line)) {
      break;
    }
    bodyLines.push(line);
  }

  const body = bodyLines.join('\n').trim();
  return body.length > 0 ? body : null;
}

export function parseConventionalCommit(
  hash: string,
  subject: string,
  body = '',
): ConventionalCommit {
  const cleanSubject = subject.trim();
  const cleanBody = body.trim();
  const match = /^([a-zA-Z]+)(?:\(([^)]+)\))?(!)?:\s*(.+)$/.exec(cleanSubject);

  const breaking =
    Boolean(match?.[3]) || /(?:^|\r?\n)BREAKING[- ]CHANGE:/i.test(cleanBody);

  return {
    hash: hash.trim(),
    subject: cleanSubject,
    body: cleanBody,
    type: match ? match[1].toLowerCase() : null,
    scope: match?.[2]?.trim() || null,
    breaking,
    description: match ? match[4].trim() : cleanSubject,
  };
}

export function inferBumpFromCommits(commits: ConventionalCommit[]): BumpKind | null {
  let hasMinor = false;
  let hasPatch = false;

  for (const commit of commits) {
    if (commit.breaking) {
      return 'major';
    }
    if (commit.type === 'feat') {
      hasMinor = true;
    } else if (commit.type === 'fix' || commit.type === 'perf') {
      hasPatch = true;
    }
  }

  if (hasMinor) return 'minor';
  if (hasPatch) return 'patch';
  return null;
}

function formatCommitBullet(commit: ConventionalCommit): string {
  return commit.scope
    ? `- **${commit.scope}:** ${commit.description}`
    : `- ${commit.description}`;
}

export function buildChangelogSection(
  version: string,
  commits: ConventionalCommit[],
  options?: { date?: string; notes?: string },
): string {
  const date = options?.date ?? new Date().toISOString().slice(0, 10);
  const heading = `## [${version}] - ${date}`;

  if (options?.notes && options.notes.trim()) {
    return `${heading}\n\n${options.notes.trim()}`;
  }

  const breaking: ConventionalCommit[] = [];
  const features: ConventionalCommit[] = [];
  const fixes: ConventionalCommit[] = [];
  const perf: ConventionalCommit[] = [];

  for (const commit of commits) {
    if (commit.breaking) {
      breaking.push(commit);
    } else if (commit.type === 'feat') {
      features.push(commit);
    } else if (commit.type === 'fix') {
      fixes.push(commit);
    } else if (commit.type === 'perf') {
      perf.push(commit);
    }
  }

  const sections: string[] = [];

  if (breaking.length > 0) {
    sections.push(`### Breaking Changes\n\n${breaking.map(formatCommitBullet).join('\n')}`);
  }
  if (features.length > 0) {
    sections.push(`### Features\n\n${features.map(formatCommitBullet).join('\n')}`);
  }
  if (fixes.length > 0) {
    sections.push(`### Bug Fixes\n\n${fixes.map(formatCommitBullet).join('\n')}`);
  }
  if (perf.length > 0) {
    sections.push(
      `### Performance Optimizations\n\n${perf.map(formatCommitBullet).join('\n')}`,
    );
  }

  if (sections.length === 0) {
    sections.push('### Changes\n\n- Maintenance and release preparation.');
  }

  return `${heading}\n\n${sections.join('\n\n')}`;
}

export interface MergeChangelogResult {
  content: string;
  preserved: boolean;
}

export function mergeChangelog(
  existingContent: string | null,
  version: string,
  sectionMarkdown: string,
  tag?: string,
): MergeChangelogResult {
  const normalizedSection = sectionMarkdown.trim().replace(/\r\n/g, '\n');

  if (!existingContent || !existingContent.trim()) {
    const content = `# Changelog\n\nAll notable changes to this project will be documented in this file.\n\n${normalizedSection}\n`;
    return { content, preserved: false };
  }

  if (hasChangelogSection(existingContent, version, tag)) {
    return { content: existingContent, preserved: true };
  }

  const useCrlf = existingContent.includes('\r\n');
  const normalizedExisting = existingContent.replace(/\r\n/g, '\n');

  const headingRegex = /^##\s+\[([^\]]+)\][^\n]*/gm;
  let match: RegExpExecArray | null;
  let insertIndex: number | undefined;
  while ((match = headingRegex.exec(normalizedExisting)) !== null) {
    const label = match[1].trim();
    if (!/^unreleased$/i.test(label)) {
      insertIndex = match.index;
      break;
    }
  }

  let merged: string;
  if (insertIndex !== undefined) {
    const before = normalizedExisting.slice(0, insertIndex).replace(/\s*$/, '');
    const after = normalizedExisting.slice(insertIndex).replace(/^\s*/, '');
    const prefix = before ? `${before}\n\n` : '';
    merged = `${prefix}${normalizedSection}\n\n${after.trimEnd()}\n`;
  } else {
    merged = `${normalizedExisting.trimEnd()}\n\n${normalizedSection}\n`;
  }

  return {
    content: useCrlf ? merged.replace(/\n/g, '\r\n') : merged,
    preserved: false,
  };
}
