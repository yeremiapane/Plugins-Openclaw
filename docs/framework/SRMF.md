# SRMF: Software Release & Maintenance Framework

Kerangka kerja ringan untuk mengelola siklus hidup rilis perangkat lunak secara konsisten. Dokumen ini adalah
ringkasan terstruktur; catatan diskusi asli ada di [sumber-asli.txt](sumber-asli.txt). Template siap pakai ada di
[`templates/srmf/`](../../templates/srmf/README.md).

## Standar yang dipakai

[Semantic Versioning](https://semver.org) · [Keep a Changelog](https://keepachangelog.com) ·
[Conventional Commits](https://www.conventionalcommits.org) · GitHub Releases, Actions, Issues, Projects, Discussions.

## Enam pilar

| Pilar | Pertanyaan yang dijawab | Artefak |
|---|---|---|
| Version management | versi berapa, dan apa artinya | `VERSION`, tag `vX.Y.Z`, `RELEASE_POLICY.md` |
| Change management | apa yang berubah | `CHANGELOG.md`, Conventional Commits, PR template |
| Quality management | apakah layak rilis | CI, checklist rilis, `CONTRIBUTING.md` |
| Release management | bagaimana dirilis | workflow rilis, release notes, `scripts/` |
| Compatibility management | siapa yang bisa terdampak | `COMPATIBILITY.md`, `API_VERSIONING.md`, `MIGRATION.md`, `DEPRECATION.md` |
| Maintenance management | bagaimana didukung setelah rilis | `SUPPORT.md`, `SECURITY.md`, issue template |

## Pemetaan commit ke versi

| Commit | Dampak versi |
|---|---|
| `fix:` | PATCH |
| `feat:` | MINOR |
| `feat!:` / `BREAKING CHANGE:` | MAJOR |
| `docs:`, `chore:`, `ci:`, `test:`, `refactor:` | tidak menaikkan versi sendiri |

## Lima tahap

1. **Development**: cabang kerja, commit konvensional, PR dengan template.
2. **Validation**: CI hijau, review, pengecekan konsistensi versi (`scripts/check-version.sh`).
3. **Release preparation**: pindahkan `[Unreleased]` ke versi baru di CHANGELOG, naikkan `VERSION` dan manifes, isi checklist.
4. **Publication**: tag `vX.Y.Z`; workflow membangun artefak, `SHA256SUMS`, dan memakai catatan dari CHANGELOG.
5. **Maintenance**: triase issue, patch keamanan, deprecation sesuai kebijakan, dukungan versi lama.

## Tingkatan adopsi

| Tingkat | Isi | Cocok untuk |
|---|---|---|
| Basic | README, LICENSE, CHANGELOG, VERSION, tag | proyek kecil/pribadi |
| **Standard** (disarankan) | Basic + CONTRIBUTING, SECURITY, SUPPORT, `docs/` standar, issue/PR template, CI + workflow rilis, skrip versi | tim kecil-menengah |
| Advanced | Standard + `docs/policies/` (RELEASE_POLICY, API_VERSIONING, DEPRECATION, COMPATIBILITY, MIGRATION) | produk dengan banyak pengguna atau API publik |

Proyek ini memakai tingkat **Advanced**.

## Checklist rilis (wajib)

- [ ] CI hijau di commit yang akan ditandai
- [ ] `VERSION`, manifes, dan CHANGELOG konsisten (`scripts/check-version.sh`)
- [ ] **Kompatibilitas mundur**: perubahan yang memutus ditandai MAJOR atau dijelaskan sebagai pengetatan keamanan
- [ ] **Migrasi konfigurasi/data**: dicatat di `docs/upgrading.md` dan `MIGRATION.md`; ada backup sebelum upgrade
- [ ] **Rollback**: langkah dan batasannya (mis. migrasi tidak bisa diturunkan) tertulis
- [ ] Catatan rilis memisahkan informasi untuk pengguna baru dan untuk yang meng-upgrade
- [ ] Deprecation yang jatuh tempo sudah ditangani

## Templat catatan rilis

```
## Ringkasan
## Untuk pengguna baru   (instalasi, persyaratan)
## Untuk yang upgrade    (perubahan yang memutus, migrasi, rollback)
## Perubahan             (Added / Changed / Fixed / Security)
## Artefak dan checksum
```

## Mengadopsi di repositori lain

Salin isi `templates/srmf/` ke repositori Anda (atau jadikan repositori tersebut GitHub Template Repository),
ganti semua placeholder `{{...}}`, dan pilih tingkat yang sesuai.
