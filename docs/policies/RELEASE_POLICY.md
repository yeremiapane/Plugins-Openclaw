# Release Policy

Part of SRMF (see [docs/framework/SRMF.md](../framework/SRMF.md)). Level in use: **Standard**.

## Versions

- Format `MAJOR.MINOR.PATCH` ([SemVer](https://semver.org/)). **One number for the whole product**
  (Hub, dashboard, peer console, plugin). Source of truth: the `VERSION` file.
- Git tag: `vMAJOR.MINOR.PATCH`, always on a commit on `main` whose CI is green.
- The "public contract" subject to SemVer: the WSS/REST protocol ([API_VERSIONING](API_VERSIONING.md)),
  the database schema (migrations), environment variables and configuration file formats, and the CLIs
  (`superlink-admin`, `superlink-peer`, `superlink-owner`, `dashboard`).

| Change | Bump |
|---|---|
| Bug fixes, security fixes that do not change the contract | PATCH |
| Backward-compatible new features | MINOR |
| Incompatible contract changes | MAJOR |
| Marking something *deprecated* | MINOR (removing it is MAJOR; see [DEPRECATION](DEPRECATION.md)) |

### Security tightening

A configuration that is **insecure** and was previously accepted (e.g. an admin listener without mTLS, an accidental bind to all
interfaces) may start being **rejected** in a MINOR release, provided that:
(1) the documented paths (compose, `superlink-admin setup`, native installers) are not affected,
(2) the error message names the variable to change, (3) there is a **Security** entry in the CHANGELOG and a note in
[upgrading.md](../upgrading.md). Apart from that, a change that makes a *valid* configuration fail is a MAJOR.

## Release flow

1. **Development:** issue, branch, PR with tests ([CONTRIBUTING](../../CONTRIBUTING.md)).
2. **Validation:** green CI (Go vet/build/test on Linux and Windows, race detector, PostgreSQL integration tests,
   UI build, plugin tests), approved review.
3. **Release preparation** (a "release: vX.Y.Z" PR):
   - decide the version from the commits since the last release (`feat` → MINOR, `fix` → PATCH, `!` → MAJOR);
   - update `VERSION`, `packages/openclaw-superlink/package.json`, `openclaw.plugin.json`
     (`npm version` + `npm run build` syncs the manifest);
   - move the contents of `[Unreleased]` in `CHANGELOG.md` to `## [X.Y.Z] - DATE`;
   - update [docs/upgrading.md](../upgrading.md) and [COMPATIBILITY](COMPATIBILITY.md) if needed;
   - run the checklist below; `bash scripts/check-version.sh` must pass.
4. **Publication:** after the PR is merged, create the tag `vX.Y.Z` on `main`. The `release.yml` workflow checks the version,
   builds the plugin `.tgz` package and the binaries (linux/darwin amd64+arm64, windows amd64), creates `SHA256SUMS`, and
   creates a GitHub Release with notes taken from that version's CHANGELOG section.
5. **Maintenance:** watch issues, prioritize fixes, plan the next version. Fixes for the previous
   MINOR release are made on a `release/X.Y` branch when needed.

## Release checklist

- [ ] CI is green on the commit to be tagged
- [ ] `scripts/check-version.sh` passes; the CHANGELOG has a section for this version
- [ ] **Backward compatibility:** old-version peers can still connect to the new Hub (or MAJOR + migration guide)
- [ ] **Configuration/database migration:** migrations are ordered, automatic on Hub start, and tested on a database containing data
- [ ] **Rollback:** the steps back to the previous version were tried, including the impact of migrations
  ([rollback runbook](../../deploy/runbooks/rollback.md))
- [ ] Dependency and secret scans are clean
- [ ] Documentation (installation, configuration, upgrading) matches the new behaviour
- [ ] The release notes mention breaking changes, configuration changes, and security fixes

## Release approval

MAJOR and MINOR releases are approved by the repository owner before the tag is created. Security PATCHes may be expedited but
still go through CI.

## Artifact integrity

Every release includes `SHA256SUMS`. It is **not yet signed**; signing (e.g. cosign/minisign) is
planned and needs secrets in GitHub. Installers verify the checksum against the `SHA256SUMS` file from the same
release, which protects against corrupted downloads, not against an attacker who controls the release.

## Rollback

See the [rollback runbook](../../deploy/runbooks/rollback.md) and [upgrading](../upgrading.md#rollback).
Basic rules: back up the database before upgrading, never delete volumes, and keep the previous release artifacts.
