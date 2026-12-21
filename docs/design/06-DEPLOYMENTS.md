# 06 — Deployment, Ngrok, Installer & Operations

**Status (desain asli):** Deployment blueprint (belum dapat langsung dijalankan hingga kode Go Hub dan plugin dibangun).  
**Target:** Ubuntu/Linux + Docker Compose untuk Hub; OpenClaw di host/container pada Computer A/B/C/…; ngrok dengan **hostname tetap** mengekspos **Hub saja**; paired approval manusia A+B wajib.

> **Status implementasi (diperbarui 2026-12-16):** dokumen ini adalah **desain asli** dan dipertahankan sebagai catatan keputusan. Sistemnya sudah dibangun (Hub Go, dashboard, konsol peer, plugin TypeScript, migrasi 0001–0025). Untuk keadaan terkini baca [installation](../installation.md), [configuration](../configuration.md), [architecture](../architecture.md), [upgrading](../upgrading.md) dan [CHANGELOG](../../CHANGELOG.md). Perintah di sini sebagian **sudah berlaku**; format `/superlink invite|approve|…` dan `approve-local` **tidak ada** (lihat [commands](../commands.md)); jalur terbaru (Docker Compose, native satu perintah `superlink-admin setup`, `install-hub.*`/`install-peer.*`) ada di [installation](../installation.md). Plugin dipasang dari `.tgz`, bukan dari npm.

## 1. Topologi deployment

```mermaid
flowchart LR
  User[Super-User] --> OA[OpenClaw A]
  OA -->|HTTPS/WSS| NK[ngrok public endpoint]
  PB[OpenClaw B + SuperLink Plugin] -->|Outbound WSS| NK
  PC[OpenClaw C + SuperLink Plugin] -->|Outbound WSS| NK
  PN[OpenClaw N + SuperLink Plugin] -->|Outbound WSS| NK
  NK --> H[Go Hub :8080, Docker network]
  H --> DB[(PostgreSQL private network)]
  H -.optional .-> RD[(Redis private network)]
  PB --> NB[Local native reader agent]
  PC --> NC[Local native reader agent]
```

**Wajib:** tidak ada inbound public untuk Gateway OpenClaw B, OpenClaw A admin UI, PostgreSQL, Redis, Python knowledge adapter. Ngrok hanya forward HTTP/WS (di-upgrade ke WSS di public endpoint) ke Go Hub.

## 2. Prasyarat

- Linux host dengan Docker Engine + Docker Compose plugin dan storage persisten.
- ngrok account + authtoken, **assigned static dev domain (pilot) atau reserved/custom domain sesuai plan**, URL/domain HTTPS yang digunakan untuk Hub; jangan membuat undangan dari URL acak.
- OpenClaw A/B dapat menjalankan plugin yang kompatibel dengan versi Gateway setempat; untuk plugin TypeScript gunakan tooling/build sesuai SDK.
- Model provider pada B sudah tersedia, operator B memahami konsekuensi biaya inferensi, dan native reader agent terbukti hanya bisa mengakses sumber yang diizinkan.
- PostgreSQL credentials disimpan di secret manager atau `.env` lokal yang tidak di-commit.
- Pastikan kebijakan Egress dapat mengakses domain ngrok `443/tcp`; inbound di B tetap deny.
- Jika memakai Docker OpenClaw, tentukan **volume state/config/plugin identity persisten** dan UID yang benar. Jangan menyimpan key di layer image.

## 3. Layout deployment (usulan)

```text
deploy/
├── compose.yaml
├── .env.example
├── .env                  # SECRET, jangan git add
├── Caddyfile             # optional bila ada reverse proxy internal
└── backups/              # privileged backup target, restricted access
```

## 4. Docker Compose baseline

Contoh ini adalah **template arsitektur**, bukan stack siap pakai: `../apps/hub/Dockerfile` dan command Go Hub belum ada sebelum implementasi Fase 1. `NGROK_PUBLIC_URL` juga harus diisi dari URL/domain publik yang benar.

```yaml
# deploy/compose.yaml (TEMPLATE)
services:
  hub:
    build:
      context: ../apps/hub
      dockerfile: Dockerfile
    restart: unless-stopped
    environment:
      HUB_BIND_ADDR: 0.0.0.0:8080
      HUB_PUBLIC_URL: ${NGROK_PUBLIC_URL:?set public https URL}
      DATABASE_URL: postgres://${POSTGRES_USER}:${POSTGRES_PASSWORD}@postgres:5432/${POSTGRES_DB}?sslmode=disable
      HUB_LOG_LEVEL: info
    ports:
      - "127.0.0.1:8080:8080"  # hanya inspeksi lokal host
    depends_on:
      postgres:
        condition: service_healthy
    networks: [superlink_internal]

  postgres:
    image: postgres:17-alpine
    restart: unless-stopped
    environment:
      POSTGRES_USER: ${POSTGRES_USER:?required}
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:?required}
      POSTGRES_DB: ${POSTGRES_DB:-superlink}
    volumes:
      - superlink_pgdata:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U $$POSTGRES_USER -d $$POSTGRES_DB"]
      interval: 10s
      timeout: 3s
      retries: 5
    networks: [superlink_internal]

  ngrok:
    image: ngrok/ngrok:latest
    restart: unless-stopped
    environment:
      NGROK_AUTHTOKEN: ${NGROK_AUTHTOKEN:?required}
    command: ["http", "hub:8080"]
    depends_on: [hub]
    networks: [superlink_internal]

networks:
  superlink_internal:
    driver: bridge

volumes:
  superlink_pgdata:
```

### Contoh `.env.example`

```dotenv
POSTGRES_USER=superlink
POSTGRES_PASSWORD=CHANGE_ME_LONG_RANDOM_SECRET
POSTGRES_DB=superlink
NGROK_AUTHTOKEN=SET_SECRET_FROM_NGROK_ACCOUNT
NGROK_PUBLIC_URL=https://<reserved-or-current-domain>.ngrok.app
```

**Catatan produksi:**

- Jangan commit `.env`, `.pem`, Ed25519 private keys, DB dumps, atau invitation URL.
- `sslmode=disable` pada contoh DB **hanya untuk koneksi jaringan Docker internal terisolasi**; untuk DB eksternal aktifkan TLS.
- Pin image dan hash versi produksi (bukan `latest`); gunakan Docker secrets saat memungkinkan.
- Beri Hub non-root UID, filesystem read-only bila memungkinkan, request/body limits, connection quotas dan `read_only`/cap drop setelah diuji.
- Jangan menyediakan `POSTGRES` port publik. Backup terenkripsi dan backup restoration test wajib.
- `.env` contoh menggunakan hostname ngrok yang perlu disinkronkan dengan URL tunnel nyata. Untuk domain tetap, gunakan fitur domain/reservation yang tersedia di akun Anda, lalu konfigurasikan endpoint itu pada agent ngrok sesuai ketentuan paket.

## 5. Menjalankan Hub dan ngrok

```bash
cd deploy
cp .env.example .env
# Isi secret nyata dan NGROK_PUBLIC_URL, jangan masukkan token ke git.
chmod 600 .env

docker compose --env-file .env up -d --build
docker compose ps
docker compose logs --tail=100 hub ngrok
curl -fsS http://127.0.0.1:8080/healthz
```

**Belum dapat dijalankan sekarang:** perintah di atas berlaku **sesudah** Go Hub, Dockerfile, migration dan endpoint `healthz` diimplementasikan. Untuk uji ngrok sendiri sebelum Hub dibangun, operator dapat menjalankan `ngrok http <local-port>` terhadap HTTP test server lokal dengan autentikasi sendiri.

Gunakan `https://<ngrok-domain>` sebagai `HUB_PUBLIC_URL` untuk invite/status; plugin B mengubah skema tersebut ke `wss://<ngrok-domain>/v1/peer/connect` untuk WSS. Hindari hard-code tunnel host di source code.

**Kebijakan ingress:** HTTPS/WSS saja, rate limit, signed peer challenge/short token dari Hub, size caps. Jangan bergantung pada URL ngrok yang susah ditebak sebagai autentikasi. Bila memakai traffic policy ngrok, jangan memasang OAuth browser challenge secara global pada endpoint WSS agent yang tidak bisa login interaktif; gunakan policy khusus path dan auth protokol.

## 6. Deploy OpenClaw Super-User A

### Sebelum plugin tersedia

- Pastikan A dapat menerima pesan dari owner lewat channel native yang sudah digunakan.
- Inventaris identity owner yang benar-benar diberi `senderIsOwner` oleh runtime; uji non-owner tidak mendapat akses ke tools.
- Pastikan A dapat mengakses Hub publik melalui HTTPS; simpan credential owner-plugin di state OpenClaw yang persisten.

### Setelah plugin `superlink` dipublikasikan

```bash
# TARGET PERINTAH SETELAH PACKAGE DIBUAT
openclaw plugins install npm:@your-org/openclaw-superlink@<PINNED_VERSION>
openclaw plugins inspect superlink --runtime --json
openclaw superlink status
```

Fitur rencana pada A: **owner command** `/superlink invite|approve|reject|revoke`, peer list, dan `superlink_ask` (tool **hanya jika** owner-scoped context terbukti; fallback owner command). API authorization Hub tidak hanya tergantung visibility tool A; setiap inisiasi membutuhkan owner-origin grant.

### Bila OpenClaw berjalan dalam Docker

Jalankan perintah OpenClaw di dalam **service/container yang memang memegang state Gateway/plugin**, menggunakan user yang benar. Pola (sesuaikan nama service):

```bash
docker compose exec -u <openclaw-uid>:<openclaw-gid> <openclaw-service> \
  openclaw plugins inspect superlink --runtime --json
```

Jangan menggunakan `sudo` di dalam container minimal yang memang tidak memasangnya; untuk instal plugin, pastikan volume dan pemilik file plugin writable oleh UID servis. Hindari mengedit secret langsung tanpa backup.

## 7. Daftar OpenClaw eksternal B/C/D...

### Langkah operator B (target UX)

1. Super-User membuat invitation link single-use dengan TTL, misalnya `https://<ngrok-host>/join/<token>`.
2. Pengguna B memeriksa identitas penyelenggara dan sumber paket plugin; konfirmasi bahwa perangkatnya akan mengekspor jawaban dari approved knowledge saja.
3. Pengguna B menjalankan installer resmi/version-pinned (atau install package native terlebih dahulu):

```bash
# MASIH PERINTAH YANG AKAN KITA IMPLEMENTASIKAN
openclaw plugins install npm:@your-org/openclaw-superlink@<PINNED_VERSION>
openclaw superlink join 'https://<ngrok-host>/join/<single-use-token>'
openclaw superlink status
```

4. Plugin B memvalidasi hostname, key/fingerprint identitas A dan pembuktian melalui kanal kedua, membuat keypair serta melakukan redeem **PENDING**. Operator B menyetujui dengan credential lokalnya dan tanda tangan key B.
5. Super-User A menerima fingerprint B, memvalidasinya lewat kanal tepercaya berbeda, lalu menjalankan command owner-gated untuk persetujuan akhir.
6. **Baru setelah kedua persetujuan valid** Hub menerbitkan scoped credential, mengubah status `ACTIVE` dan mengizinkan koneksi WSS. Sebelum tahap ini semua percakapan A2A ditolak.
7. Credential peer disimpan dalam volume persisten untuk auto-reconnect setelah restart.

**Penting:** invite URL hanya memulai pairing, tidak otomatis mengaktifkan mesin; URL tetap dapat berisi token rahasia. Jangan kirim dalam logs publik, query analytics, referrer, screenshot, issue tracker. Idealnya redemption memakai POST, short token, dan halaman join menghindari third-party scripts; opsi lebih aman adalah invitation code yang ditebus langsung via CLI tanpa membuka browser eksternal.

### Target bootstrap yang lebih singkat (opsional)

Kemudian kita dapat membuat *trusted bootstrap command* yang memeriksa versi OpenClaw, menginstal plugin pin, memverifikasi checksum dan melakukan join. Jangan mengklaim cukup **klik tautan untuk menginstal plugin otomatis** tanpa persetujuan operator; link membuka instruksi unduhan, sedangkan instalasi dijalankan eksplisit.

### Penyimpanan identity

- `peer_id` dan private key hanya di storage OpenClaw milik B, berpermission ketat.
- Simpan di volume persistent per instance; jangan upload ke Hub/gunakan credential A.
- Jika B kehilangan key: owner revoke peer lama, kirim undangan baru (jangan restore key dari log).
- Jika B pindah mesin: prosedur export encrypted credentials hanya bila disetujui; default re-enroll dengan key baru.

## 8. Konfigurasi native read-only agent B

**Ground-truthed dan diverifikasi live** terhadap image `2026.11.1` di `deploy/openclaw-hosts`
(lihat memory `superlink-reader-sandbox-groundtruth` untuk detail diagnosis lengkap). Pertahankan
`superlink-reader` terpisah dari agent personal B.

```json5
{
  agents: {
    entries: {
      "superlink-reader": {
        workspace: "/home/node/.openclaw/superlink-knowledge",
        sandbox: {
          mode: "off",        // lihat catatan di bawah — bukan "all"
          scope: "agent",
          workspaceAccess: "ro"
        },
        tools: {
          profile: "minimal",
          alsoAllow: ["read", "memory_search", "memory_get"],
          deny: [
            "group:runtime", "write", "edit", "apply_patch",
            "group:messaging", "sessions_send", "sessions_spawn",
            "agents_list", "gateway", "web_search", "web_fetch",
            "x_search", "browser", "nodes", "plugins"
          ],
          agentToAgent: { send: [] }
        }
      }
    }
  }
}
```

**Kenapa `sandbox.mode: "off"`, bukan `"all"`:** backend sandbox Docker butuh direktori state
Gateway sendiri berupa host bind mount asli (bukan named volume) agar bisa resolve path host untuk
sibling sandbox container. Di host Windows + Docker Desktop, bind mount path Windows literal
kehilangan ownership Unix asli (semua file tampil `root:root` walau sudah `chown`), yang
mematahkan pengecekan startup OpenClaw yang berbeda dan lebih fundamental ("State ownership
directory must be a user-owned real directory") — Gateway crash-loop. Ini keterbatasan platform
Windows/Docker Desktop, bukan kesalahan konfigurasi (kemungkinan berjalan normal di host Linux
asli — belum diverifikasi). Containment karena itu bertumpu sepenuhnya pada layer
`tools.profile/alsoAllow/deny` — **diverifikasi live**: permintaan baca berhasil lewat tool
`read`; permintaan tulis file atau jalankan shell command sama sekali tidak memicu tool call
(tool tidak tersedia di daftar tool agent), dikonfirmasi tidak ada file baru di workspace setelah
percobaan. Dokumentasikan trade-off ini secara eksplisit pada deployment produksi nyata — jika
isolasi level-OS tetap diinginkan, pertimbangkan backend sandbox non-Docker (Podman/SSH/dsb.) atau
relokasi state dir ke filesystem WSL2 Docker Desktop sendiri (belum dieksplorasi).

**Perhatikan:** `workspaceAccess: ro` melindungi agent workspace dalam sandbox, tetapi bukan izin membaca data pribadi otomatis — ini tidak relevan saat `sandbox.mode: "off"` (tidak ada sandbox container sama sekali; `tools.deny` adalah satu-satunya gate). Pastikan root workspace merupakan direktori pengetahuan **yang telah dikurasi**; gunakan bind mount read-only untuk external folder yang telah disetujui, bukan root host. Jalankan audit sandbox & tool policy pada konfigurasi nyata, termasuk `openclaw sandbox explain --agent superlink-reader --json` untuk melihat policy efektif.

Lihat: [OpenClaw sandbox workspace access](https://docs.openclaw.ai/gateway/sandboxing/workspace-access) dan [tool permissions](https://docs.openclaw.ai/gateway/security/tool-permissions).

## 9. Session dan data setelah restart

| Komponen | Persisten? | Perlakuan |
|---|---|---|
| Hub PostgreSQL `conversations/messages/deliveries` | Ya | DB volume & backup |
| Native OpenClaw session B | Sesuai penyimpanan native B | Preserve Gateway state volume & test restart |
| Native A2A task store | **Tidak** (in-memory saat ini) | Jangan jadikan sumber status permanen |
| Peer Ed25519 key | Ya jika volume persistent | Keamanan file + restore strategy |
| WSS socket | Tidak | Reconnect + peer auth baru |
| Redis presence | Tidak perlu | Rebuild dari active connections |
| ngrok tunnel socket | Tidak | Agent reconnect; stable hostname untuk peers |

### Retry dan recovery

- Hub menulis pending outbound message ke PostgreSQL **sebelum** dispatch.
- Peer mengirim ACK setelah penyimpanan lokal/idempotent acceptance, bukan sebelum menerima.
- `messageId` yang sama tidak menyebabkan agent native dieksekusi ulang jika telah diproses (peer-side durable inbox atau dedupe token, bukan hanya RAM).
- Timeout native A2A `GetTask`/`SendMessage` diperlakukan terpisah dari Hub delivery state.
- Setelah crash B, transcript session mungkin tersedia tetapi native A2A task cache hilang; Hub memakai summary/re-hydration terotorisasi untuk sesi yang belum dapat dipulihkan.
- Jangan mengirim pesan conversation yang telah `CLOSED`/`EXPIRED` setelah reconnect.

## 10. Runbook operasional

### Peer offline

1. `GET /v1/peers`/metrics: lihat last-seen dan queue size.
2. Periksa logs plugin B (tanpa mencetak credential), DNS/TLS/443 egress.
3. Periksa Hub WSS upgrade/auth, TTL credential, revoke status.
4. Resume otomatis dengan backoff; jangan paksa create invite baru.

### Tunnel ngrok berganti alamat

1. Pastikan URL publik saat ini dan health endpoint aman.
2. Jika hostname berubah, invite lama mungkin menunjuk URL invalid: buat invite baru.
3. Untuk registered peers, pakai reserved domain atau distribusi konfigurasi ulang melalui kanal yang telah diverifikasi; **jangan** menganggap peer bisa menemukan host baru secara ajaib.
4. Monitor TLS/WSS handshake dan reconnect loop.

### Database unavailable

1. Hub fail closed untuk otorisasi baru; jangan fallback ACL dari RAM.
2. Queue/turn state yang bergantung DB tidak boleh diproses seolah durable.
3. Restore DB dari backup terverifikasi dan jalankan migration kompatibel.
4. Setelah pulih, reconcile delivery outbox secara idempotent.

### Revoke compromised peer

1. Owner pilih `peer_id` definitif; Hub ubah status `REVOKED` (transaksi).
2. Terminasi WSS aktif dan invalidasi token (atau deny berdasarkan revoked DB record).
3. Audit & inspeksi data yang sempat diakses, rotasi secret terkait jika relevan.
4. Jika diperlukan, enroll ulang lewat fresh keypair & invite.

### Upgrade plugin

1. Pin versi, catat minimum compatible OpenClaw/Plugin API.
2. Test di B canary; tidak perlu migrasi seluruh peer sekaligus.
3. Jalankan `openclaw plugins inspect ... --runtime` dan test Q&A.
4. Jika error, rollback plugin/version + pertahankan data schema backwards-compatible.

## 11. Monitoring, privacy, dan backup

- **Log:** event IDs, hashed peer IDs, auth reason, WSS close codes, DB query errors (non-sensitive). Redact raw invite/token/key/message contents berdasarkan kebijakan privasi.
- **Metrics:** peer online, connect failures, unacked messages, task wait, timeouts, clarification backlog, DB pool, storage utilization.
- **Alerts:** Hub unreachable, DB unhealthy, ngrok disconnect, repeated `AUTH_DENIED`, queue age over target.
- **Backup:** dump/physical PostgreSQL yang terenkripsi; uji restore; backup OpenClaw native session states di mesin yang relevan bila diizinkan.
- **Retention:** tetapkan misal metadata audit 90 hari dan message content 30 hari sebagai kebijakan **usulan** yang dapat disesuaikan sebelum rilis; implement right-to-delete jika diperlukan.

## 12. Checklist deployment

### Staging

- [ ] Migrations berhasil dan Hub `/readyz` sehat.
- [ ] Ngrok hanya merutekan ke Hub; Gateway dan DB tidak terekspos.
- [ ] WSS auth dan URL HTTPS publik valid.
- [ ] A owner tool bekerja; non-owner benar-benar tertolak.
- [ ] B native reader read-only, approved knowledge, prompt injection tests.
- [ ] Invite join/revoke, 2 peer concurrent clarification, restart recovery terbukti.
- [ ] 5 peer native/simulated aktif dan 20 peers simulated load test.

### Production / extended pilot

- [ ] Domain publik stabil, ingress policy disetujui.
- [ ] Image diganti pinned version/digest; secrets tidak berada di repo/log.
- [ ] Retention/data-sharing policy disetujui masing-masing peer owner.
- [ ] Postgres backup + restore rehearsal; monitoring dan alert aktif.
- [ ] Test fault injection dan keamanan P0 lulus.
- [ ] Runbooks revocation, plugin upgrade, ngrok outage, incident response siap.

## 13. Referensi resmi

- [ngrok Docker](https://ngrok.com/download/docker)
- [ngrok Linux](https://ngrok.com/download/linux)
- [OpenClaw A2A (term. tasks not durable)](https://docs.openclaw.ai/channels/a2a)
- [OpenClaw plugins installation](https://docs.openclaw.ai/cli/plugins/install)
- [OpenClaw Plugin SDK infrastructure](https://docs.openclaw.ai/plugins/sdk-overview/infrastructure)
- [OpenClaw agent/tool permissions](https://docs.openclaw.ai/gateway/security/tool-permissions)

---

**Seluruh file adalah dokumentasi dan rencana implementasi.** Package `@your-org/openclaw-superlink`, executable Go Hub, `/v1/*` API, migration dan Dockerfile masih akan dibangun pada fase implementasi. Gunakan [05-TESTING.md](05-TESTING.md) sebagai acceptance gate sebelum menganggap sistem siap deploy.

## 14. Revisi deployment v0.2 — native-first + verifikasi dua pihak

### 14.1 Prasyarat wajib sebelum aktivasi

1. Inventaris versi `openclaw --version` **di A dan B**; verifikasi channel A2A (`SendMessage`, `GetTask`, `contextId`) dan plugin SDK/tool/command contracts pada versi tersebut.
2. Gateway A dan B tetap independen. Jangan menjalankan `openclaw connect <join-url> --session-host` untuk peer eksternal; native node pairing menghubungkan host ke **satu Gateway**, tidak melakukan mutual A2A pairing untuk independent Gateways.
3. Jalankan Go Hub, PostgreSQL dan ngrok. Hub saja dipublikasi; private A2A endpoint pada peer diakses plugin setempat via localhost/Unix socket bila didukung dan tidak boleh dibuka ke internet.
4. Tetapkan **hostname tetap**, gunakan domain yang dimiliki akun ngrok (dev domain pilot) dan pastikan `NGROK_DOMAIN` tidak berubah ketika tunnel restart. Periksa bandwidth/request/concurrent endpoint limits dari paket aktif sebelum menghubungkan banyak peer.
5. Set `commands.ownerAllowFrom` secara eksplisit pada A dan aktifkan pengecekan owner di channel command yang dipakai; plugin harus memanggil host owner-current guard pada aksi `/superlink invite`, `/superlink approve`, `/superlink revoke`. Jangan tampilkan link invitiation di public/group.
6. Set reader agent pada B dengan source read-only yang disetujui pemilik B; uji bahwa native A2A authenticated caller tidak bisa mengakses agent utama B, credentials, atau tools mutasi.
7. Untuk menghindari key atau approval hilang, mount volume state OpenClaw/plugin persisten dengan permission ketat; lakukan encrypted backup untuk DB Hub.

### 14.2 Alur operator A+B setelah plugin terpasang (perintah **rancangan**)

```text
[A / OWNER -- authenticated private channel atau CLI]
/superlink invite --label developer-b
  -> HUB returns single-use INVITE_URL (PRIVATE, expires 10 minutes)

[B / OPERATOR]
openclaw plugins install npm:@your-org/openclaw-superlink
openclaw superlink join "<INVITE_URL>"
  -> PENDING; local B keypair generated
  -> verify A fingerprint through independent trusted channel
openclaw superlink approve-local <pairing-id>  # custom command
  -> signed consent B, PENDING_A_APPROVAL

[A / OWNER]
/superlink pending
  -> shows B fingerprint, pairing-id and declared read-only scope
  -> verify B fingerprint with B operator out-of-band
/superlink approve <pairing-id>
  -> signed A approval + live owner proof

[HUB]
  -> both approvals verified, peer ACTIVE, tokens scoped, WSS connected
  -> only now can A ask B via owner-scoped native agent tool/command
```

Semua `openclaw superlink ...` dan `/superlink ...` di atas **belum tersedia sebagai command resmi**, karena akan dibangun dalam plugin. Jangan langsung menjalankan contoh ini pada Gateway production sebelum plugin tersedia dan lolos review.

### 14.3 Verifikasi dua sisi: logika sebelum mengaktifkan peer

- `verify(invite redeemed once && invite not expired && pair pending && proof_of_possession_B)`
- `verify(B_signed_approval && fingerprint_A_confirmed_OOB && nonce bound to pair)`
- `verify(A_signed_approval && fingerprint_B_confirmed_OOB && current owner command authority)`
- `verify(A_owner_id == invite.owner_id && B_public_key == pending_pair.peer_public_key)`
- `then atomic commit ACTIVE + scoped_credentials`; jika salah satu gagal maka `DENIED` atau tetap `PENDING` sampai expire.
- Kedua pihak dapat `reject`/`revoke` tanpa harus memperoleh private key pihak lain. *Short authentication string* (SAS) yang ditampilkan pada A/B **tidak boleh menjadi satu-satunya proof**; lakukan pembandingan melalui kanal terpisah yang dipercaya.

### 14.4 Pemisahan port dan credential

| Komponen | Public internet | Credential | Sumber autentikasi |
|---|---|---|---|
| ngrok HTTPS/WSS → Go Hub | Ya | ngrok authtoken di host Hub | TLS + signed peer identity + Hub ACL |
| OpenClaw Gateway A admin | Tidak | A owner identity lokal | Host OpenClaw command/tool guard |
| OpenClaw Gateway B `/a2a/v1` | Tidak | local adapter-only A2A bearer (secret lokal B) | Native A2A per peer + reader isolation |
| Postgres/Redis | Tidak | env/secret manager | private Docker network |
| Python adapter (jika ada) | Tidak | read-only source credentials | localhost/container-only |

### 14.5 Stable host, rollout, dan biaya

**Pilot:** gunakan assigned ngrok development domain yang melekat pada akun; contoh (ganti dengan domain yang benar-benar tersedia):

```bash
# CONTOH ngrok CLI; cek syntax CLI terpasang
ngrok http 8080 --domain=<YOUR_ASSIGNED_NGROK_DOMAIN>
```

**Production:** gunakan ngrok tier/SLA yang sesuai, atau Cloudflare Tunnel/reverse proxy HTTPS dengan domain milik Anda. Pisahkan `hub_public_base_url` dari `peer_id`/fingerprint; memigrasikan ingress tidak boleh membuat peer identity baru. Berikan prosedur update Hub URL yang disetujui/dipin agar pergantian domain tidak mempermudah phishing.

**Biaya:** aktifkan limit harian requests, max concurrency per-peer, timeout dan batas jawaban; kebijakan quota di Hub harus diverifikasi sebelum meneruskan ke model B. Hub tidak otomatis mengetahui harga inferensi B; penggunaan provider/model dan consent biaya dikonfirmasi pemilik B. Jangan mengekspos token provider B di Hub.

### 14.6 Runbook peristiwa keamanan (minimal)

- **Code/invite leaked:** batalkan pending invite; mint ulang dengan owner command. Kode yang sudah ditebus tidak mengaktifkan peer tanpa dual approval.
- **Fingerprint mismatch:** reject pairing, cek host URL/sertifikat, hubungi operator melalui kanal berbeda; jangan lanjut.
- **A owner identity missing:** matikan `superlink_ask` otomatis dan gunakan command terautentikasi setelah memverifikasi owner guard; default deny.
- **Reader escape berhasil:** cabut peer, stop plugin inbound, nonaktifkan channel A2A reader, lakukan audit data dan jangan re-enable sebelum tool policy diperbaiki.
- **Crash saat inference:** tandai `UNKNOWN`, rekonsiliasi task/durable inbox, jangan membuat ulang native task otomatis dengan ID baru.
- **Quota exceeded:** return HTTP `429` problem+json dengan `reason` stabil (`rate_limited`, `max_concurrent_turns`, atau `daily_request_cap`) tanpa menjalankan native B inference; tampilkan usage counters yang dapat diaudit.

### 14.7 Referensi yang sudah diperiksa

- https://docs.openclaw.ai/channels/a2a
- https://docs.openclaw.ai/plugins/tool-plugins
- https://docs.openclaw.ai/plugins/hooks/tool-policy
- https://docs.openclaw.ai/plugins/sdk-overview/tools-and-commands
- https://docs.openclaw.ai/cli/connect
- https://ngrok.com/pricing
- https://ngrok.com/blog/free-static-domains-ngrok-users

### 14.8 Pengaturan panel admin dan pemulihan

Kebijakan operasional (rate limit, TTL, timeout, level log) dan tepi publik (ngrok atau domain sendiri) diubah dari panel admin tanpa restart. Env hanya menjadi benih pada start pertama; setelah itu dokumen tersimpan di tabel `admin_settings` yang berlaku.

- **Batas mekanis:** `inviteTtl`, `clarificationTimeout`, `turnTimeout` maksimum 30 hari; `pairingTtl` dan `conversationIdleTtl` maksimum 365 hari. Challenge enrollment maksimum 15 menit, grant 1 jam, live-guard 10 menit sengaja dibuat ketat.
- **Pemulihan:** jika kebijakan tersimpan salah dan admin terkunci, set `HUB_ADMIN_SETTINGS_RESET=true` lalu restart Hub. Kebijakan diganti sekali dari env (harus lolos batas panel), tepi publik dipertahankan, dan kejadian dicatat di audit. Setelah pulih, kembalikan flag ke `false` dan restart.
- **URL publik:** URL tersimpan dari panel menimpa `HUB_PUBLIC_URL`; Hub mencatat log saat keduanya berbeda.
- **Volume tepi:** `superlink_edge_in` (Hub tulis, tepi baca), `superlink_edge_out` (tepi tulis, Hub baca), `superlink_edge_caddy` (kunci sertifikat, hanya tepi). Container tepi memakai `DAC_READ_SEARCH` agar root dapat membaca berkas milik Hub.

> **Dokumen ini adalah blueprint:** tidak ada server Go, plugin TypeScript, atau skema database production yang otomatis dibuat hanya dari dokumen ini.
