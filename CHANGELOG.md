# Changelog

Semua perubahan penting pada proyek ini dicatat di file ini.

Format mengikuti [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) dan versi mengikuti
[Semantic Versioning](https://semver.org/). Aturan lengkap ada di
[docs/policies/RELEASE_POLICY.md](docs/policies/RELEASE_POLICY.md).

Satu nomor versi berlaku untuk seluruh produk (Hub, dashboard, konsol peer, plugin). Sumber kebenarannya
adalah file [`VERSION`](VERSION); `scripts/check-version.sh` memastikan semua tempat lain sama.

## [Unreleased]

Rencana versi berikutnya: **1.28.0** (lihat catatan kebijakan di RELEASE_POLICY, bagian "Pengetatan keamanan").

### Added
- `LICENSE`, panduan instalasi admin, workflow CI dan Release (GitHub Actions).
- Pemasang native satu perintah untuk Hub dan peer (`ops/install/`).
- `superlink-admin setup`: satu perintah untuk menyiapkan Hub + dashboard tanpa Docker (rahasia acak,
  PKI mTLS, kunci tanda tangan dashboard, layanan OS). Sumber binary: `--bin-dir`, `--release-tag`
  (diverifikasi `SHA256SUMS`), `--ref`, atau `--source-dir`.
- PostgreSQL privat otomatis di `setup` bila `--pg-url` tidak diberikan (hanya 127.0.0.1, `scram-sha-256`,
  password acak). Dibersihkan otomatis bila `setup` gagal di tengah jalan.
- `superlink-peerconsole` (Go): konsol lokal di mesin peer untuk status pairing, saklar kemampuan
  berbahaya (`SKILL_WRITE`, `AGENT_ADMIN`), dan audit lokal. Saklar hanya bisa diubah dari mesin itu.
- Plugin: `local-policy.json` dan `audit.log` di folder konfigurasi peer; nilai `false` selalu menang
  atas env dan atas Hub.
- Dashboard: subcommand `pki <dir>` (CA, sertifikat server, sertifikat klien; kunci CA tidak disimpan) dan
  `DASH_HUB_TOKEN_FILE`.
- Kerangka rilis SRMF: `VERSION`, `CHANGELOG.md`, `CONTRIBUTING.md`, `SECURITY.md`, `SUPPORT.md`,
  kebijakan di `docs/policies/`, template issue/PR, `scripts/check-version.sh`, dan template reusable di
  `templates/srmf/`.

### Changed
- **Hub:** `HUB_BIND_ADDR` default menjadi `127.0.0.1:8080` (sebelumnya semua antarmuka). Deployment yang
  memang perlu menerima koneksi dari luar harus mengaturnya secara eksplisit (compose sudah melakukannya).
- **Hub:** listener admin dengan TLS kini **wajib mTLS**: `HUB_ADMIN_TLS_CLIENT_CA_FILE` harus diisi.
- **Dashboard:** `DASH_HUB_URL` berskema https kini wajib disertai `DASH_HUB_CLIENT_CERT_FILE` dan
  `DASH_HUB_CLIENT_KEY_FILE`.
- Perintah `dashboard hashpw` tidak lagi menampilkan password yang diketik di terminal.
- Dokumentasi ditata ulang: `INSTALL.md` menjadi `docs/installation.md`; dokumen desain ke `docs/design/`.
- `tests/e2e/dist/` tidak lagi di-commit (hasil build; dibuat ulang oleh `npm run build`).

### Fixed
- Windows: `icacls` pada folder konfigurasi tidak lagi mengosongkan ACL file di dalamnya
  (`(OI)(CI)` untuk direktori).
- Windows: launcher layanan tidak lagi mati pada baris stderr pertama (PowerShell 5.1).
- Autostart Windows memakai kunci Run `HKCU` (tanpa hak admin) karena `schtasks /SC ONLOGON` ditolak
  untuk user biasa.
- Wrapper launchd tidak lagi merusak nilai berisi `$` (hash password) karena tidak lagi memakai `source`.
- PostgreSQL privat di Linux: socket unix ditaruh di folder data (default distro tidak bisa ditulis user biasa).

### Security
- Wajib mTLS di listener admin dan sertifikat klien di dashboard (lihat *Changed*).
- Kunci CA dari `dashboard pki` tidak pernah ditulis ke disk.
- Penolakan menjalankan `setup` sebagai root.

## [1.27.0] - 2026-12-15

### Changed
- Variabel lingkungan plugin berganti awalan dari `OPENCLAW_SUPERLINK_*` ke `SUPERLINK_*`. Folder konfigurasi
  dan URL Hub peer menjadi `SUPERLINK_PEER_CONFIG_DIR` dan `SUPERLINK_PEER_HUB_URL` agar tidak bentrok dengan
  sisi owner. Nama lama masih terbaca (kompatibilitas).
- File layanan autostart hanya menyimpan daftar kunci yang diizinkan (allowlist).

### Added
- Vektor kontrak `kinds-acl` dan `liveguard`; skrip `prepack`; lisensi paket mengikuti `LICENSE` repositori.

### Security
- Pengerasan dashboard dan perintah skill (perintah berbahaya hanya untuk admin; sumber install harus
  `https://` atau `npm:`).

[Unreleased]: https://github.com/yeremiapane/Plugins-Openclaw/compare/v1.27.0...HEAD
[1.27.0]: https://github.com/yeremiapane/Plugins-Openclaw/releases/tag/v1.27.0
