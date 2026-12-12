import type { BumpKind } from './types.js';

export interface ParsedCheckArgs {
  rootDir?: string;
  withProof: boolean;
  skipProof: boolean;
  bump?: BumpKind;
  version?: string;
  preid?: string;
  notes?: string;
  json: boolean;
}

export interface ParsedPrepareArgs {
  rootDir?: string;
  bump?: BumpKind;
  version?: string;
  preid?: string;
  notes?: string;
  notesFile?: string;
  dryRun: boolean;
  skipProof: boolean;
  allowDirty: boolean;
  pruneRelay?: boolean;
  branch?: string | boolean;
  noTag: boolean;
  json: boolean;
}

export interface ParsedTagArgs {
  rootDir?: string;
  dryRun: boolean;
  allowNonDefaultBranch: boolean;
  json: boolean;
}

export interface ParsedNotesArgs {
  rootDir?: string;
  version?: string;
  tag?: string;
  out?: string;
  json: boolean;
}

function takeValue(args: string[], index: number, flag: string): string {
  const val = args[index + 1];
  if (!val || val.startsWith('--')) {
    throw new Error(`Missing value for ${flag}`);
  }
  return val;
}

function parseBumpKind(value: string): BumpKind {
  if (value === 'patch' || value === 'minor' || value === 'major') {
    return value;
  }
  throw new Error(`Invalid bump kind "${value}". Expected patch, minor, or major.`);
}

function parsePreid(value: string): string {
  const trimmed = value.trim();
  if (!/^[A-Za-z][A-Za-z0-9-]*$/.test(trimmed)) {
    throw new Error(`Invalid prerelease identifier "${value}". Expected e.g. alpha, beta, or rc.`);
  }
  return trimmed;
}

export function parseCheckArgs(args: string[]): ParsedCheckArgs {
  const parsed: ParsedCheckArgs = {
    withProof: false,
    skipProof: false,
    json: false,
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--dir' || arg === '--root') {
      parsed.rootDir = takeValue(args, i, arg);
      i++;
    } else if (arg === '--with-proof') {
      parsed.withProof = true;
    } else if (arg === '--skip-proof') {
      parsed.skipProof = true;
    } else if (arg === '--bump') {
      parsed.bump = parseBumpKind(takeValue(args, i, arg));
      i++;
    } else if (arg === '--version') {
      parsed.version = takeValue(args, i, arg);
      i++;
    } else if (arg === '--preid') {
      parsed.preid = parsePreid(takeValue(args, i, arg));
      i++;
    } else if (arg === '--notes') {
      parsed.notes = takeValue(args, i, arg);
      i++;
    } else if (arg === '--json') {
      parsed.json = true;
    } else {
      throw new Error(`Unknown flag for check: ${arg}`);
    }
  }

  return parsed;
}

export function parsePrepareArgs(args: string[]): ParsedPrepareArgs {
  const parsed: ParsedPrepareArgs = {
    dryRun: false,
    skipProof: false,
    allowDirty: false,
    noTag: false,
    json: false,
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--dir' || arg === '--root') {
      parsed.rootDir = takeValue(args, i, arg);
      i++;
    } else if (arg === '--bump') {
      parsed.bump = parseBumpKind(takeValue(args, i, arg));
      i++;
    } else if (arg === '--version') {
      parsed.version = takeValue(args, i, arg);
      i++;
    } else if (arg === '--preid') {
      parsed.preid = parsePreid(takeValue(args, i, arg));
      i++;
    } else if (arg === '--notes') {
      parsed.notes = takeValue(args, i, arg);
      i++;
    } else if (arg === '--notes-file') {
      parsed.notesFile = takeValue(args, i, arg);
      i++;
    } else if (arg === '--dry-run') {
      parsed.dryRun = true;
    } else if (arg === '--skip-proof') {
      parsed.skipProof = true;
    } else if (arg === '--allow-dirty') {
      parsed.allowDirty = true;
    } else if (arg === '--prune-relay') {
      parsed.pruneRelay = true;
    } else if (arg === '--no-prune-relay') {
      parsed.pruneRelay = false;
    } else if (arg === '--branch') {
      const next = args[i + 1];
      if (next && !next.startsWith('-')) {
        parsed.branch = next;
        i++;
      } else {
        parsed.branch = true;
      }
    } else if (arg === '--no-tag') {
      parsed.noTag = true;
    } else if (arg === '--json') {
      parsed.json = true;
    } else {
      throw new Error(`Unknown flag for prepare: ${arg}`);
    }
  }

  return parsed;
}

export function parseTagArgs(args: string[]): ParsedTagArgs {
  const parsed: ParsedTagArgs = {
    dryRun: false,
    allowNonDefaultBranch: false,
    json: false,
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--dir' || arg === '--root') {
      parsed.rootDir = takeValue(args, i, arg);
      i++;
    } else if (arg === '--dry-run') {
      parsed.dryRun = true;
    } else if (arg === '--allow-non-default-branch') {
      parsed.allowNonDefaultBranch = true;
    } else if (arg === '--json') {
      parsed.json = true;
    } else {
      throw new Error(`Unknown flag for tag: ${arg}`);
    }
  }

  return parsed;
}

export function parseNotesArgs(args: string[]): ParsedNotesArgs {
  const parsed: ParsedNotesArgs = {
    json: false,
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--dir' || arg === '--root') {
      parsed.rootDir = takeValue(args, i, arg);
      i++;
    } else if (arg === '--version') {
      parsed.version = takeValue(args, i, arg);
      i++;
    } else if (arg === '--tag') {
      parsed.tag = takeValue(args, i, arg);
      i++;
    } else if (arg === '--out') {
      parsed.out = takeValue(args, i, arg);
      i++;
    } else if (arg === '--json') {
      parsed.json = true;
    } else {
      throw new Error(`Unknown flag for notes: ${arg}`);
    }
  }

  return parsed;
}
