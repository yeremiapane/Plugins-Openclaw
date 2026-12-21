# 02 — Rencana Awal & Technical Design

**Status (desain asli):** Draft untuk review arsitektur | **Target awal:** 1 owner Gateway + 2 peer Gateway; mutual pairing kedua operator sebagai prerequisite; scale > 5 pada MVP

> **Status implementasi (diperbarui 2026-12-16):** dokumen ini adalah **desain asli** dan dipertahankan sebagai catatan keputusan. Sistemnya sudah dibangun (Hub Go, dashboard, konsol peer, plugin TypeScript, migrasi 0001–0025). Untuk keadaan terkini baca [installation](../installation.md), [configuration](../configuration.md), [architecture](../architecture.md), [upgrading](../upgrading.md) dan [CHANGELOG](../../CHANGELOG.md). Perbedaan: nama package, perintah, dan endpoint di sini adalah rencana; yang berlaku ada di kode dan [configuration](../configuration.md). Package diinstal dari `.tgz` rilis, bukan `@your-org/...` di npm.

## 1. Pernyataan kebutuhan

### Functional requirements

| ID | Requirement | Prioritas |
|---|---|---|
| FR-01 | **Hanya owner host-authorized** dapat membuat invitation single-use ber-TTL, melalui command dengan live owner guard | P0 |
| FR-02 | Mesin peer memasang plugin dan `join <invite-url>` sekali, lalu **pemilik B memverifikasi A dan memberi persetujuan lokal** | P0 |
| FR-03 | **Owner A memverifikasi B dan memberi persetujuan final**; hanya kemudian peer aktif dan credential reconnect diterbitkan | P0 |
| FR-04 | Owner mendaftar, melihat online/offline, memilih target dan revoke peer | P0 |
| FR-05 | Owner membuka conversation dan bertanya melalui tool native OpenClaw **hanya jika owner identity + owner intent/grant dapat dibuktikan**, fallback owner command jika tidak | P0 |
| FR-06 | Peer native agent menjawab dari sumber approved read-only | P0 |
| FR-07 | Peer mengirim clarification terikat turn aktif, owner menanggapi | P0 |
| FR-08 | Follow-up memakai `remote_context_id` yang sama sampai close/expiry | P0 |
| FR-09 | Status dan pesan tahan restart/reconnect; tidak ada duplikasi efek | P0 |
| FR-10 | Setiap respons menjelaskan info yang tidak diketahui atau stale | P1 |
| FR-11 | Bulk peer enrollment, capability labels, dan search | P1 |
| FR-12 | Dashboard browser untuk operator | P2 |

### Non-functional requirements

- Saling isolasi peer B/C; kesalahan mapping tidak boleh membuat data B tampil untuk C.
- Tidak ada jalur network peer -> Gateway A; hanya peer -> Hub.
- **Default deny** pada tool entry, peer policies, dan source readers.
- Strong secrets, TTL undangan, rotasi/revoke credential, audit trail.
- Idempotent delivery, bounded payload, backpressure, timeout, ping/pong, jittered reconnect.
- Dokumen ini memakai **Go + Python + TypeScript Plugin SDK**, tidak mengklaim plugin OpenClaw dibuat dengan Go murni.

## 2. Keputusan arsitektur (ADRs awal)

### ADR-001 — Topologi Hub-and-Spoke

- **Dipilih:** Gateway independen; setiap plugin remote membuka satu koneksi WSS outbound yang tahan lama ke Hub Go.
- **Alternatif ditolak:** A menghubungi tiap Gateway publik secara langsung; node hosting bersama bagi peer tidak tepercaya.
- **Alasan:** enrollment N peer tanpa pengaturan inbound/firewall satu-per-satu, ACL terpusat, mudah revoke.

### ADR-002 — Native agent tetap menjadi brain

- **Dipilih:** plugin B meneruskan pertanyaan ke agent native read-only. Integrasi utama dievaluasi via native A2A `POST /a2a/v1` di localhost; jika akses/routing agent tidak cocok, gunakan API runtime agen Plugin SDK dengan isolasi sesi setara.
- **Jangan lakukan:** panggil model AI langsung dari Hub; akses sesi personal B; jadikan Hub penyimpan memori AI utama.
- **Spike wajib:** cek versi OpenClaw sebenarnya, plugin A2A aktif, routing `superlink-reader`, `contextId` continuity, behavior restart dan output result/artifact.

### ADR-003 — Durable state di PostgreSQL

- **Dipilih:** registry, token hash, conversation, turns, clarification, outbound queue, audit bersumber dari DB.
- **Redis opsional:** presence dan pub/sub antar-replica Hub; tidak untuk satu-satunya penyimpanan pesan.

### ADR-004 — Read-only knowledge

- **Dipilih:** workspace khusus `superlink-reader` + sandbox `workspaceAccess: "ro"`/`none` + tools allowlist read dan deny mutation; Python hanya untuk adapter data bila perlu.
- **Larangan:** source tree rahasia, kredensial, user chat pribadi, akses generic HTTP, system shell.

### ADR-005 — URL publik

- **Dipilih:** ngrok mempublikasikan port HTTP Hub; B menggunakan `wss://<ngrok-host>/v1/peer/connect`.
- **MVP:** gunakan hostname ngrok stabil dari akun yang dikonfigurasi; pairing link tidak boleh menunjuk tunnel acak. Untuk production, validasi SLA/kuota dan pertimbangkan Cloudflare Tunnel atau reverse proxy HTTPS.

## 3. Modul yang harus dibuat

| Modul | Bahasa | Tanggung jawab & kontrak |
|---|---|---|
| `hub/api` | Go | Health, invite, enroll, peer list, turn API |
| `hub/auth` | Go | Owner/peer authentication, grant, token issuance/revocation |
| `hub/registry` | Go | Enrollment records, capabilities, online status |
| `hub/router` | Go | Maps peer_id → WSS connection; tenant/owner scoped |
| `hub/conversation` | Go | State machine, turn/clarification correlation, TTL |
| `hub/delivery` | Go | Outbox/inbox, ack, retries, backpressure |
| `hub/storage` | Go/PostgreSQL | Migrations, indexes, transactional updates |
| `plugin/owner` | TypeScript | `superlink_ask`, `superlink_peers`, invite/revoke; only owner identity |
| `plugin/peer` | TypeScript | Pairing, key persistence, background WSS, native agent adapter |
| `plugin/cli` | TypeScript | `openclaw superlink join/status/leave`, plus owner invite commands (planned) |
| `knowledge` | Python (optional) | Read-only normalized project snapshots and provenance |
| `deploy` | Compose | Hub, DB, ngrok, optional Redis/knowledge |

## 4. Trust boundaries dan identitas

### Owner identity di A

- Tool privileged `superlink_ask` hanya tersedia setelah OpenClaw mengonfirmasi pemanggil adalah owner (`contextVersion:2`, `senderIsOwner` + `assertInvocationCurrent` pada versi kompatibel); **wajib diuji end-to-end**. Ketidaktersediaan identity/guard = deny; fallback owner command jika diperlukan.
- Jangan terima `role: "super-user"` dari text/model sebagai izin. Panggilan plugin A disertai **identity agent/installation** yang dipercaya Hub dan diikat ke `owner_id`.
- Hub memeriksa perangkat A dan **grant per human-owner request** yang scoped ke target/conversation/TTL/jumlah aksi. Credential perangkat A saja **tidak membuktikan owner yang mengetik**. External peer tidak memiliki grant initiate.
- Sinkronkan state pemberian izin jika owner A menggunakan beberapa channel (WhatsApp, Telegram, webchat); pengenalan owner harus berdasarkan auth runtime, bukan hanya string sender.

### Identity B

- Join melalui invite sekali pakai dan nonce; plugin B generate Ed25519 keypair lokal; public key didaftarkan dalam **PENDING**, bukan ACTIVE. Owner B memverifikasi fingerprint A melalui kanal terpisah, owner A memverifikasi fingerprint B dan menyetujui; private key disimpan pada persistent volume dengan permission ketat.
- Peer melakukan challenge-response bertanda tangan saat konek. Setelah verifikasi, Hub dapat memberi token akses jangka pendek terikat peer, atau menandatangani request langsung (pilih satu di spike auth).
- Hub menerapkan **per-peer** allowed destinations/source type; B hanya `ANSWER`, `CLARIFICATION_REQUEST`, heartbeat/ack.
- Revoke berlaku pada Hub bahkan jika B masih memegang private key; tutup session/socket aktif dan tolak reconnect.
- TLS diwajibkan; enkripsi end-to-end aplikasi merupakan fitur terpisah (ngrok TLS terminate di edge); hindari payload sensitif dalam log.

### Enrollment state machine

```mermaid
stateDiagram-v2
    [*] --> INVITED: only owner may mint
    INVITED --> EXPIRED: invite TTL expired
    INVITED --> JOIN_REQUESTED: atomic redeem + key proof B
    JOIN_REQUESTED --> PENDING_B_APPROVAL: pending identity verification
    PENDING_B_APPROVAL --> REJECTED: B rejects / timeout
    PENDING_B_APPROVAL --> PENDING_A_APPROVAL: B verifies A fingerprint + signs consent
    PENDING_A_APPROVAL --> REJECTED: A rejects / timeout
    PENDING_A_APPROVAL --> MUTUALLY_VERIFIED: A verifies B fingerprint + approves with live owner guard
    MUTUALLY_VERIFIED --> ACTIVE: both signatures / keys / ACL verified
    ACTIVE --> OFFLINE: WSS disconnect; pairing intact
    OFFLINE --> ACTIVE: authenticated reconnect
    ACTIVE --> REVOKED: either side revokes
    OFFLINE --> REVOKED: either side revokes
    EXPIRED --> [*]
    REJECTED --> [*]
    REVOKED --> [*]
```

Pakai transaksi DB `UPDATE invites SET redeemed_at=NOW() WHERE token_hash = ... AND redeemed_at IS NULL AND expires_at>NOW() RETURNING ...` agar dua join paralel tidak sama-sama berhasil. **Redeem hanya PENDING**; consent B dan approval owner A diverifikasi sebelum aktivasi, sementara token undangan mentah tidak pernah disimpan.

## 5. Skema database awal (logical schema)

```sql
-- DDL CONCEPTUAL, perlu migration lengkap + constraint.
CREATE TABLE owners (
  id UUID PRIMARY KEY,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active'
);
CREATE TABLE invites (
  id UUID PRIMARY KEY,
  owner_id UUID NOT NULL REFERENCES owners(id),
  token_hash BYTEA NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  redeemed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE peers (
  id UUID PRIMARY KEY,
  owner_id UUID NOT NULL REFERENCES owners(id),
  label TEXT NOT NULL,
  public_key BYTEA NOT NULL,
  status TEXT NOT NULL,
  revoked_at TIMESTAMPTZ,
  last_seen_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE conversations (
  id UUID PRIMARY KEY,
  owner_id UUID NOT NULL REFERENCES owners(id),
  peer_id UUID NOT NULL REFERENCES peers(id),
  topic_key TEXT,
  remote_context_id VARCHAR(128) NOT NULL,
  status TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  last_activity_at TIMESTAMPTZ NOT NULL,
  UNIQUE(peer_id, remote_context_id)
);
-- Persetujuan dua pihak; snapshot fingerprint/key yang disetujui bersifat immutable.
CREATE TABLE pairing_approvals (
  id UUID PRIMARY KEY,
  invite_id UUID NOT NULL REFERENCES invites(id),
  peer_id UUID NOT NULL REFERENCES peers(id),
  actor_side TEXT NOT NULL CHECK (actor_side IN ('OWNER_A','OWNER_B')),
  public_key_fingerprint TEXT NOT NULL,
  signed_challenge BYTEA NOT NULL,
  approved_at TIMESTAMPTZ NOT NULL,
  UNIQUE(invite_id, actor_side)
);
-- Pairing state pada peers.status = pending_b | pending_a | active | offline | revoked.
-- Aktifkan hanya dalam transaksi ketika BOTH approvals sah dan key hash cocok.

CREATE TABLE turns (
  id UUID PRIMARY KEY,
  conversation_id UUID NOT NULL REFERENCES conversations(id),
  initiated_by_owner BOOLEAN NOT NULL,
  status TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE messages (
  id UUID PRIMARY KEY,
  conversation_id UUID NOT NULL REFERENCES conversations(id),
  turn_id UUID NOT NULL REFERENCES turns(id),
  parent_message_id UUID REFERENCES messages(id),
  kind TEXT NOT NULL,
  body_json JSONB NOT NULL,
  idempotency_key TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(conversation_id, idempotency_key)
);
CREATE TABLE deliveries (
  id UUID PRIMARY KEY,
  message_id UUID NOT NULL REFERENCES messages(id),
  target_peer_id UUID NOT NULL REFERENCES peers(id),
  state TEXT NOT NULL,
  attempt_count INT NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ,
  acked_at TIMESTAMPTZ
);
CREATE TABLE audit_events (
  id UUID PRIMARY KEY,
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL,
  target_id TEXT,
  decision TEXT NOT NULL,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  happened_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

**Implementasi migrations perlu menambah:** enum/check constraints; indeks `(owner_id,status)`, `(peer_id,status)`, `(conversation_id,created_at)`; TTL worker; referential integrity owner-peer conversation via transaction; `pending_clarification_id` atau query state yang tepat; delivery locking; penyimpanan message body yang dienkripsi bila sensitif; policy retention.

## 6. Kontrak API (proposed, bukan API OpenClaw resmi)

### Hub HTTP

| Method & path | Auth | Makna |
|---|---|---|
| `POST /v1/invites` | owner `peer.invite` | Membuat single-use invite |
| `POST /v1/enroll/redeem` | invite-token + signed B key proof | Atomic redeem, buat **pending peer**, tidak aktif |
| `POST /v1/pairings/{id}/approve-local` | signed B key + local consent proof | B memverifikasi fingerprint A dan approve |
| `POST /v1/pairings/{id}/approve-owner` | owner-authenticated live command + A signature | A memverifikasi fingerprint B dan approve, baru aktivasi |
| `POST /v1/pairings/{id}/reject` | current owner A atau pending B identity | Salah satu pihak membatalkan |
| `GET /v1/peers` | owner `peer.list` | Daftar peer milik owner |
| `POST /v1/peers/{peer_id}/revoke` | owner `peer.revoke` | Putus koneksi, revoke key |
| `POST /v1/conversations` | owner `conversation.initiate` | Membuka conversation dan request pertama |
| `POST /v1/conversations/{id}/turns` | owner `conversation.ask` + live guard bound ke conversation | Owner question lanjutan |
| `POST /v1/clarifications/{id}/answer` | owner | Menjawab klarifikasi pending |
| `GET /healthz` | limited/health monitor | Liveness tanpa info sensitif |
| `GET /readyz` | internal/monitor | DB-ready; jangan expose detail lewat publik |
| `GET /v1/peer/connect` | peer auth via WSS upgrade | Persistent peer link |

Endpoint owner lewat **plugin A**, bukan langsung dari LLM. Gunakan owner-scoped installation identity. Endpoint enrollment dibatasi request, body, dan TTL.

### Contoh envelope WSS SuperLink v1

```json
{
  "version": 1,
  "messageId": "msg_01K...",
  "type": "QUESTION",
  "conversationId": "conv_01K...",
  "turnId": "turn_01K...",
  "replyTo": null,
  "fromPeerId": "assigned-by-hub",
  "targetPeerId": "peer_01K...",
  "timestamp": "2026-10-13T10:00:00+07:00",
  "payload": {"text": "Apa status deployment?"}
}
```

**Penting:** `fromPeerId` ditetapkan/diterjemahkan Hub dari transport authenticated, bukan dipercaya dari isi envelope. Identitas owner/role dari input model tidak boleh menentukan ACL. Pesan memerlukan `ack(messageId)` + idempotency check; schema validation dan `max_message_bytes` harus ada. Frame `ACK` memiliki `messageId` sendiri yang unik, dan menetapkan `replyTo` = `messageId` dari pesan terkirim yang di-ack (bukan id ACK itu sendiri); Hub me-resolve target delivered-message dari `replyTo` tersebut. Pola `replyTo` = id pesan yang ditanggapi ini sama dengan yang dipakai `CLARIFICATION_RESPONSE`.

### Accepted message kinds

- Owner → peer: `QUESTION`, `CLARIFICATION_RESPONSE`, `CONVERSATION_CLOSE`.
- Peer → owner: `ANSWER`, `CLARIFICATION_REQUEST` (terikat turn), ditambah `ACK`/`HEARTBEAT` untuk transport.
- Hub-only: `DELIVERY_STATUS`, `ERROR`, `SESSION_EXPIRED`, `PEER_REVOKED`.
- Peer `QUESTION`, `NEW_CONVERSATION`, `TOOL_EXECUTE` ditolak secara eksplisit + audit.

## 7. Percakapan native dan klarifikasi

```mermaid
sequenceDiagram
    participant U as Super-User
    participant A as OpenClaw A Plugin
    participant H as Go Hub
    participant P as Peer B Plugin
    participant N as OpenClaw B Native Reader
    U->>A: "Status OAuth?"
    A->>H: Create conversation & QUESTION (owner auth)
    H-->>P: QUESTION {conv=c1, turn=t1}
    P->>N: Native A2A SendMessage {contextId=ctx1}
    N-->>P: "OAuth personal atau organisasi?"
    P->>H: CLARIFICATION_REQUEST {conv=c1, turn=t1}
    H-->>A: Pending clarification
    A-->>U: Konfirmasi personal/organisasi?
    U->>A: Organisasi
    A->>H: CLARIFICATION_RESPONSE {replyTo=clarificationId}
    H-->>P: Forward within c1,t1
    P->>N: Native A2A SendMessage {contextId=ctx1}
    N-->>P: Jawaban berdasar approved knowledge
    P->>H: ANSWER {conv=c1, turn=t1}
    H-->>A: Answer + evidence metadata
    A-->>U: Status dan waktu sumber
```

Hub tidak perlu memahami *reasoning* B. Plugin B memetakan keluaran native ke `ANSWER` atau `CLARIFICATION_REQUEST`, dengan schema/validator. Untuk MVP gunakan mode sederhana: agent B menghasilkan output terstruktur `{status, answer, clarification_question, sources}`; validator menolak output yang tidak sah. Jangan memercayakan keamanan pada klasifikasi AI ini—Hub selalu memvalidasi task state.

### Clarification concurrency

Jika dua peer mempunyai pertanyaan pending, jawaban pendek owner tidak boleh diteruskan berdasarkan asumsi. Gunakan `reply-to message ID`, tombol/opsi task, atau explicit `REQ-1042` untuk kanal yang tidak menyediakan thread. Mapping ini disimpan di plugin A + Hub.

### Session expiry

- `ACTIVE` → `WAITING_CLARIFICATION` → `ACTIVE` → `CLOSED` atau `EXPIRED`.
- **Tutup otomatis** setelah TTL yang disepakati, misal 24 jam idle (configurable); tidak di-reset tanpa batas oleh heartbeat.
- Setelah expired, external tidak boleh continue; owner harus membuat conversation baru. `summary` lama boleh menjadi handoff yang disetujui, setelah cek hak akses dan provenance.

## 8. Knowledge adapter Python (opsional)

Gunakan saat pemilik B memiliki data proyek yang dapat diekstrak **tanpa perintah runtime destruktif**. Misalnya Python membuat snapshot status dari read-only DB view atau file report yang sudah ada. Adapter **tidak menerima SQL arbitrer, path arbitrer, shell command, atau Python code dari LLM**.

```text
Approved source (readonly DB view / report file)
       |
Python adapter (allowlisted query or folder)
       |
Normalized snapshot JSON + source + updated_at
       |
Read-only directory / read-only tool
       |
OpenClaw B: superlink-reader
```

Kontrak snapshot minimal:

```json
{
  "source": "approved_project_status_view",
  "observedAt": "2026-10-13T09:55:00+07:00",
  "project": "oauth",
  "status": "integration-testing",
  "notes": "Callback is being validated"
}
```

Jika data belum tersedia, B menjawab ketidakpastian; jangan menjalankan testing/deploy untuk mendapatkan data.

## 9. Struktur repo implementasi yang direkomendasikan

```text
superlink/
├── README.md
├── go.work
├── apps/hub/
│   ├── cmd/superlink-hub/main.go
│   ├── internal/{api,auth,enrollment,registry,router,conversation,delivery,storage}/
│   └── migrations/
├── packages/openclaw-superlink/
│   ├── openclaw.plugin.json
│   ├── package.json
│   └── src/{index,owner-tools,peer-service,cli,native-adapter,auth}.ts
├── packages/protocol/
│   └── schema/v1/
├── services/knowledge-adapter/
│   ├── pyproject.toml
│   └── src/
├── deploy/
│   ├── compose.yaml
│   └── .env.example
└── tests/
    ├── contract/
    ├── e2e/
    └── security/
```

## 10. Pekerjaan pertama (backlog P0)

- [ ] Inventaris versi dan mode deployment OpenClaw A/B (host vs Docker), model, plugin permissions.
- [ ] Spike native A2A `contextId`, routing reader agent, tool restriction, restart behavior.
- [ ] Tetapkan schema protocol v1 dan ACL server-side, buat test vectors.
- [ ] Implement PostgreSQL migrations untuk peer, invite, conversation, turn, messages, deliveries, audit.
- [ ] Implement Go Hub enrollment (single-use atomic), **mutual fingerprint verification + signed approval A/B**, dan scoped peer authentication.
- [ ] Implement plugin peer CLI `join` dan WSS reconnect; persist identity.
- [ ] Implement **owner-only `/superlink invite/approve/revoke`** (command + live guard) dan `superlink_ask` hanya jika tool context/provenance diuji; fallback command-only.
- [ ] Implement reader agent dengan approved knowledge snapshot dan sandbox.
- [ ] Implement clarification/answer dengan correlation serta expiry.
- [ ] Implement ack/retry/outbox dan backup/restore test.
- [ ] Docker Compose + ngrok public ingress ke Hub, **bukan** Gateway.

**Lanjutan:** [03-TAHAPAN.md](03-TAHAPAN.md)

## 11. ADR tambahan v0.2 (normatif dan mengungguli contoh lama bila berbeda)

### ADR-006 — Native-first dengan batas trusted caller

OpenClaw A/B tetap menjadi agent/LLM/session runtime. Hub **tidak** langsung memanggil API model. Plugin B menerima relay dan menggunakan native A2A pada Gateway lokal dengan peer token dan `contextId` yang dipetakan oleh Hub. A2A native mengautentikasi peer, tetapi **authenticated A2A caller adalah trusted caller** dan tidak melewati seluruh owner command-policy normal. Karena itu validasi agent binding/allowlist tools + pemisahan workspace read-only adalah **P0 stop-ship**, bukan detail akhir.

**Validasi wajib:** adapter plugin tidak boleh membuka A2A Gateway publik; A2A token hanya dapat digunakan oleh adapter B; `exposeAgents` tidak diasumsikan sebagai ACL routing tanpa tes; akses agent personal B harus dibuktikan gagal. Jika API A2A tidak cocok, gunakan SDK native `runEmbeddedAgent` dengan binding sesi setara sebagai *fallback native*, bukan engine buatan sendiri. Catat pilihan final dalam ADR tertulis.

### ADR-007 — Owner-only issuance dan dual human approval (P0)

1. Operator A menjalankan owner-gated `/superlink invite`. Host memastikan sender owner dan command current; tidak boleh menerima klaim identitas dari teks prompt.
2. Hub membuat token undangan **acak dan high-entropy** (sekali pakai, TTL 10 menit sebagai default usulan) dengan `owner_a_public_key_id`, scope `pair.readonly`, nonce; simpan **hash token**, bukan token utuh. Token dicetak hanya pada private channel tepercaya atau CLI administratif.
3. Operator B memasang plugin dari source tervalidasi, menjalankan `openclaw superlink join <URL>`. B generate Ed25519 keypair dan *proof of possession*. Redeem **menciptakan pending pairing**, bukan authorization untuk komunikasi.
4. B membaca identitas A/fingerprint public key, **membandingkan lewat kanal kedua yang dipercaya (out-of-band)**, lalu memberikan approval lokal eksplisit yang ditandatangani oleh private key B. Kode SAS dapat diturunkan dari transcript kedua public key + pairing nonce; jangan gunakan OTP angka pendek sebagai satu-satunya autentikasi.
5. A melihat fingerprint B dan metadata peer; **memeriksa fingerprint melalui operator B pada kanal tepercaya** dan menyetujui melalui owner-gated `/superlink approve <pending-id>`; tindakan final terikat *live* owner guard, bukan sekadar login A yang lama.
6. Hub secara atomik memverifikasi approval kedua sisi, expiry pairing, nonce, token reuse dan kecocokan fingerprint, lalu mengubah peer menjadi `ACTIVE` serta menerbitkan credential terbatas. Kedua belah pihak boleh `reject` atau `revoke`; revoke segera membatalkan akses dan mengakhiri koneksi.

**Ancaman yang ditangani:** invite yang dicuri tidak boleh menghasilkan ACTIVE; malicious installer tidak boleh menyuntik identitas palsu; seseorang yang dapat mengirim chat ke A bukan owner; confirmation yang hanya berisi `role=owner` di request body adalah tidak valid.

### ADR-008 — Owner intent/grant di samping owner identity (P0)

| Operasi | Host authorization | Hub authorization |
|---|---|---|
| `invite`, `approve`, `reject`, `revoke` | command owner-gated + live callback + channel/account/sender check | binding owner A; `command_request_id` signed/time-limited; no public initiation |
| `ask` tool | `contextVersion:2` factory; `senderIsOwner===true`; `assertInvocationCurrent()` **tepat sebelum side effect**; `before_tool_call` denies otherwise | short-lived one-action grant bound to owner-origin event, target peer, conversation, request ID |
| `ask` fallback | explicit owner command; verify owner and current before HTTP | same grant as above |
| `clarification answer` | host verifies owner and `replyTo`/human reply binding | pending clarification within active conversation; no new peer or topic |
| `answer`/`clarify` from B | signature B, not owner | peer membership, matching request/turn, allowed FSM and quota |

Bila requester identity, live guard, atau grant tidak dapat dibuktikan, **tolak**. `requireAuth: true` sendiri bukan `senderIsOwner` dan API credential instalasi A **tidak membuktikan** owner yang benar-benar mengetik. Respons B harus diperlakukan sebagai untrusted tool result: jangan membiarkannya memicu `ask` lain, membuat invite, atau mengubah target/grant. `before_tool_call` adalah defense in depth, bukan pengganti command/tool guard.

### ADR-009 — Recovery tanpa klaim reasoning persistence (P0)

- Hub menyimpan logical conversation, history, source references, task statuses, outbox. Peer plugin mempunyai *durable local inbox* berisi `messageId → executionState/result` sehingga reconnect tidak selalu mengeksekusi native turn baru. Jika outcome inferensi tidak diketahui setelah crash, tandai `UNKNOWN`/perlu rekonsiliasi; jangan otomatis mengulang dengan `messageId` baru.
- `contextId` tetap per peer+conversation; native task ID tidak tahan restart, menurut dokumentasi native A2A. Native transcript mungkin tersedia jika volume session dipertahankan, tetapi **reasoning in-flight tidak dijanjikan**.
- Lakukan recovery dari transcript native yang valid jika terbukti ada; jika tidak, buat sesi baru dengan summary yang disetujui dan label `context-restored`, bukan berpura-pura reasoning utuh.

### ADR-010 — Quota, biaya, dan stabilitas ingress

- Kuota default **konfigurabel** per peer, owner, conversation: QPS/rate, daily requests, max concurrent, max clarification roundtrip, max input/output, payload size, timeouts. Nilai konkret adalah usulan sampai benchmark.
- Operator B harus mengetahui model/biaya yang akan dipakai dan menyetujui akses inferensi sebelum pairing diaktifkan. Hub hanya mempunyai estimasi biaya kecuali native OpenClaw B memberi usage nyata dan harga provider diketahui.
- **Gunakan domain ngrok stabil** (assigned dev domain untuk pilot) dan validasi HTTP/WSS limits. Di production pilih layanan/plan sesuai SLA; Cloudflare Tunnel/reverse proxy merupakan alternatif. Hub tetap memakai identity peer permanen yang tidak bergantung pada hostname tunnel.

## 12. Data tambahan untuk mutual pairing / proof

Tambahkan migrasi terpisah untuk `pairings` dengan kolom `id, invite_id, owner_id, proposed_peer_id, state, owner_a_key_fingerprint, peer_b_key_fingerprint, b_approved_at, a_approved_at, verification_nonce_hash, expires_at, activated_at, rejected_at, revoked_at`. Persetujuan dapat direkam pada `pairing_approvals` di atas dengan foreign key dari pairing (bukan sekadar invite) untuk mencegah confused-deputy pada redeem/retry. Pastikan `pair_id` unik dan tidak dapat dipindahkan ke owner/peer lain. **Skema SQL sebelumnya adalah DDL konseptual; definisi pairing yang lengkap dan constraint cross-owner harus diselesaikan sebelum migrations dijalankan**.

**Audit minimum:** invite_created(owner identity, channel), pairing_requested(B proof), b_approval_verified, a_approval_verified, pairing_activated, invite_denied, ask_authorized/denied, native_turn_started/completed/unknown, quota_denied, revoked; simpan fingerprint/metadata, bukan token mentah.

**Referensi:** [A2A](https://docs.openclaw.ai/channels/a2a), [Tool plugins](https://docs.openclaw.ai/plugins/tool-plugins), [Tool-policy hooks](https://docs.openclaw.ai/plugins/hooks/tool-policy), [Plugin commands](https://docs.openclaw.ai/plugins/sdk-overview/tools-and-commands), [Device connect (different scope)](https://docs.openclaw.ai/cli/connect).
