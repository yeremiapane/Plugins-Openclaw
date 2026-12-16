# Panduan Kontribusi

Terima kasih sudah ikut mengembangkan SuperLink. Dokumen ini singkat; aturan rilis lengkap ada di
[docs/policies/RELEASE_POLICY.md](docs/policies/RELEASE_POLICY.md).

## Alur kerja

1. Buat **Issue** (bug atau permintaan fitur) memakai template yang tersedia. Masalah keamanan **jangan**
   dibuat sebagai Issue: ikuti [SECURITY.md](SECURITY.md).
2. Buat branch dari `main`: `feat/<ringkas>`, `fix/<ringkas>`, `docs/<ringkas>`.
3. Ubah kode **dan** tes dalam PR yang sama. Perubahan perilaku tanpa tes tidak diterima.
4. Perbarui dokumentasi yang terkait dan tambahkan baris di `CHANGELOG.md` bagian `[Unreleased]`.
5. Buka pull request memakai template PR. Semua pemeriksaan CI harus hijau sebelum review.

## Pesan commit (Conventional Commits)

```
<tipe>[(ruang-lingkup)][!]: <ringkasan imperatif, huruf kecil, tanpa titik>
```

| Tipe | Dampak versi | Contoh |
|---|---|---|
| `feat` | MINOR | `feat(admin): add private postgres to setup` |
| `fix` | PATCH | `fix(peer): keep acl after icacls` |
| `docs`, `test`, `refactor`, `chore`, `ci`, `build`, `perf` | tidak menaikkan versi | `docs: update installation` |
| tanda `!` atau footer `BREAKING CHANGE:` | MAJOR | `feat(hub)!: require mtls on admin listener` |

Ruang lingkup yang dipakai: `hub`, `dashboard`, `peerconsole`, `plugin`, `protocol`, `admin`, `peer`, `deploy`,
`ops`, `docs`, `ci`.

## Standar kode

- **Go** (Hub, dashboard, konsol peer, protocol): `gofmt`, `go vet ./...`, dan `go test ./...` bersih. Dashboard
  dan konsol peer **tanpa dependensi eksternal**; jangan menambahkannya tanpa diskusi.
- **TypeScript** (plugin): `npx tsc` bersih dan `npm test` lulus di `packages/openclaw-superlink`.
- **Rahasia:** jangan pernah commit `.env`, `*.key`, `*.pem`, token undangan, bearer, atau dump database.
  Log dan pesan error tidak boleh memuat rahasia atau isi pesan percakapan.
- **Default aman:** listener baru default ke loopback; fitur berbahaya default mati dan hanya bisa dinyalakan
  dari mesin yang bersangkutan.
- **Kompatibilitas:** perubahan pada protokol, skema database, atau variabel konfigurasi mengikuti
  [API_VERSIONING](docs/policies/API_VERSIONING.md) dan [DEPRECATION](docs/policies/DEPRECATION.md), dan
  wajib memperbarui [docs/upgrading.md](docs/upgrading.md).

## Menjalankan pemeriksaan lokal

```sh
make vet test                                   # Go: hub + protocol
(cd apps/dashboard && go vet . && go test .)    # dashboard
(cd apps/peerconsole && go vet ./... && go test ./...)
(cd packages/openclaw-superlink && npm ci && npx tsc && npm test)
bash scripts/check-version.sh                   # VERSION, package.json, manifest, CHANGELOG sinkron
```

Catatan: di Windows beberapa tes plugin yang bergantung pada path POSIX gagal (5 tes yang sudah dikenal);
di Linux/CI seharusnya lulus semua.

## Review

PR perlu minimal satu persetujuan. Reviewer memeriksa: tes, kompatibilitas mundur, jalur kegagalan
(fail-closed), kebocoran rahasia, dan pembaruan dokumen/CHANGELOG.
