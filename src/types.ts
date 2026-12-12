export type BumpKind = 'patch' | 'minor' | 'major';

export interface SemverParts {
  major: number;
  minor: number;
  patch: number;
  preid?: string;
  preNum?: number;
}

export interface ShipgateConfig {
  tagPrefix?: string;
  versionPadding?: number;
  skipProof?: boolean;
}

export interface TagScheme {
  prefix: string;
  padding: number;
  source: 'config' | 'git-tags' | 'default';
  latestTag: string | null;
  latestVersion: string | null;
}

export interface PackageTarget {
  path: string;
  version: string;
}

export interface ExpoTarget {
  path: string;
  version: string;
  androidVersionCode?: number;
  iosBuildNumber?: string;
}

export interface ChangelogTarget {
  path: string;
  exists: boolean;
  latestVersion: string | null;
  rawHeader: string | null;
}

export interface DetectedTargets {
  packageJson: PackageTarget | null;
  appJson: ExpoTarget | null;
  changelog: ChangelogTarget;
}

export type DriftKind =
  | 'target-mismatch'
  | 'changelog-ahead'
  | 'changelog-behind'
  | 'tag-ahead'
  | 'tag-behind';

export interface DriftIssue {
  kind: DriftKind;
  message: string;
}

export interface ConventionalCommit {
  hash: string;
  subject: string;
  body: string;
  type: string | null;
  scope: string | null;
  breaking: boolean;
  description: string;
}

export type PlanReason =
  | 'explicit-version'
  | 'explicit-bump'
  | 'changelog-sync'
  | 'conventional-commits'
  | 'default-patch';

export interface FileUpdatePlan {
  file: string;
  summary: string;
}

export interface VersionPlan {
  currentVersion: string;
  nextVersion: string;
  nextTag: string;
  bump: BumpKind | 'sync' | 'explicit';
  reason: PlanReason;
  preserveExistingChangelogSection: boolean;
  changelogSectionPreview: string;
  filesToUpdate: FileUpdatePlan[];
}

export type ProofGateStatus = 'pass' | 'fail' | 'skipped';

export interface ProofGateResult {
  status: ProofGateStatus;
  runner: string | null;
  durationMs: number;
  summary: string;
  excerpt?: string;
}

export interface GitStatusInfo {
  isGitRepo: boolean;
  branch: string | null;
  isDefaultBranch: boolean;
  clean: boolean;
  dirtyFiles: string[];
}

export interface ReleaseCheckResult {
  ok: boolean;
  rootDir: string;
  git: GitStatusInfo;
  targets: DetectedTargets;
  tagScheme: TagScheme;
  drift: DriftIssue[];
  commitsSinceLastTag: ConventionalCommit[];
  plan: VersionPlan;
  proof?: ProofGateResult;
  warnings: string[];
  errors: string[];
}

export interface CheckReleaseOptions {
  rootDir: string;
  bump?: BumpKind;
  version?: string;
  preid?: string;
  notes?: string;
  withProof?: boolean;
  skipProof?: boolean;
}

export interface PrepareReleaseOptions {
  rootDir: string;
  bump?: BumpKind;
  version?: string;
  preid?: string;
  notes?: string;
  dryRun?: boolean;
  skipProof?: boolean;
  allowDirty?: boolean;
  pruneRelay?: boolean;
  branch?: string | boolean;
  noTag?: boolean;
}

export interface PrepareReleaseResult {
  ok: boolean;
  dryRun: boolean;
  rootDir: string;
  version: string;
  tag: string;
  tagCreated: boolean;
  branch?: string | null;
  commitSha: string | null;
  updatedFiles: string[];
  plan: VersionPlan;
  proof: ProofGateResult;
  prunedRelayTasks?: number;
  warnings: string[];
  errors: string[];
}

export interface TagReleaseOptions {
  rootDir: string;
  dryRun?: boolean;
  allowNonDefaultBranch?: boolean;
}

export interface TagReleaseResult {
  ok: boolean;
  dryRun: boolean;
  rootDir: string;
  version: string | null;
  tag: string | null;
  tagCreated: boolean;
  branch: string | null;
  commitSha: string | null;
  warnings: string[];
  errors: string[];
}

export interface ReleaseNotesOptions {
  rootDir: string;
  version?: string;
  tag?: string;
}

export interface ReleaseNotesResult {
  ok: boolean;
  found: boolean;
  rootDir: string;
  version: string | null;
  tag: string | null;
  notes: string | null;
  changelogPath: string;
}
