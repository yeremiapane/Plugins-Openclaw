# Berkontribusi ke {{PROJECT}}

1. Fork/buat cabang dari `main`: `feat/<topik>` atau `fix/<topik>`.
2. Commit dengan [Conventional Commits](https://www.conventionalcommits.org): `feat(scope): ...`, `fix(scope): ...`, `docs:`, `chore:`, `ci:`, `test:`, `refactor:`. Perubahan yang memutus: `feat!:` atau footer `BREAKING CHANGE:`.
3. Perbarui `CHANGELOG.md` bagian `[Unreleased]` dan dokumentasi terkait.
4. Jalankan pengecekan lokal: `{{TEST_COMMAND}}` dan `bash scripts/check-links.sh`.
5. Buka PR memakai template; CI harus hijau.

| Commit | Dampak versi |
|---|---|
| `fix:` | PATCH |
| `feat:` | MINOR |
| `!` / `BREAKING CHANGE` | MAJOR |

Jangan menaruh rahasia, token, atau data pribadi di commit, issue, atau log.
