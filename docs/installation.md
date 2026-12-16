# Panduan Instalasi untuk Admin

Dokumen ini menjelaskan cara memasang SuperLink: **Hub + dashboard** (kode Go, lewat Docker atau native) dan **plugin** (TypeScript) di mesin agent.

```
agent peer (OpenClaw / Hermes)  --WSS-->  Hub (Go)  <--mTLS 1.3--  Dashboard (Go + UI)
        plugin openclaw-superlink            |
                                          PostgreSQL
```

Detail lanjutan ada di `deploy/runbooks/` (dashboard, admin-listener, restore, rollback, revoke).

## 0. Prasyarat

Ada dua jalur. **Docker tidak wajib**: pilih salah satu.

| Kebutuhan | Jalur Docker | Jalur tanpa Docker (native) |
|---|---|---|
| Docker + Docker Compose v2 | wajib | tidak perlu |
| PostgreSQL 14+ | ikut di compose | wajib (terpasang di mesin, atau URL database yang sudah ada) |
| Node.js >= 22 | membangun plugin | untuk peer dan plugin |
| Go 1.26 | tidak perlu | opsional; tanpa Go, binary diunduh dari Releases |
| ngrok | opsional | opsional |

Jalur native: lihat **bagian 1.5** (admin/Hub) dan **bagian 2.4d** (peer). Keduanya satu perintah.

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

### 1.5 Hub tanpa Docker: satu perintah (Windows/Linux/macOS)
Hub adalah satu binary Go; satu-satunya dependensi adalah PostgreSQL 14+. Pemasang membuat rahasia acak, instance PostgreSQL privat (atau memakai `--pg-url` Anda), `hub.env` (izin hanya pengguna ini), dan mendaftarkan layanan, lalu menunggu `/readyz` 200. Token API owner ditampilkan **sekali** di akhir.

Kunci publik owner didapat dari mesin owner: `superlink-owner whoami`.

Windows (PowerShell, tanpa admin):
```powershell
.\ops\install\install-hub.ps1 -OwnerPublicKey <kunci>
# database sendiri:  -PgUrl "postgres://user:pass@127.0.0.1:5432/superlink?sslmode=disable"
```
Linux/macOS:
```sh
./ops/install/install-hub.sh --owner-public-key <kunci>
# database sendiri:  --pg-url 'postgres://user:pass@127.0.0.1:5432/superlink?sslmode=disable'
```
Data ada di `%LOCALAPPDATA%\SuperLink` (Windows) atau `~/.superlink` (Linux/macOS). Binary: build dari source jika ada Go, atau unduh dari Releases dengan verifikasi `SHA256SUMS` (opsi `-Binary`/`--binary` untuk memakai file sendiri, `-NoService`/`--no-service` untuk tidak memasang layanan). Skrip aman dijalankan ulang: `hub.env` tidak ditimpa.

Status pengujian: Windows (PowerShell, tanpa layanan) dan bash di Git-Bash sudah dicoba sampai `/readyz` 200 dengan PostgreSQL 18. Belum dicoba: autostart (kunci Run HKCU di Windows), systemd, launchd, Linux/macOS asli, dan unduhan dari Releases (belum ada rilis).

`install-hub.*` hanya memasang Hub; dashboard lewat Docker (bagian 1.3) atau lewat `superlink-admin setup` (1.6), yang membuat sertifikat mTLS-nya. Untuk produksi taruh Hub di belakang reverse proxy HTTPS (Hub menolak `HUB_PUBLIC_URL` non-https di luar loopback).

### 1.6 Admin satu perintah: `superlink-admin setup`

Setelah plugin terpasang (`npm i -g` dari tgz rilis), satu perintah menyiapkan Hub + dashboard di mesin ini tanpa Docker:

```bash
superlink-admin setup --pg-url "postgres://USER:PASS@127.0.0.1:5432/superlink" --bin-dir <folder berisi superlink-hub & superlink-dashboard>
```

Yang dilakukan: identitas owner dibuat dan kunci publiknya diisikan otomatis; semua rahasia (token owner, grant secret, kunci tanda tangan) dibuat acak dan ditulis ke file 0600, **tidak pernah dicetak**; PKI mTLS dibuat (`superlink-dashboard pki`) dan **kunci CA dibuang**; Hub, listener admin, dan dashboard hanya di `127.0.0.1`; password dashboard dibaca tanpa echo (atau `SUPERLINK_DASHBOARD_PASSWORD`, atau stdin); dua layanan OS didaftarkan (`--no-service` untuk melewati; opsi `--hub-port/--admin-port/--dash-port`). Menolak berjalan sebagai root dan menolak jika mesin sudah menjadi peer.

**Database:** tanpa `--pg-url`, `setup` membuat PostgreSQL privat di `<dir>/pgdata` (hanya 127.0.0.1, `scram-sha-256`, password acak yang hanya ada di `hub.env`, port `--pg-port`, default 55432) dan mendaftarkannya sebagai layanan bersama Hub. Syaratnya server PostgreSQL 14+ sudah terpasang di mesin (`initdb`, `postgres`, `psql`); `setup` tidak memasang PostgreSQL itu sendiri. Dengan `--pg-url` Anda memakai database yang sudah ada.

Sumber binary (pilih satu): `--bin-dir <folder>`; `--release-tag vX.Y.Z` (unduh rilis GitHub dan **verifikasi `SHA256SUMS`**, tanpa perlu Go); `--ref <tag|commit> [--source-sha256 HASH]` (unduh source lalu `go build`, perlu Go 1.26+; commit 40-hex adalah satu-satunya pilihan yang tidak bisa berubah); atau `--source-dir <checkout>` untuk membangun dari source yang sudah Anda ubah sendiri. `--repo` mengganti repositori.

Belum ada: wizard browser first-run. Pada Windows autostart memakai kunci Run `HKCU` (jalan saat user login, bukan saat boot). Catatan keamanan 1.28: Hub default mendengar di `127.0.0.1`, listener admin wajib mTLS, dan dashboard ber-https wajib sertifikat klien; lihat [upgrading.md](upgrading.md).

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
Di dashboard, buat invite dan masukkan/periksa **URL Hub publik** yang akan dipakai peer. Dashboard menampilkan satu kode `sl1` berisi URL Hub + token undangan (rahasia, sekali pakai, ada masa berlaku, `HUB_INVITE_TTL`) serta perintah siap salin; bagikan kode hanya lewat kanal aman dan jangan simpan di tiket/chat publik.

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
docker exec -u openclaw <container> openclaw superlink join <KODE>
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

### 2.4d Peer tanpa Docker: satu perintah (Windows/Linux/macOS)
Memasang paket, `join`, dan mendaftarkan layanan OS (kunci Run HKCU di Windows / systemd --user / launchd) sekaligus. Butuh Node.js >= 22. Bearer A2A agent lokal dibaca dari variabel lingkungan, bukan argumen, agar tidak masuk riwayat shell.

Windows:
```powershell
$env:SUPERLINK_A2A_BEARER = '<bearer>'
.\ops\install\install-peer.ps1 -Token <undangan> -Hub https://hub.contoh.com -A2aUrl http://127.0.0.1:18789
```
Linux/macOS (tanpa root, prefix npm di `~/.superlink/npm`):
```sh
export SUPERLINK_A2A_BEARER='<bearer>'
./ops/install/install-peer.sh --token <undangan> --hub https://hub.contoh.com --a2a-url http://127.0.0.1:18789
```
Tambahkan `-Package`/`--package <file.tgz|https-url>` untuk memakai paket tertentu (default: rilis GitHub terbaru, diverifikasi `SHA256SUMS`). Setelah itu minta owner menyetujui pairing di dashboard. Jika menjalankan CLI peer secara manual, `superlink-peer join <KODE>` menerima kode dashboard; opsi lama `join --token <TOKEN> --hub <URL_HUB>` tetap didukung. Setelah pairing, set A2A URL dan `SUPERLINK_A2A_BEARER` lokal bila belum tersedia. Status pengujian: skrip lolos pemeriksaan sintaks; belum dijalankan end-to-end (butuh Hub, undangan, dan agent nyata).

### 2.5 Setujui di dashboard
Peer yang baru `join` berstatus menunggu. Admin menyetujuinya di dashboard (Pairing), lalu atur agent yang boleh diekspos dan binding-nya.

### 2.6 Konsol lokal peer

Binary Go `superlink-peerconsole` (ada di arsip rilis dan ikut dibangun bila source dibuild) membuka halaman di `http://localhost:8099` **hanya dari mesin peer itu sendiri**. Kode akses ditampilkan sekali di terminal yang menjalankannya. Isinya: status pairing, dua saklar kemampuan berbahaya (izinkan perubahan skill, izinkan administrasi agent), dan log audit lokal (isi pesan tidak dicatat). Saklar disimpan di `local-policy.json` dalam folder konfigurasi peer dan dibaca peer saat start: nilai `false` selalu menang atas env dan atas Hub; admin jarak jauh tidak bisa mengubahnya. Perubahan berlaku setelah peer restart. Memutus pairing tetap lewat `superlink-peer leave`.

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
