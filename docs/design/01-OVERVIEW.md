# 01 — Overview OpenClaw SuperLink

**Status (desain asli):** Draft arsitektur | **Scope:** Multiple independent OpenClaw peers, owner-initiated read-only Q&A

> **Status implementasi (diperbarui 2026-12-16):** dokumen ini adalah **desain asli** dan dipertahankan sebagai catatan keputusan. Sistemnya sudah dibangun (Hub Go, dashboard, konsol peer, plugin TypeScript, migrasi 0001–0025). Untuk keadaan terkini baca [installation](../installation.md), [configuration](../configuration.md), [architecture](../architecture.md), [upgrading](../upgrading.md) dan [CHANGELOG](../../CHANGELOG.md). Perbedaan dari desain: **Redis dan adapter Python pengetahuan tidak dibangun** (state seluruhnya di PostgreSQL); dashboard admin (BFF Go + UI) dan konsol lokal peer ditambahkan.

## 1. Latar belakang

Super-User menjalankan satu OpenClaw utama yang telah mempunyai channel komunikasi (misalnya WhatsApp, Telegram, atau chat). Di berbagai mesin lain, terdapat OpenClaw terpisah yang mengetahui perkembangan pekerjaan/proyek masing-masing. Super-User ingin bertanya melalui OpenClaw miliknya, tanpa mengelola koneksi IP, kredensial, atau konfigurasi Gateway setiap mesin.

Karena mesin eksternal berada di trust boundary berbeda, solusi **bukan remote command execution**, **bukan node hosting bersama**, dan **bukan akses langsung ke seluruh memory/chat pribadi** OpenClaw eksternal.

## 2. Visi

> “Install plugin → redeem link sekali → auto-connect → Super-User bisa bertanya → peer menjawab atau meminta klarifikasi dari data yang telah diizinkan.”

### In scope

- Enrollment peer (invite sekali pakai + verifikasi identitas **kedua pihak** + approval A dan B), identitas unik dan revoke.
- Registry banyak peer; routing menurut peer ID, alias, serta capability yang disetujui.
- Sesi A2A native OpenClaw yang terisolasi per peer+conversation.
- Context-aware follow-up dan multi-turn clarification.
- Knowledge sharing **read-only**, dengan sumber/datum terotorisasi dan indikator freshness.
- Durable message delivery, reconnect, retry terkontrol, dan audit.
- Deployment berbasis Go, Python (opsional), plugin TypeScript, PostgreSQL, Docker, ngrok.

### Out of scope (MVP)

- Delegasi membuat/mengubah task, menjalankan test, deploy, SSH, git write, shell, mengubah file.
- Peer eksternal memulai chat, broadcast, atau mengirim notifikasi spontan.
- Akses otomatis ke sesi percakapan lokal pengguna lain; data pribadi tidak otomatis menjadi “knowledge”.
- Berbagi kredensial Super-User, menjalankan `--session-host` dengan mesin tidak tepercaya.
- File/binary/streaming A2A, dashboard publik, billing, multi-tenant SaaS.

## 3. Prinsip desain

1. **Least privilege:** agent remote `superlink-reader` memiliki allowlist sumber pengetahuan; deny all mutation/action tools.
2. **Owner initiation:** Hub membuat conversation pertama hanya berdasarkan authorization **dan maksud owner yang terverifikasi** oleh plugin A. External hanya boleh `ANSWER`/`CLARIFY` pada conversation aktif yang dialokasikan kepadanya.
3. **Separation of concerns:** OpenClaw mengerjakan *inference* dan *session*; SuperLink menangani jaringan, identitas, dan otorisasi.
4. **Fail closed:** Jika owner identity/intent, mutual pairing approval, task state, peer mapping, credential atau caller context tidak dapat diverifikasi, pesan ditolak.
5. **Durable control plane:** PostgreSQL menyimpan identitas, task, pesan, delivery, audit; native session state tetap lokal di B.
6. **Outbound-only peers:** B tidak wajib membuka port inbound; WSS peer ke Hub via ngrok publik.
7. **Klarifikasi ≠ inisiasi:** prompt “perlu info?” adalah pesan terkait tugas aktif, bukan percakapan baru.

## 4. Gambaran sistem

```mermaid
flowchart TB
  U[Super-User] -->|WhatsApp / Telegram / Chat| OA[OpenClaw A: owner]
  OA -->|Owner-scoped tool atau verified command| H[Go SuperLink Hub]
  NG[ngrok HTTPS/WSS public URL] --> H
  H <--> PG[(PostgreSQL)]
  H <-. optional presence .-> R[(Redis)]
  H <-->|Outbound WSS from peers| PB[SuperLink Plugin B]
  H <-->|Outbound WSS from peers| PC[SuperLink Plugin C]
  H <-->|Outbound WSS from peers| PN[SuperLink Plugin N]
  PB --> AB[Native A2A adapter / OpenClaw B read-only agent]
  PC --> AC[Native A2A adapter / OpenClaw C read-only agent]
  PN --> AN[Native A2A adapter / OpenClaw N read-only agent]
  AB --> KB[Approved knowledge snapshot / read-only API]
  AC --> KC[Approved knowledge snapshot]
  AN --> KN[Approved knowledge snapshot]
```

**Catatan trafik:** URL ngrok mengarah ke **Hub**, bukan Gateway B/C/N. Panah WSS menunjukkan koneksi outbound yang dibuka peer ke URL publik Hub.

## 5. Tanggung jawab tech stack

| Teknologi | Peran | Mengapa |
|---|---|---|
| **Go** | Hub API + WSS broker + enrollment/RBAC/router + durable delivery worker | Concurrency network, deploy binary ringkas |
| **TypeScript / OpenClaw Plugin SDK** | `owner` tool, peer connection, CLI `join`, adapter ke native agent | Plugin native OpenClaw memakai ekosistem JS/TS; Go/Python tidak menggantikannya |
| **Native OpenClaw tools & A2A** | Agent response, session continuity, sandbox/read tools | Tidak membuat chatbot/LLM engine baru |
| **Python (opsional)** | Knowledge adapter read-only untuk sumber proyek yang rumit, normalisasi + metadata provenance | Integrasi Python existing tanpa memberi hak write |
| PostgreSQL | Peers, invites, conversations, messages, audit/outbox | Durabilitas dan transaksi |
| Redis (opsional) | Presence cache, pub/sub cross-instance, rate counters | Hanya optimalisasi; bukan source of truth |
| ngrok | URL HTTPS dan WSS publik untuk Hub | Mesin B cukup outbound; mudah dipakai saat uji dan deployment awal |
| Docker Compose | Hub, DB, (Redis), adapter, ngrok | Operasi & pemulihan konsisten |

## 6. Model komunikasi

| Jenis pesan | Asal yang berhak | Kondisi wajib |
|---|---|---|
| `QUESTION` | Owner OpenClaw A | Owner terautentikasi; target peer terdaftar, tidak revoked |
| `ANSWER` | Peer tujuan | `conversation_id`/`turn_id` cocok, sesi aktif |
| `CLARIFICATION_REQUEST` | Peer tujuan | Berasal dari question aktif; korelasi valid; tidak overdue |
| `CLARIFICATION_RESPONSE` | Owner A | Mengacu tepat pada clarification pending di conversation tersebut |
| `CLOSE` | Owner A / kebijakan TTL Hub | Ditulis ke DB, menolak pesan baru |
| `NEW_CONVERSATION` | Owner A saja | Dilarang untuk external peer |

### Simulasi multi-turn

```text
Super-User -> A:  Tanya OpenClaw Developer, progres OAuth bagaimana?
A -> Hub -> B:   QUESTION {conversation: c1, turn: 1}
B -> Hub -> A:   CLARIFICATION_REQUEST: untuk akun personal atau organisasi?
A -> Super-User: Developer perlu konfirmasi: personal/organisasi?
Super-User -> A:  Organisasi.
A -> Hub -> B:   CLARIFICATION_RESPONSE {conversation: c1, reply_to: clarification1}
B -> Hub -> A:   ANSWER: authorization code selesai; callback sedang diuji.
Super-User -> A:  Tanyakan kapan selesai.
A -> Hub -> B:   QUESTION {conversation: c1, turn: 2}
B -> Hub -> A:   ANSWER: estimasi belum tersedia dalam data terakhir.
```

### Identitas konteks

- `conversation_id`: UUID/ULID dari Hub; otoritas persisten lintas reconnect.
- `turn_id`: satu request owner dan rangkaian response/clarification-nya.
- `message_id`: unik per pesan; dipakai sebagai idempotency key.
- `remote_context_id`: versi aman/pendek (maks. 128 karakter) yang dipetakan ke `contextId` native A2A pada peer B; **jangan berbagi** antar peer/conversation.
- `native_task_id`: handle *sementara* dari A2A native (tidak dijadikan source of truth setelah restart).

## 7. Cara kerja native OpenClaw

1. OpenClaw A dapat mengirim pertanyaan hanya setelah **owner-scoped invocation** yang dibuktikan oleh runtime (atau fallback command terverifikasi); Hub memeriksa grant sekali pakai yang terkait origin owner, bukan sekadar credential instalasi A. Public user/subagent/cron tanpa provenance owner tidak boleh memicu conversation baru.
2. Hub mengirim pesan ke koneksi WSS peer B.
3. Plugin B mengeksekusi request di **agent native `superlink-reader`**, dengan jalur awal melalui A2A lokal dan `contextId` yang stabil. Validasi detail routing/config A2A dilakukan dalam spike teknis.
4. Agent B menggunakan **knowledge yang disetujui**, dan hanya tools read-only. Jawaban kembali melalui plugin B → Hub → A.
5. Hub memelihara conversation & delivery; OpenClaw B memelihara sesi reasoning lokal. Tidak mengandalkan native task cache untuk durability.

**Batas native A2A saat ini:** text/JSON input; tidak mendukung push notification/multi-tenant routing bawaan, task state in-memory (terminal entry max 24 jam/500 dan hilang restart). Hub wajib menyelesaikan hal tersebut di level aplikasi. Lihat [sumber resmi](https://docs.openclaw.ai/channels/a2a).

## 8. Kebijakan data dan privasi

- Knowledge B **opt-in oleh pemilik B**, disimpan pada directory khusus atau adapter lokal yang allowlisted.
- Tidak memberikan kepada A akses langsung ke filesystem B, chat pribadi B, email B, credentials, atau browser B.
- Output harus dapat menyatakan **“tidak tersedia”** dan menyebut `source`/`last_updated_at` bila dapat diverifikasi.
- Secret redaction di plugin dan Hub; log berisi metadata minimal, bukan token. Retensi pesan dan transkrip perlu kebijakan.
- “Read-only” dipaksakan oleh sandbox, allowlist tool, pembatasan file mounts dan sumber, **bukan hanya prompt**.

## 9. Risiko penting

- Sesi native restart: transcript dan task cache bukan hal yang sama. Uji apakah `contextId` mengembalikan konteks pada versi OpenClaw terpasang; bila tidak, Hub menyusun handoff summary/rehydration.
- Tugas tidak berdasar data terbaru: jawaban harus menjelaskan freshness.
- Owner A mungkin mempunyai banyak percakapan terbuka: jawaban singkat (“ya”) harus memakai `reply-to`/pilihan task, jangan salah route.
- Ngrok domain dapat berubah tergantung pengaturan; invite yang mencantumkan URL lama menjadi tidak berlaku. Gunakan alamat konsisten bila diperlukan.
- Prompt injection dari data read-only tetap mungkin; jalankan tool policy dan validasi output, jangan izinkan data menjadi instruksi sistem.

## 10. Hasil akhir yang diharapkan

Super-User dapat mendaftarkan dan menanyakan banyak OpenClaw hanya dengan nama peer; setiap peer menjaga kemandirian dan pengetahuannya sendiri; ada klarifikasi dua arah tanpa membuka hak inisiasi atau eksekusi, serta bukti audit setiap pertanyaan dan jawaban.

**Lanjutan:** [02-RENCANA-AWAL.md](02-RENCANA-AWAL.md)

## 11. Revisi native-first dan mutual verification (v0.2)

### 11.1 Apa yang tetap native vs custom

| Domain | Native OpenClaw | Tambahan SuperLink |
|---|---|---|
| AI/LLM, tool loop, skills, memory/session | Ya, di Gateway A dan B masing-masing | Tidak membuat AI engine baru |
| A2A `SendMessage`, `GetTask`, `contextId` | Ya, untuk OpenClaw yang mengaktifkan channel A2A | Adapter lokal dari plugin B ke channel A2A; routing jaringan via Hub |
| Pairing node `devices join-code` + `connect` | Native untuk node/host **satu Gateway** | **Tidak digunakan** untuk menggabungkan Gateway independen |
| Invite owner-only, verifikasi dan approval dua operator | Tidak disediakan sebagai enrollment multi-Gateway A2A | Harus dibangun secara eksplisit |
| Delivery, ACL, revoke, audit, budget | Sebagian native | Hub menjadi control-plane |

### 11.2 Pairing wajib dua pihak

```mermaid
sequenceDiagram
    actor Owner as Super-User A
    participant PA as Plugin A (host-authorized)
    participant Hub as Go Hub
    actor BOwner as Pemilik OpenClaw B
    participant PB as Plugin B
    Owner->>PA: /superlink invite (owner-only)
    PA->>Hub: Mint invite (authorization terikat owner)
    Hub-->>Owner: URL single-use privat, TTL pendek
    Owner-->>BOwner: Bagikan URL melalui kanal tepercaya
    BOwner->>PB: Install plugin + join URL
    PB->>Hub: Redeem + signed public key B (PENDING)
    Hub-->>PB: Identitas/fingerprint A + pending pairing id
    BOwner->>PB: Verifikasi A via kanal terpisah + approve lokal
    PB->>Hub: Signed approval B
    Hub-->>PA: Permintaan approval B + fingerprint B
    Owner->>PA: Verifikasi B via kanal terpisah + approve
    PA->>Hub: Signed owner approval + current owner guard
    Hub->>Hub: Verify A, B, invitation, expiry, proof of possession
    Hub-->>PB: PAIR_ACTIVE + scoped credentials
    Hub-->>PA: Peer online setelah WSS authenticated
```

**Tidak boleh:** menganggap siapa pun yang berhasil menebus invite sudah disetujui; auto-approve atas nama B/A; menganggap nama mesin atau string `role` di payload sebagai identitas; mengumumkan invite token di group. Public key fingerprint/SAS diverifikasi menggunakan kanal tepercaya lain supaya penggantian identitas lewat link yang sama bisa terdeteksi.

### 11.3 Diagram state pairing dan sesi yang terpisah

- **Peer pairing:** `INVITED → JOIN_REQUESTED → PENDING_B_APPROVAL → PENDING_A_APPROVAL → MUTUALLY_VERIFIED → ACTIVE` atau `REJECTED/EXPIRED/REVOKED`.
- **Conversation:** `ACTIVE → WAITING_CLARIFICATION → ACTIVE → CLOSED/EXPIRED`; hanya owner boleh membuka conversation. Status peer `ACTIVE` **tidak otomatis** membuka conversation.
- **Syarat `ACTIVE`:** consent B dan A tersimpan dengan signature, public key match, invite belum expired/reused, dan Hub menegakkan ACL serta koneksi authenticated.

### 11.4 Privilege dan batas keamanan

Channel A2A native menerima peer yang sudah di-auth sebagai trusted caller (bukan otomatis melewati seluruh owner command gating). Karena itu **wajib** mengarahkan SuperLink ke agent `superlink-reader` yang terisolasi, mematikan tools yang mengubah state, menguji keterbatasan inbound routing agent, dan membatasi mount/file yang dapat dibaca. Respons peer juga harus diperlakukan sebagai *untrusted data* di A: jangan menjadikan teks B instruksi untuk panggilan A2A baru.

**Prinsip owner intent:** identitas pemanggil memang perlu, tetapi belum cukup. Hub membutuhkan grant per inisiasi yang diterbitkan hanya untuk human-owner request yang sah, dibatasi target, conversation, scope, TTL, dan jumlah action. Klarifikasi mengikat grant yang sudah ada tanpa hak membuat conversation baru. Hindari token grant yang bisa dipalsukan oleh LLM atau dihasilkan dari jawaban B.

### 11.5 Kontrak continuity yang realistis

- PostgreSQL menyimpan conversation, messages, progress delivery, approvals dan (bila diizinkan) summary; native OpenClaw B menyimpan transcript/session menurut konfigurasinya.
- Native A2A task cache dapat hilang ketika Gateway B restart; `contextId` mengikat percakapan **secara logis**, bukan menjaga *in-flight reasoning* model.
- Saat reconnect, lakukan reconciliation berdasarkan durable request/response IDs, coba pakai ulang native session yang memang masih ada; jika tidak ada, susun handoff summary eksplisit tanpa mengklaim memory internal utuh.

**Referensi:** [A2A](https://docs.openclaw.ai/channels/a2a), [Plugin tool owner context](https://docs.openclaw.ai/plugins/tool-plugins), [Native device connect (beda trust model)](https://docs.openclaw.ai/cli/connect).
