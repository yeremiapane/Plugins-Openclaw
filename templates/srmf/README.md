# SRMF Template: Software Release & Maintenance Framework

A repository template for a consistent release process: SemVer, Keep a Changelog, Conventional Commits, GitHub
Actions, and compatibility policies. Specification: [docs/framework/SRMF.md](../../docs/framework/SRMF.md) in the repository
this template came from.

## How to use

1. Copy the whole contents of this folder into the root of a new repository (or make it a repository of its own and enable
   **Settings → Template repository** so it can be used through "Use this template").
2. Replace every placeholder:
   ```sh
   grep -rn "{{" . --include='*' -l
   ```
   | Placeholder | Value |
   |---|---|
   | `{{PROJECT}}` | the project name |
   | `{{OWNER}}` / `{{REPO}}` | the GitHub owner and repository name |
   | `{{ORG}}` | the copyright holder/organization name |
   | `{{YYYY-MM-DD}}` | the release date |
   | `{{MANIFESTS}}` | in `scripts/check-version.sh`: the other files that contain the version |
3. Add the LICENSE of your choice. Enable **Private vulnerability reporting** under Settings → Security.
4. Adjust the build/test jobs in `.github/workflows/ci.yml` and the artifacts in `release.yml`.
5. Pick a level: **Basic** (delete `docs/policies/`, `SUPPORT.md`), **Standard** (delete `docs/policies/`), or **Advanced** (keep everything).

## Release flow

```sh
# 1. move [Unreleased] in the CHANGELOG to "## [X.Y.Z] - date", change VERSION
bash scripts/check-version.sh
git commit -am "chore(release): X.Y.Z"
git tag vX.Y.Z && git push origin main vX.Y.Z      # triggers release.yml
```

`release.yml` checks version consistency, uses the CHANGELOG section as the release notes, and publishes the GitHub Release.

## Contents

| Path | Purpose |
|---|---|
| `VERSION`, `CHANGELOG.md` | source of truth for the version and the history |
| `CONTRIBUTING.md`, `SECURITY.md`, `SUPPORT.md` | governance |
| `docs/` | installation, configuration, architecture, troubleshooting, upgrading |
| `docs/policies/` | RELEASE_POLICY, API_VERSIONING, DEPRECATION, COMPATIBILITY, MIGRATION |
| `.github/` | issue/PR templates, release-note grouping, CI and release workflows |
| `scripts/` | `check-version.sh`, `release-notes.sh`, `check-links.sh` |
