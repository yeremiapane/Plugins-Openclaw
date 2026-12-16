# Panduan Upgrade

Aturan umum: **cadangkan database → upgrade Hub → upgrade dashboard → upgrade peer**. Hub baru melayani peer lama
dalam satu MAJOR ([API_VERSIONING](policies/API_VERSIONING.md)); peer baru terhadap Hub lama tidak dijamin.

## Prosedur standar

1. Baca bagian versi tujuan di bawah dan [CHANGELOG](../CHANGELOG.md).
2. Cadangkan database ([restore runbook](../deploy/runbooks/restore.md)). **Jangan** `docker compose down -v`.
3. Hub + dashboard:
   - Docker: `cd deploy && docker compose --profile dashboard build hub dashboard && docker compose --profile dashboard up -d hub dashboard`
   - Native: ganti binary (`superlink-admin setup --release-tag vX.Y.Z` pada `--dir` baru, atau unduh binary dan restart layanan).
4. Migrasi database berjalan otomatis saat Hub start; pastikan log `migrations applied` lalu `/readyz` = 200.
5. Peer: pasang tgz baru (`openclaw plugins install … --force`) atau jalankan ulang `install-peer.*`, lalu restart gateway.
6. Verifikasi ([installation §3](installation.md)).

## Rollback

1. Hentikan Hub. 2. Pulihkan cadangan database (migrasi tidak bisa diturunkan). 3. Jalankan artefak versi sebelumnya.
4. Pasang plugin versi sebelumnya bila perlu. Rincian: [rollback runbook](../deploy/runbooks/rollback.md).

## Per versi

### 1.27.x → 1.28.0 (direncanakan)

Tidak ada migrasi database baru. Konfigurasi yang **kini ditolak** bila tidak aman:

| Perubahan | Siapa terdampak | Tindakan |
|---|---|---|
| `HUB_BIND_ADDR` default `127.0.0.1:8080` | Hub native yang mengandalkan default untuk menerima koneksi luar | set `HUB_BIND_ADDR` eksplisit (compose sudah) |
| Listener admin TLS wajib mTLS | Hub dengan `HUB_ADMIN_TLS_*` tanpa `HUB_ADMIN_TLS_CLIENT_CA_FILE` | isi CA klien; buat lewat `dashboard pki <dir>` |
| `DASH_HUB_URL` https wajib sertifikat klien | dashboard tanpa `DASH_HUB_CLIENT_CERT_FILE/KEY_FILE` | isi keduanya |

Instalasi Docker Compose bawaan dan `superlink-admin setup` tidak terdampak. Plugin 1.27.x tetap kompatibel
dengan Hub 1.28 (diharapkan; verifikasi sebelum rilis).

### Sebelum 1.27.0 → 1.27.0

Variabel `OPENCLAW_SUPERLINK_*` → `SUPERLINK_*`. Nama lama masih terbaca; konfigurasi lama tetap jalan. Untuk peer,
pakai `SUPERLINK_PEER_CONFIG_DIR` dan `SUPERLINK_PEER_HUB_URL`. File layanan autostart yang dibuat ulang hanya
menyimpan kunci dalam allowlist.
