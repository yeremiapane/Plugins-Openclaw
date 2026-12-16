# SRMF Template: Software Release & Maintenance Framework

Template repositori untuk proses rilis yang konsisten: SemVer, Keep a Changelog, Conventional Commits, GitHub
Actions, kebijakan kompatibilitas. Spesifikasi: [docs/framework/SRMF.md](../../docs/framework/SRMF.md) di repositori
asal template ini.

## Cara pakai

1. Salin seluruh isi folder ini ke akar repositori baru (atau jadikan repositori tersendiri dan aktifkan
   **Settings → Template repository** agar bisa dipakai lewat "Use this template").
2. Ganti semua placeholder:
   ```sh
   grep -rn "{{" . --include='*' -l
   ```
   | Placeholder | Isi |
   |---|---|
   | `{{PROJECT}}` | nama proyek |
   | `{{OWNER}}` / `{{REPO}}` | pemilik dan nama repositori GitHub |
   | `{{ORG}}` | nama pemegang hak cipta/organisasi |
   | `{{YYYY-MM-DD}}` | tanggal rilis |
   | `{{MANIFESTS}}` | di `scripts/check-version.sh`: file lain yang memuat versi |
3. Tambahkan LICENSE pilihan Anda. Aktifkan **Private vulnerability reporting** di Settings → Security.
4. Sesuaikan job build/test di `.github/workflows/ci.yml` dan artefak di `release.yml`.
5. Pilih tingkat: **Basic** (hapus `docs/policies/`, `SUPPORT.md`), **Standard** (hapus `docs/policies/`), atau **Advanced** (biarkan semua).

## Alur rilis

```sh
# 1. pindahkan [Unreleased] di CHANGELOG ke "## [X.Y.Z] - tanggal", ubah VERSION
bash scripts/check-version.sh
git commit -am "chore(release): X.Y.Z"
git tag vX.Y.Z && git push origin main vX.Y.Z      # memicu release.yml
```

`release.yml` memeriksa konsistensi versi, memakai bagian CHANGELOG sebagai catatan rilis, dan menerbitkan GitHub Release.

## Isi

| Jalur | Fungsi |
|---|---|
| `VERSION`, `CHANGELOG.md` | sumber kebenaran versi dan riwayat |
| `CONTRIBUTING.md`, `SECURITY.md`, `SUPPORT.md` | tata kelola |
| `docs/` | installation, configuration, architecture, troubleshooting, upgrading |
| `docs/policies/` | RELEASE_POLICY, API_VERSIONING, DEPRECATION, COMPATIBILITY, MIGRATION |
| `.github/` | issue/PR template, pengelompokan release notes, workflow CI dan rilis |
| `scripts/` | `check-version.sh`, `release-notes.sh`, `check-links.sh` |
