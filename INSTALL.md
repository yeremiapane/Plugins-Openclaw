# Panduan Instalasi untuk Admin

Dokumen ini menjelaskan cara memasang SuperLink: **Hub + dashboard** (kode Go, dijalankan lewat Docker) dan **plugin** (TypeScript) di mesin agent.

```
agent peer (OpenClaw / Hermes)  --WSS-->  Hub (Go)  <--mTLS 1.3--  Dashboard (Go + UI)
        plugin openclaw-superlink            |
                                          PostgreSQL
```

Detail lanjutan ada di `deploy/runbooks/` (dashboard, admin-listener, restore, rollback, revoke).

## 0. Prasyarat

| Kebutuhan | Versi | Untuk |
|---|---|---|
| Docker + Docker Compose v2 | terbaru | Hub, PostgreSQL, dashboard, edge |
| Node.js | >= 22 | membangun plugin, menjalankan peer di luar Docker |
| Go | 1.26 | hanya jika membangun/menguji tanpa Docker |
| ngrok (opsional) | akun + domain reserved | membuka Hub ke internet |

## 1. Hub dan dashboard (kode Go)

Ada dua modul Go: `apps/hub` dan `apps/dashboard` (UI React di `apps/dashboard/ui`, hasil build ditanam ke `apps/dashboard/web`). Dockerfile membangun semuanya, jadi **Go tidak perlu terpasang** di server.

### 1.1 Siapkan konfigurasi
```sh
cd deploy
cp .env.example .env
chmod 600 .env          # file ini berisi rahasia, jangan di-commit
```
Isi minimal:
- `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`
- `HUB_OWNER_ID`, `HUB_OWNER_API_TOKEN_SHA256` (`printf '%s' "<token>" | sha256sum`)
- `HUB_OWNER_GRANT_SECRET` (`openssl rand -base64 48`)
- `HUB_OWNER_PUBLIC_KEY` (kunci publik Ed25519 owner, base64url)
- `NGROK_PUBLIC_URL`, `NGROK_AUTHTOKEN`, `NGROK_RESERVED_DOMAIN` bila Hub dibuka lewat ngrok

Jangan memakai nilai `CHANGE_ME`. Token ngrok dan password database adalah rahasia: jangan ditempel ke chat atau tiket.

### 1.2 Jalankan Hub
```sh
docker compose --env-file .env up -d --build
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:18080/readyz   # 200 = siap (port sesuai compose)
```
Migrasi database berjalan otomatis saat Hub start (log: `migrations applied`). Hanya edge yang membuka port 80/443. Hub dan PostgreSQL tetap privat.

### 1.3 Jalankan dashboard (opsional, profile `dashboard`)
1. Buat sertifikat mTLS antara dashboard dan Hub: `bash admin-tls/gen-certs.sh`, lalu ikuti `runbooks/admin-listener.md`.
2. Buat hash password login (jangan menaruh password di riwayat shell bersama):
   ```sh
   docker compose run --rm -T dashboard hashpw
   ```
   Taruh hasilnya di `DASH_PASSWORD_HASH` (tanda `$` harus digandakan menjadi `$$` di `.env`). Nama admin pertama ada di `DASH_ADMIN_USER`.
3. Untuk aksi tulis, buat kunci tanda tangan terpisah: `dashboard genkey <file>`. Kunci publiknya masuk `HUB_DASHBOARD_PUBLIC_KEY`, file kunci privatnya ke `DASH_SIGN_KEY_FILE`.
4. Isi `DASH_HUB_TOKEN` (bearer owner untuk BFF), lalu:
   ```sh
   docker compose --profile dashboard up -d --build dashboard
   ```
5. Dashboard hanya mendengarkan `127.0.0.1:8088`. Akses jarak jauh lewat SSH tunnel:
   `ssh -L 8088:127.0.0.1:8088 <server>`.

Pengguna tambahan dikelola di UI (peran viewer < operator < admin). Operasi skill berbahaya (`install`, `config-raw-put`, `agent-delete`, `ext-act`) hanya untuk admin, dan sumber install skill harus `https://` atau `npm:`.

### 1.4 Build dan tes tanpa Docker (untuk pengembang)
```sh
make build        # go build kedua modul
make test         # go test
make vet
cd apps/dashboard/ui && npm ci && npm run build   # regenerasi apps/dashboard/web
```
Untuk memperbarui Hub atau dashboard yang sudah berjalan:
```sh
cd deploy
docker compose --profile dashboard build hub dashboard
docker compose --profile dashboard up -d hub dashboard
```
Catatan: jika `up -d` mengatakan "Running" padahal kode berubah, jalankan `up -d --force-recreate hub`. Cadangkan database dulu (`runbooks/restore.md`) sebelum update besar. Cara mundur ada di `runbooks/rollback.md`.

### 1.5 Hub tanpa Docker (native, Windows/Linux/macOS)
Hub adalah satu binary Go; satu-satunya dependensi eksternal adalah PostgreSQL 14+ (migrasi berjalan otomatis saat start). Jalur ini sudah dicoba di Windows dengan PostgreSQL 18 native: `/readyz` 200 dan 19 tabel terbentuk. Belum dicoba di macOS/Linux dan belum ada service otomatis.
```sh
# 1. Buat database (sekali)
createdb -h 127.0.0.1 -U <pguser> superlink

# 2. Build binary (Go 1.22+)
cd apps/hub && go build -o superlink-hub ./cmd/superlink-hub
#    atau unduh dari halaman Releases: superlink-hub-<os>-<arch>

# 3. Jalankan. Nilai HUB_OWNER_* sama dengan yang dijelaskan di deploy/.env.example
export DATABASE_URL='postgres://<pguser>:<password>@127.0.0.1:5432/superlink?sslmode=disable'
export HUB_BIND_ADDR=127.0.0.1:8080
export HUB_OWNER_ID=... HUB_OWNER_API_TOKEN_SHA256=... HUB_OWNER_GRANT_SECRET=... HUB_OWNER_PUBLIC_KEY=...
./superlink-hub
```
Di PowerShell pakai `$env:NAMA = "nilai"`. Untuk produksi taruh Hub di belakang reverse proxy HTTPS (Hub menolak `HUB_PUBLIC_URL` non-https di luar loopback), dan jangan simpan nilai rahasia di riwayat shell. Dashboard dibangun dengan `cd apps/dashboard && go build -o superlink-dashboard .` dan dikonfigurasi dengan variabel yang sama seperti di profile `dashboard`.

## 2. Plugin `openclaw-superlink` di mesin agent

Plugin belum dipublikasikan ke registry, jadi dipasang dari file `.tgz`.

### 2.1 Bangun paket (sekali per versi)
```sh
cd packages/openclaw-superlink
# naikkan "version" di package.json jika image/seed lama harus tertimpa
npm ci
npm run build
npm pack            # -> openclaw-superlink-<versi>.tgz
```

### 2.2 Buat undangan
Di dashboard, buat invite. Hasilnya **token undangan** (rahasia, sekali pakai, ada masa berlaku, `HUB_INVITE_TTL`) dan **URL Hub publik**. Kirim token lewat kanal yang aman.

### 2.3 Variabel lingkungan peer
Nama baru memakai awalan `SUPERLINK_`. Nama lama `OPENCLAW_SUPERLINK_*` masih terbaca sebagai cadangan, tapi pakai nama baru untuk instalasi baru.

| Variabel | Fungsi |
|---|---|
| `SUPERLINK_PEER_HUB_URL` | URL Hub (https; http hanya untuk dev lokal) |
| `SUPERLINK_PEER_CONFIG_DIR` | folder identitas peer (kunci, state) |
| `SUPERLINK_A2A_URL` | endpoint A2A agent di mesin itu |
| `SUPERLINK_A2A_BEARER` | bearer A2A agent (rahasia) |
| `SUPERLINK_RUNTIME` | `hermes` untuk Hermes |
| `SUPERLINK_SKILLS_DIR`, `SUPERLINK_CONFIG_FILE` | lokasi skill dan config agent (Hermes) |
| `SUPERLINK_SKILL_WRITE`, `SUPERLINK_AGENT_ADMIN` | izinkan dashboard mengelola skill / agent |

Contoh lengkap: `ops/peer/superlink-peer.env.example`.

> `SUPERLINK_HUB_URL` dan `SUPERLINK_CONFIG_DIR` (tanpa `PEER`) dipakai sisi **owner**. Jangan dipakai untuk peer.

### 2.4a Peer di OpenClaw
```sh
# salin tgz ke container, lalu:
docker cp openclaw-superlink-<versi>.tgz <container>:/tmp/superlink.tgz
MSYS_NO_PATHCONV=1 docker exec -u openclaw <container> openclaw plugins install /tmp/superlink.tgz \
  --force --accept-capabilities --acknowledge-install-policy-warning
# restart gateway agar plugin dimuat, lalu gabung:
docker exec -u openclaw <container> openclaw superlink join --token <TOKEN> --hub <URL_HUB>
```
Selalu pakai `-u openclaw` (menjalankan sebagai root merusak izin konfigurasi). Jika container dibangun dari Dockerfile yang menyalin tgz ke image, ganti tgz di sumber image, naikkan `version`, `docker compose build`, lalu `up -d --force-recreate`, karena `docker cp` saja akan tertimpa saat container dibuat ulang.

### 2.4b Peer di Hermes (Docker)
```sh
cd <folder data hermes>/superlink-peer
npm install --omit=dev /path/openclaw-superlink-<versi>.tgz   # jika folder dimiliki root, jalankan sebagai root
```
Jalankan peer lewat skrip (contoh: `deploy/hermes` + `start-peer.sh`) yang meng-`export` variabel di 2.3 lalu `exec node node_modules/@openclaw/superlink/dist/peer/cli.js run --a2a-url http://127.0.0.1:9900`. Daftarkan sebagai service s6 agar hidup kembali saat container restart.

### 2.4c Peer di server Linux biasa
```sh
sudo ops/peer/install-peer.sh /path/openclaw-superlink-<versi>.tgz
sudo editor /etc/superlink-peer/superlink-peer.env
sudo -u superlink env $(grep -v '^#' /etc/superlink-peer/superlink-peer.env | xargs) \
  node /opt/superlink-peer/node_modules/@openclaw/superlink/dist/peer/cli.js join --token <TOKEN> --hub https://HUB
sudo systemctl enable --now superlink-peer
```

### 2.5 Setujui di dashboard
Peer yang baru `join` berstatus menunggu. Admin menyetujuinya di dashboard (Pairing), lalu atur agent yang boleh diekspos dan binding-nya.

## 3. Verifikasi
- `GET /readyz` pada Hub mengembalikan 200.
- Peer: log menampilkan `connected`. Di OpenClaw: `openclaw superlink status`.
- Peer muncul online di dashboard.
- Kirim satu tugas uji dan pastikan jawabannya kembali.

## 4. Keamanan (ringkas)
- Jangan commit `.env`, `sign.key`, `*.pem`, token undangan atau bearer.
- Port admin Hub (9443) tidak boleh dipublikasikan ke internet.
- Hanya pasang plugin di mesin yang dipercaya: plugin meminta capability yang harus disetujui.
- Cabut akses lewat `deploy/runbooks/revoke.md`.
