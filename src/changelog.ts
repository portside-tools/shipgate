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

export interface MergeChangelogOptions {
  repoUrl?: string | null;
  prevTag?: string | null;
  newTag?: string | null;
}

/**
 * Normalize a GitHub remote URL or repository string to `https://github.com/<owner>/<repo>`.
 * Returns `null` if the input is not a recognizable GitHub repository reference.
 */
export function normalizeGitHubRepoUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  // npm shorthand: "github:owner/repo" or "owner/repo"
  const shorthandMatch = /^(?:github:)?([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(
    trimmed,
  );
  if (shorthandMatch) {
    return `https://github.com/${shorthandMatch[1]}/${shorthandMatch[2]}`;
  }

  // SCP-style SSH: "git@github.com:owner/repo(.git)"
  const scpMatch = /^git@github\.com:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(
    trimmed,
  );
  if (scpMatch) {
    return `https://github.com/${scpMatch[1]}/${scpMatch[2]}`;
  }

  // Standard URLs: https://, http://, ssh://, git+https://, git://
  const cleaned = trimmed.replace(/^git\+/, '');
  try {
    const parsed = new URL(cleaned);
    if (parsed.hostname.toLowerCase() !== 'github.com') {
      return null;
    }
    const parts = parsed.pathname
      .replace(/^\/+|\/+$/g, '')
      .replace(/\.git$/i, '')
      .split('/')
      .filter(Boolean);
    if (parts.length !== 2) {
      return null;
    }
    return `https://github.com/${parts[0]}/${parts[1]}`;
  } catch {
    return null;
  }
}

function applyComparisonFooterLinks(
  markdown: string,
  version: string,
  repoUrl: string,
  newTag: string,
  prevTag: string | null,
): string {
  const linkUrl = prevTag
    ? `${repoUrl}/compare/${prevTag}...${newTag}`
    : `${repoUrl}/releases/tag/${newTag}`;
  const versionLinkLine = `[${version}]: ${linkUrl}`;

  const lines = markdown.trimEnd().split('\n');
  let footerStart = lines.length;
  while (footerStart > 0 && /^\[[^\]]+\]:\s*\S+/.test(lines[footerStart - 1])) {
    footerStart--;
  }

  if (footerStart === lines.length) {
    return `${lines.join('\n')}\n\n${versionLinkLine}\n`;
  }

  const bodyLines = lines.slice(0, footerStart);
  const footerLines = lines.slice(footerStart);

  let replacedVersion = false;
  let unreleasedIdx = -1;
  const updatedFooter: string[] = [];

  for (let i = 0; i < footerLines.length; i++) {
    const line = footerLines[i];
    const labelMatch = /^\[([^\]]+)\]:\s*\S+/.exec(line);
    const label = labelMatch?.[1]?.trim() ?? '';

    if (/^unreleased$/i.test(label)) {
      unreleasedIdx = updatedFooter.length;
      updatedFooter.push(`[${label}]: ${repoUrl}/compare/${newTag}...HEAD`);
    } else if (label === version) {
      updatedFooter.push(versionLinkLine);
      replacedVersion = true;
    } else {
      updatedFooter.push(line);
    }
  }

  if (!replacedVersion) {
    const insertAt = unreleasedIdx >= 0 ? unreleasedIdx + 1 : 0;
    updatedFooter.splice(insertAt, 0, versionLinkLine);
  }

  const bodyText = bodyLines.join('\n').trimEnd();
  return `${bodyText}\n\n${updatedFooter.join('\n')}\n`;
}

export function mergeChangelog(
  existingContent: string | null,
  version: string,
  sectionMarkdown: string,
  tag?: string,
  options?: MergeChangelogOptions,
): MergeChangelogResult {
  const normalizedSection = sectionMarkdown.trim().replace(/\r\n/g, '\n');
  const repoUrl = options?.repoUrl ? normalizeGitHubRepoUrl(options.repoUrl) : null;
  const newTag = options?.newTag?.trim() || tag?.trim() || `v${version}`;
  const prevTag = options?.prevTag?.trim() || null;

  if (!existingContent || !existingContent.trim()) {
    let content = `# Changelog\n\nAll notable changes to this project will be documented in this file.\n\n${normalizedSection}\n`;
    if (repoUrl) {
      content = applyComparisonFooterLinks(content, version, repoUrl, newTag, prevTag);
    }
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

  if (repoUrl) {
    merged = applyComparisonFooterLinks(merged, version, repoUrl, newTag, prevTag);
  }

  return {
    content: useCrlf ? merged.replace(/\n/g, '\r\n') : merged,
    preserved: false,
  };
}
