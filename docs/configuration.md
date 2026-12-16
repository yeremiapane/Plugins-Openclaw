# Konfigurasi

Semua konfigurasi lewat **variabel lingkungan**; tidak ada nilai rahasia yang di-hardcode. Daftar lengkap dan
default Hub ada di `apps/hub/internal/config/config.go` dan contoh bernilai di `deploy/.env.example`.
Tabel di bawah memuat yang paling sering diubah.

> **Rahasia** (ditandai 🔒) jangan masuk Git, chat, atau tiket. File env harus berizin hanya pemilik (`chmod 600`).
> Perubahan yang membuat konfigurasi lama gagal dicatat di [upgrading.md](upgrading.md).

## Hub (`apps/hub`)

| Variabel | Default | Fungsi |
|---|---|---|
| `DATABASE_URL` 🔒 | — (wajib) | koneksi PostgreSQL 14+ |
| `HUB_BIND_ADDR` | `127.0.0.1:8080` | alamat listener publik (peer WSS + REST). **Loopback secara default**; ubah eksplisit bila perlu |
| `HUB_PUBLIC_URL` | `http://localhost:8080` | URL yang dipakai peer. Di luar loopback **wajib https** |
| `HUB_OWNER_ID` | — (wajib) | ID owner tunggal |
| `HUB_OWNER_API_TOKEN_SHA256` 🔒 | — (wajib) | SHA-256 token API owner (token aslinya tidak disimpan di Hub) |
| `HUB_OWNER_GRANT_SECRET` 🔒 | — (wajib) | rahasia HMAC untuk grant enrollment (`openssl rand -base64 48`) |
| `HUB_OWNER_PUBLIC_KEY` | — (wajib) | kunci publik Ed25519 owner (base64url); dari `superlink-owner whoami` |
| `HUB_INVITE_TTL` | `10m` | masa berlaku undangan |
| `HUB_PAIRING_TTL` | `30m` | masa berlaku pairing yang belum disetujui |
| `HUB_TURN_TIMEOUT` | `20m` | batas satu giliran percakapan |
| `HUB_PEER_QPS` | `5` | batas laju per peer (ada juga `HUB_PEER_BURST`, `HUB_PEER_DAILY_REQUEST_CAP`, `HUB_PEER_MAX_CONCURRENT_TURNS`) |
| `HUB_WSS_MAX_CONNECTIONS` | `1024` | koneksi WSS maksimum (ada juga `HUB_WSS_MAX_CONN_PER_IP`, `HUB_WSS_ACCEPT_QPS`) |
| `HUB_BINDINGS_STRICT` | `true` | agent hanya bisa dijangkau lewat binding eksplisit |
| `HUB_SKILL_WRITE` | `true` | dashboard boleh mengantre perintah tulis skill (peer tetap bisa memveto, lihat di bawah) |
| `HUB_LOG_LEVEL` / `HUB_LOG_FORMAT` | `info` / `json` | log; rahasia di-redaksi |
| `HUB_METRICS_ENABLED` | `true` | endpoint metrik; `HUB_METRICS_TOKEN` 🔒 melindunginya, `HUB_METRICS_PUBLIC` membukanya |

### Listener admin (untuk dashboard)

| Variabel | Default | Fungsi |
|---|---|---|
| `HUB_ADMIN_BIND_ADDR` | kosong (nonaktif) | alamat listener admin; jangan dipublikasikan ke internet |
| `HUB_ADMIN_TLS_CERT_FILE`, `HUB_ADMIN_TLS_KEY_FILE` | — | sertifikat server listener admin |
| `HUB_ADMIN_TLS_CLIENT_CA_FILE` | — | CA penanda tangan sertifikat klien dashboard. **Wajib bila TLS aktif (mTLS)** |
| `HUB_ADMIN_ALLOWED_CIDRS` | loopback + jaringan privat | sumber yang boleh terhubung |
| `HUB_DASHBOARD_PUBLIC_KEY` | — | kunci publik Ed25519 untuk aksi tulis dashboard; butuh `HUB_PUBLIC_OWNER_ROUTES=true` dan listener admin |
| `HUB_ADMIN_ALLOW_PLAINTEXT` | `false` | hanya untuk pengembangan di loopback |

## Dashboard (`apps/dashboard`)

| Variabel | Default | Fungsi |
|---|---|---|
| `DASH_BIND_ADDR` | `127.0.0.1:8088` | non-loopback mewajibkan TLS (`DASH_TLS_CERT_FILE`/`DASH_TLS_KEY_FILE`) |
| `DASH_HUB_URL` | — (wajib) | URL listener admin Hub. Bila https: wajib sertifikat klien |
| `DASH_HUB_CA_FILE` | — | CA untuk memverifikasi Hub |
| `DASH_HUB_CLIENT_CERT_FILE`, `DASH_HUB_CLIENT_KEY_FILE` 🔒 | — | sertifikat klien mTLS (dari `dashboard pki`) |
| `DASH_HUB_TOKEN` 🔒 atau `DASH_HUB_TOKEN_FILE` | — | bearer owner untuk BFF; **file lebih aman** daripada env |
| `DASH_SIGN_KEY_FILE` 🔒 | — | kunci tanda tangan aksi tulis (`dashboard genkey <file>`) |
| `DASH_PASSWORD_HASH` / `DASH_ADMIN_USER` | — | login admin pertama (`dashboard hashpw`). Di `.env` Docker gandakan `$` menjadi `$$` |
| `DASH_USERS_FILE` | — | pengguna tambahan (peran viewer < operator < admin) |
| `DASH_ALLOWED_HOSTS` | — | daftar Host yang diterima (anti DNS rebinding) |
| `DASH_SESSION_TTL`, `DASH_IDLE_TTL`, `DASH_LOCKOUT`, `DASH_MAX_FAILURES` | lihat `config.go` | sesi dan penguncian login |

Subcommand: `dashboard hashpw` (membaca password tanpa echo), `dashboard genkey <file>`, `dashboard pki <dir>`.

## Peer / plugin

Nama baru berawalan `SUPERLINK_`; `OPENCLAW_SUPERLINK_*` masih terbaca ([DEPRECATION](policies/DEPRECATION.md)).

| Variabel | Fungsi |
|---|---|
| `SUPERLINK_PEER_HUB_URL` | URL Hub (https; http hanya dev lokal) |
| `SUPERLINK_PEER_CONFIG_DIR` | folder identitas peer. Default `~/.openclaw/superlink` |
| `SUPERLINK_A2A_URL`, `SUPERLINK_A2A_BEARER` 🔒 | endpoint dan bearer A2A agent lokal |
| `SUPERLINK_RUNTIME` | `hermes` untuk Hermes |
| `SUPERLINK_SKILLS_DIR`, `SUPERLINK_CONFIG_FILE` | lokasi skill dan config agent (Hermes) |
| `SUPERLINK_SKILL_WRITE` | `0` memveto, `1` selalu mengizinkan, lainnya mengikuti Hub |
| `SUPERLINK_AGENT_ADMIN` | `1` diperlukan agar dashboard dapat mengelola profil agent Hermes |

`SUPERLINK_HUB_URL` dan `SUPERLINK_CONFIG_DIR` (tanpa `PEER`) dipakai sisi **owner**; jangan dipakai di peer.

### Kebijakan lokal peer (`local-policy.json`)

Di folder konfigurasi peer. Hanya bisa diubah dari mesin itu (lewat `superlink-peerconsole` atau mengedit file).
`{"skillWrite": false, "agentAdmin": true}`: `false` **selalu menang** atas env dan Hub; `true` hanya mengisi
variabel yang belum diatur. Berlaku setelah peer restart. Audit lokal ada di `audit.log` (tanpa isi pesan).

## Konsol peer (`superlink-peerconsole`)

| Variabel | Default | Fungsi |
|---|---|---|
| `PEERCONSOLE_BIND_ADDR` | `127.0.0.1:8099` | harus loopback; selain itu proses menolak start |
| `SUPERLINK_PEER_CONFIG_DIR` | `~/.openclaw/superlink` | folder konfigurasi peer yang dikelola |

## File yang dibuat `superlink-admin setup` (di `--dir`, default `~/.superlink-admin`)

`hub.env`, `dashboard.env`, `owner.key`, `owner-token` (hanya hash-nya yang ada di `hub.env`), `dash-sign.key`,
`pki/` (tanpa kunci CA), `bin/`, dan `pgdata/` bila PostgreSQL privat dibuat. Semua berizin hanya pemilik.
