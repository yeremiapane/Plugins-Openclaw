# SRMF: Software Release & Maintenance Framework

A lightweight framework for managing the software release lifecycle consistently. This document is a
structured summary; the original discussion notes are in [sumber-asli.txt](sumber-asli.txt) (Indonesian). A ready-to-use template is in
[`templates/srmf/`](../../templates/srmf/README.md).

## Standards used

[Semantic Versioning](https://semver.org) · [Keep a Changelog](https://keepachangelog.com) ·
[Conventional Commits](https://www.conventionalcommits.org) · GitHub Releases, Actions, Issues, Projects, Discussions.

## Six pillars

| Pillar | Question it answers | Artifacts |
|---|---|---|
| Version management | which version, and what it means | `VERSION`, tag `vX.Y.Z`, `RELEASE_POLICY.md` |
| Change management | what changed | `CHANGELOG.md`, Conventional Commits, PR template |
| Quality management | is it fit to release | CI, release checklist, `CONTRIBUTING.md` |
| Release management | how it is released | release workflow, release notes, `scripts/` |
| Compatibility management | who can be affected | `COMPATIBILITY.md`, `API_VERSIONING.md`, `MIGRATION.md`, `DEPRECATION.md` |
| Maintenance management | how it is supported after release | `SUPPORT.md`, `SECURITY.md`, issue templates |

## Mapping commits to versions

| Commit | Version impact |
|---|---|
| `fix:` | PATCH |
| `feat:` | MINOR |
| `feat!:` / `BREAKING CHANGE:` | MAJOR |
| `docs:`, `chore:`, `ci:`, `test:`, `refactor:` | do not bump the version on their own |

## Five stages

1. **Development**: working branch, conventional commits, PR with a template.
2. **Validation**: green CI, review, version consistency check (`scripts/check-version.sh`).
3. **Release preparation**: move `[Unreleased]` to the new version in the CHANGELOG, bump `VERSION` and the manifests, fill in the checklist.
4. **Publication**: tag `vX.Y.Z`; the workflow builds the artifacts and `SHA256SUMS`, and uses notes from the CHANGELOG.
5. **Maintenance**: issue triage, security patches, deprecation per policy, support for older versions.

## Adoption levels

| Level | Contents | Suited to |
|---|---|---|
| Basic | README, LICENSE, CHANGELOG, VERSION, tags | small/personal projects |
| **Standard** (recommended) | Basic + CONTRIBUTING, SECURITY, SUPPORT, standard `docs/`, issue/PR templates, CI + release workflow, version scripts | small to medium teams |
| Advanced | Standard + `docs/policies/` (RELEASE_POLICY, API_VERSIONING, DEPRECATION, COMPATIBILITY, MIGRATION) | products with many users or a public API |

This project uses the **Advanced** level.

## Release checklist (mandatory)

- [ ] CI is green on the commit to be tagged
- [ ] `VERSION`, manifests, and CHANGELOG are consistent (`scripts/check-version.sh`)
- [ ] **Backward compatibility**: breaking changes are marked MAJOR or explained as security tightening
- [ ] **Configuration/data migration**: recorded in `docs/upgrading.md` and `MIGRATION.md`; a backup exists before upgrading
- [ ] **Rollback**: the steps and their limits (e.g. migrations cannot be reversed) are written down
- [ ] The release notes separate information for new users and for those upgrading
- [ ] Deprecations that have come due have been handled

## Release notes template

```
## Summary
## For new users    (installation, requirements)
## For upgraders    (breaking changes, migration, rollback)
## Changes          (Added / Changed / Fixed / Security)
## Artifacts and checksums
```

## Adopting in another repository

Copy the contents of `templates/srmf/` into your repository (or make that repository a GitHub Template Repository),
replace all `{{...}}` placeholders, and pick the level that suits you.
