# Pemecahan Masalah

Runbook operasional rinci: [deploy/runbooks/](../deploy/runbooks/). Di bawah ini gejala yang sudah pernah terjadi.

## Hub

| Gejala | Penyebab | Solusi |
|---|---|---|
| Hub menolak start: `admin listener requires mutual TLS` | `HUB_ADMIN_TLS_CLIENT_CA_FILE` kosong saat TLS aktif | isi dengan CA klien dari `dashboard pki`, atau pakai `superlink-admin setup` |
| `listen tcp …: address already in use` | port dipakai proses/stack lain (mis. Docker) | ubah `HUB_BIND_ADDR`/`HUB_ADMIN_BIND_ADDR`, atau `setup --hub-port/--admin-port/--dash-port` |
| Hub menolak `HUB_PUBLIC_URL` | non-https di luar loopback | pakai URL https (reverse proxy/edge) |
| Peer di mesin lain tak bisa terhubung ke Hub native | `HUB_BIND_ADDR` default sekarang loopback | set `HUB_BIND_ADDR` ke alamat yang dijangkau dan taruh di belakang proxy HTTPS |
| `/readyz` bukan 200 | database belum siap / migrasi gagal | lihat log `migrations applied`; cek `DATABASE_URL` |
| Setelah `up -d` kode lama masih jalan | compose melaporkan "Running" | `docker compose up -d --force-recreate hub` |

## Dashboard

| Gejala | Solusi |
|---|---|
| `startup refused: DASH_PASSWORD_HASH invalid` | di `.env` Docker gandakan `$` → `$$`; pada file env yang di-*source* shell, jangan di-source (nilai berisi `$`) |
| Dashboard menolak start dengan https Hub | `DASH_HUB_CLIENT_CERT_FILE`/`KEY_FILE` wajib (mTLS) |
| Login 403/Origin | akses lewat Host yang ada di `DASH_ALLOWED_HOSTS`; remote lewat SSH tunnel |

## `superlink-admin setup`

| Gejala | Solusi |
|---|---|
| `already set up (hub.env exists)` | pakai `--dir` lain atau hapus folder lama; `setup` tidak menimpa |
| `PostgreSQL 14+ server tools … were not found` | pasang server PostgreSQL (`initdb`, `postgres`, `psql`) atau berikan `--pg-url` |
| `the private PostgreSQL did not start within 60s` | baca `<dir>/postgres.log`; periksa `--pg-port` bentrok |
| Gagal di tengah jalan | database privat dihentikan otomatis; hapus `<dir>/pgdata` dan ulangi |
| `refusing to run as root` | jalankan sebagai user biasa |
| Windows: layanan tidak jalan setelah login | autostart memakai kunci Run `HKCU`; periksa `reg query HKCU\Software\Microsoft\Windows\CurrentVersion\Run` dan log di `<dir>/*.log` |

## Peer / plugin

| Gejala | Solusi |
|---|---|
| Container OpenClaw: konfigurasi rusak izinnya | selalu `docker exec -u openclaw` (jangan root); di Git-Bash pakai `MSYS_NO_PATHCONV=1` |
| Plugin tak termuat | restart gateway setelah `openclaw plugins install … --accept-capabilities` |
| `docker cp` tgz hilang setelah container dibuat ulang | ganti tgz di sumber image, naikkan versi, rebuild |
| Peer tak muncul online | cek `SUPERLINK_PEER_HUB_URL`, `openclaw superlink status` (OpenClaw), dan persetujuan pairing di dashboard |
| Perubahan di konsol peer tak berlaku | saklar berlaku **setelah peer restart** |
| Windows: tes plugin gagal soal path | 5 tes dikenal bergantung path POSIX; lulus di Linux/CI |

## Mengumpulkan informasi untuk laporan

Versi (`VERSION`), jalur instalasi, OS, log yang sudah dibersihkan dari token/bearer/nomor telepon. Lihat [SUPPORT.md](../SUPPORT.md).
