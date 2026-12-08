# shipgate

shipgate is an opinionated release-ready gate CLI, MCP server, and Skill that audits version drift, enforces pre-release verification, synchronizes version targets and changelogs, and creates a local release commit and annotated git tag without pushing.

## Language

**Version Target**:
A repository file that declares a release version, such as `package.json`, Expo `app.json` (including `expo.android.versionCode` and `expo.ios.buildNumber`), or `CHANGELOG.md`.
_Avoid_: Manifest, config file

**Tag Scheme**:
The git tag naming convention auto-detected from existing tags or configured in `.shipgate.json`, supporting SemVer (`vX.Y.Z`) and zero-padded prefixed schemes (e.g. `NS.00.01.00`).
_Avoid_: Tag format, version mask

**Version Drift**:
A mismatch between the detected versions across `package.json`, `app.json`, `CHANGELOG.md`, and the latest git tag.
_Avoid_: Out-of-sync state, version skew

**Release Plan**:
The computed next version, bump source (`changelog-sync`, `conventional-commits`, `explicit-bump`, or `explicit-version`), target tag, files to update, and changelog preview produced before mutating the repository.
_Avoid_: Release diff, bump manifest

**Pre-Release Gate**:
The hard verification check executed via `@saksia/proof` (`proof collect`) before mutating files, committing, or tagging.
_Avoid_: Pre-flight script, release hook
