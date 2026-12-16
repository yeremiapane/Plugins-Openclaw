# Arsitektur

Ringkasan. Desain lengkap dan alasan keputusan ada di [docs/design/](design/README.md).

```
agent peer (OpenClaw / Hermes)  --WSS (outbound)-->  Hub (Go)  <--mTLS 1.3--  Dashboard (Go + UI)
   plugin openclaw-superlink                           |
   konsol lokal (127.0.0.1)                        PostgreSQL
```

| Komponen | Lokasi | Peran |
|---|---|---|
| Hub | `apps/hub` | control plane: enrollment dua pihak, relay percakapan, otorisasi fail-closed, audit, kuota, durabilitas |
| Dashboard | `apps/dashboard` | BFF Go + UI React; membaca lewat listener admin Hub (mTLS), menulis dengan tanda tangan terpisah |
| Konsol peer | `apps/peerconsole` | halaman loopback di mesin peer: pairing, saklar kemampuan berbahaya, audit lokal |
| Protokol | `packages/protocol` | skema JSON envelope v1 dan tipe Go bersama |
| Plugin | `packages/openclaw-superlink` | koneksi peer ke Hub, pairing, adapter A2A, CLI `superlink-peer`/`-owner`/`-admin` |
| Deploy/Ops | `deploy/`, `ops/` | compose, runbook, pemasang native, skill dan cron laporan |
| Tes | `tests/` | vektor kontrak (`contract`) dan E2E hitam-kotak (`e2e`) |

## Prinsip

1. **Owner tunggal memulai**; peer hanya menjawab atau meminta klarifikasi dalam giliran aktif.
2. **Pairing dua pihak** dengan fingerprint terverifikasi sebelum peer aktif.
3. **Peer hanya outbound**: tidak perlu IP publik atau port masuk di mesin peer.
4. **Fail-closed & durable**: semua otorisasi dan status pengiriman di PostgreSQL; Hub tidak menjalankan model AI.
5. **Kemampuan berbahaya diputuskan lokal**: skill write dan agent admin hanya aktif bila pemilik mesin peer mengizinkan.
6. **Default aman**: loopback, mTLS wajib di listener admin, rahasia di file berizin 0600 dan tidak pernah dicetak.

## Topologi deployment

| Jalur | Cara | Dokumen |
|---|---|---|
| Docker Compose | `deploy/compose.yaml` (+ profile `dashboard`, edge/ngrok) | [installation §1](installation.md) |
| Native satu perintah | `superlink-admin setup` atau `ops/install/install-hub.*` | [installation §1.5–1.6](installation.md) |
| Peer | `ops/install/install-peer.*` atau plugin manual | [installation §2](installation.md) |
