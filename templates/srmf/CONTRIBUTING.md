# Contributing to {{PROJECT}}

1. Fork/branch from `main`: `feat/<topic>` or `fix/<topic>`.
2. Commit with [Conventional Commits](https://www.conventionalcommits.org): `feat(scope): ...`, `fix(scope): ...`, `docs:`, `chore:`, `ci:`, `test:`, `refactor:`. Breaking changes: `feat!:` or a `BREAKING CHANGE:` footer.
3. Update the `[Unreleased]` section of `CHANGELOG.md` and the related documentation.
4. Run the local checks: `{{TEST_COMMAND}}` and `bash scripts/check-links.sh`.
5. Open a PR using the template; CI must be green.

| Commit | Version impact |
|---|---|
| `fix:` | PATCH |
| `feat:` | MINOR |
| `!` / `BREAKING CHANGE` | MAJOR |

Never put secrets, tokens, or personal data in commits, issues, or logs.
