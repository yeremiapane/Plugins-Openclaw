# Kebijakan Rilis

Bagian dari SRMF (lihat [docs/framework/SRMF.md](../framework/SRMF.md)). Tingkat yang dipakai: **Standard**.

## Versi

- Format `MAJOR.MINOR.PATCH` ([SemVer](https://semver.org/)). **Satu nomor untuk seluruh produk**
  (Hub, dashboard, konsol peer, plugin). Sumber kebenaran: file `VERSION`.
- Tag Git: `vMAJOR.MINOR.PATCH`, selalu di commit pada `main` yang CI-nya hijau.
- "Kontrak publik" yang tunduk pada SemVer: protokol WSS/REST ([API_VERSIONING](API_VERSIONING.md)),
  skema database (migrasi), variabel lingkungan dan format file konfigurasi, serta CLI
  (`superlink-admin`, `superlink-peer`, `superlink-owner`, `dashboard`).

| Perubahan | Kenaikan |
|---|---|
| Perbaikan bug, perbaikan keamanan yang tidak mengubah kontrak | PATCH |
| Fitur baru yang kompatibel mundur | MINOR |
| Perubahan kontrak yang tidak kompatibel | MAJOR |
| Menandai sesuatu *deprecated* | MINOR (penghapusannya MAJOR; lihat [DEPRECATION](DEPRECATION.md)) |

### Pengetatan keamanan

Konfigurasi yang **tidak aman** dan sebelumnya diterima (mis. listener admin tanpa mTLS, bind ke semua
antarmuka secara tidak sengaja) boleh mulai **ditolak** pada rilis MINOR, dengan syarat:
(1) jalur yang didokumentasikan (compose, `superlink-admin setup`, pemasang native) tidak terdampak,
(2) pesan error menyebut variabel yang harus diubah, (3) ada entri **Security** di CHANGELOG dan catatan di
[upgrading.md](../upgrading.md). Selain itu, perubahan yang membuat konfigurasi *valid* menjadi gagal adalah MAJOR.

## Alur rilis

1. **Pengembangan:** issue, branch, PR dengan tes ([CONTRIBUTING](../../CONTRIBUTING.md)).
2. **Validasi:** CI hijau (Go vet/build/test di Linux dan Windows, race detector, tes integrasi PostgreSQL,
   build UI, tes plugin), review disetujui.
3. **Persiapan rilis** (PR "release: vX.Y.Z"):
   - tetapkan versi dari commit sejak rilis terakhir (`feat` → MINOR, `fix` → PATCH, `!` → MAJOR);
   - ubah `VERSION`, `packages/openclaw-superlink/package.json`, `openclaw.plugin.json`
     (`npm version` + `npm run build` menyinkronkan manifest);
   - pindahkan isi `[Unreleased]` di `CHANGELOG.md` ke `## [X.Y.Z] - TANGGAL`;
   - perbarui [docs/upgrading.md](../upgrading.md), [COMPATIBILITY](COMPATIBILITY.md) bila perlu;
   - jalankan checklist di bawah; `bash scripts/check-version.sh` harus lulus.
4. **Publikasi:** setelah PR digabung, buat tag `vX.Y.Z` pada `main`. Workflow `release.yml` memeriksa versi,
   membangun paket plugin `.tgz` dan binary (linux/darwin amd64+arm64, windows amd64), membuat `SHA256SUMS`, lalu
   membuat GitHub Release dengan catatan dari bagian CHANGELOG versi itu.
5. **Pemeliharaan:** pantau issue, prioritaskan perbaikan, rencanakan versi berikutnya. Perbaikan untuk rilis
   MINOR sebelumnya dibuat di branch `release/X.Y` bila perlu.

## Checklist rilis

- [ ] CI hijau pada commit yang akan di-tag
- [ ] `scripts/check-version.sh` lulus; CHANGELOG punya bagian versi ini
- [ ] **Kompatibilitas mundur:** peer versi lama tetap bisa terhubung ke Hub baru (atau MAJOR + panduan migrasi)
- [ ] **Migrasi konfigurasi/database:** migrasi berurutan, otomatis saat Hub start, dan diuji di database berisi data
- [ ] **Rollback:** langkah mundur ke versi sebelumnya dicoba, termasuk dampak migrasi
  ([rollback runbook](../../deploy/runbooks/rollback.md))
- [ ] Pemindaian dependensi dan rahasia bersih
- [ ] Dokumentasi (installation, configuration, upgrading) sesuai perilaku baru
- [ ] Catatan rilis menyebut breaking change, perubahan konfigurasi, dan perbaikan keamanan

## Persetujuan rilis

Rilis MAJOR dan MINOR disetujui pemilik repositori sebelum tag dibuat. PATCH keamanan boleh dipercepat, tetapi
tetap lewat CI.

## Integritas artefak

Setiap rilis menyertakan `SHA256SUMS`. **Belum ditandatangani**; penandatanganan (mis. cosign/minisign) adalah
rencana dan memerlukan rahasia di GitHub. Pemasang memverifikasi checksum terhadap file `SHA256SUMS` dari rilis
yang sama, sehingga melindungi dari unduhan rusak, bukan dari penyerang yang menguasai rilis.

## Rollback

Lihat [rollback runbook](../../deploy/runbooks/rollback.md) dan [upgrading](../upgrading.md#rollback).
Aturan dasar: cadangkan database sebelum upgrade, jangan menghapus volume, dan simpan artefak rilis sebelumnya.
