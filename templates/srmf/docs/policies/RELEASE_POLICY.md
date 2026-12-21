# Release Policy

A single version in the `VERSION` file; Git tag `vX.Y.Z`. Format [SemVer](https://semver.org).

| Bump | When |
|---|---|
| MAJOR | a change that breaks compatibility ([API_VERSIONING](API_VERSIONING.md)) |
| MINOR | a new backward-compatible feature |
| PATCH | a compatible bug/security fix |

## Flow

1. Development → 2. Validation (green CI, review) → 3. Release preparation (CHANGELOG, `VERSION`, checklist) →
4. Publication (tag, release workflow) → 5. Maintenance ([SUPPORT](../../SUPPORT.md), [SECURITY](../../SECURITY.md)).

## Release checklist

- [ ] CI is green; `bash scripts/check-version.sh` passes
- [ ] Backward compatibility reviewed; breaking changes marked MAJOR
- [ ] Configuration/data migration recorded in [upgrading](../upgrading.md) and [MIGRATION](MIGRATION.md)
- [ ] Rollback steps written down
- [ ] Release notes separate new users from upgraders
- [ ] Deprecations that have come due are handled ([DEPRECATION](DEPRECATION.md))

## Rollback

Stop the services, restore the data backup, and run the previous version's artifacts. Write the limits in `docs/upgrading.md`.
