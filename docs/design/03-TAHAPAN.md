# 03 — Tahapan Implementasi dan Roadmap

**Status (desain asli):** Usulan urutan pengerjaan | **Catatan:** fase adalah dependency-based, bukan janji durasi.

> **Status implementasi (diperbarui 2026-12-16):** dokumen ini adalah **desain asli** dan dipertahankan sebagai catatan keputusan. Sistemnya sudah dibangun (Hub Go, dashboard, konsol peer, plugin TypeScript, migrasi 0001–0025). Untuk keadaan terkini baca [installation](../installation.md), [configuration](../configuration.md), [architecture](../architecture.md), [upgrading](../upgrading.md) dan [CHANGELOG](../../CHANGELOG.md). Fase 0–6 pada dasarnya sudah dilalui; sisa pekerjaan dan celah yang diketahui (autostart Windows, systemd/launchd, macOS, penandatanganan `SHA256SUMS`) tercatat di [COMPATIBILITY](../policies/COMPATIBILITY.md) dan CHANGELOG.

## Ringkasan

```mermaid
flowchart LR
   F0[0: Discovery + security spike] --> F1[1: Contracts + Hub foundation]
   F1 --> F2[2: Plugin enroll + persistent WSS]
   F2 --> F3[3: Native reader agent + Q&A]
   F3 --> F4[4: Clarification + session durability]
   F4 --> F5[5: Scale + ngrok deployment]
   F5 --> F6[6: Release + operations]
```

## Fase 0 — Discovery & design validation

**Tujuan:** menghilangkan asumsi tentang OpenClaw sebelum menulis production code.

**Pekerjaan**

1. Catat versi OpenClaw yang aktif, sumber instalasi, mode Gateway, channel owner, dan volume data di A & B.
2. Verifikasi Plugin SDK `registerTool`, `registerCli`, `registerService`, serta tool context owner identity pada versi tersebut.
3. Aktifkan A2A native pada lingkungan uji; uji `SendMessage`, reuse `contextId`, bearer per peer, agent binding dan output artifact.
4. Simulasikan restart Gateway B: bedakan persistensi native session vs task cache A2A.
5. Uji sandbox agent read-only dan sumber pengetahuan yang terisolasi.
6. Finalisasi ADR terkait adapter native A2A (jika berhasil) atau Plugin SDK runtime (jika diperlukan), auth dan env.

**Deliverable:** ADR, demo native Q&A A↔B, daftar batas SDK & security test.

**Exit criteria:** owner identity **dan live owner intent** dapat dibuktikan pada command/tool channel aktual (atau fallback owner command); native A2A trust routing reader teruji, tool mutasi gagal, `contextId` valid, dan threat model mutual verification disepakati.

## Fase 1 — Go Hub foundation & data contract

**Tujuan:** membuat control plane sebelum AI/tool runtime dilibatkan.

**Pekerjaan**

- Struktur Go module & interface storage/clock/transport.
- PostgreSQL migration + owner/peer/invite/**pairing approvals**/conversation/turn/message/delivery/audit.
- Schema request/response dan message protocol v1; contract tests.
- Invite generation dengan CSPRNG; simpan hash token; TTL; atomic redeem; audit.
- Authentication peer keypair + challenge/signature; **fingerprint A/B + approval lokal B + approval final A**, short-lived owner grant, revoke.
- HTTP health/readiness + structured logging dengan redaction.
- Authorization middleware server-side dan denial audit.

**Deliverable:** Hub berjalan di lokal dengan tests enroll/revoke/status tanpa OpenClaw.

**Exit criteria:** second redemption gagal, **redeem belum mengaktifkan peer**, B tanpa persetujuan A/B tidak dapat login aktif, revoked peer ditolak, dan public user tidak dapat menginisiasi.

## Fase 2 — Plugin dan onboarding satu perintah

**Tujuan:** membuat pemasangan peer B tanpa modifikasi konfigurasi Hub untuk tiap mesin.

**Pekerjaan**

- Package TypeScript OpenClaw plugin + valid manifest.
- CLI `superlink join <invite-url>` **custom**: verifikasi URL host dan fingerprint A dengan kanal lain, tukar invite menjadi pending pairing, buat/simpan keypair, local consent B, tunggu fingerprint-check + approval A, lalu simpan peer ID aktif.
- `registerService` untuk WSS outbound, heartbeat, reconnect exponential backoff + jitter.
- `superlink status` dan `superlink leave` (hapus credential lokal; server revoke tetap tindakan owner).
- **Owner-gated administrative commands**: invite/approve/reject/revoke. `superlink_ask` sebagai tool hanya aktif bila owner identity + current invocation guard tervalidasi, jika tidak gunakan owner command.
- Uji host + Docker volume; pengendalian UID, permission file, plugin min API version.

**Deliverable:** B/C dapat join sebagai PENDING, owner B+A memberi approval dua sisi sampai ACTIVE, kemudian ONLINE lewat Hub serta reconnect tanpa invite ulang.

**Exit criteria:** ≥5 peer **mutually approved** berhasil aktif/reconnect, tidak ada aktivasi sebelum dual consent, tidak perlu inbound port atau kredensial Super-User.

## Fase 3 — Native OpenClaw read-only Q&A

**Tujuan:** pertanyaan Super-User benar-benar diproses native agent remote.

**Pekerjaan**

- Buat `superlink-reader` agent pada peer (atau route khusus) dengan isolated session/workspace.
- Approved knowledge snapshot/readonly directory; Python adapter bila sumber butuh normalisasi.
- Bridge WSS message → native A2A `SendMessage` dengan `contextId` stabil; parse native answer/artifacts.
- Tool policy allow read only, deny mutation, exec, web, subagents, cron, outbound messaging; **uji bahwa native authenticated A2A caller tidak dapat dialihkan ke agent personal/privileged**.
- Jawaban jika unknown/stale; source attribution / `observedAt`.
- Owner plugin menyampaikan hasil remote secara jelas dan memberi label sumber remote.

**Deliverable:** one-turn dan follow-up Q&A remote berbasis native OpenClaw, tanpa command execution.

**Exit criteria:** pertanyaan ke B dijawab dari data B saja; pemanggilan tool mutasi ditolak dalam tes eksplisit; peer C tak membaca konteks B.

## Fase 4 — Clarification, correlation & durability

**Tujuan:** AI eksternal dapat bertanya balik **tanpa** hak menginisiasi topik baru.

**Pekerjaan**

- State machine `ACTIVE/WAITING_CLARIFICATION/CLOSED/EXPIRED`.
- Output protocol `ANSWER | CLARIFICATION_REQUEST` terkait turn/request.
- Correlation owner chat reply-to / ID task / pending clarification ID.
- Inbound idempotency **di Hub dan durable inbox plugin B**, persistent outbox, ack/resend, unknown-execution reconciliation, dead-letter untuk pesan gagal.
- Conversation TTL, close, reopen by owner only, summary rehydration jika perlu.
- Audit reason code untuk seluruh denial (without leaking secrets).

**Deliverable:** owner↔B clarification multi-turn; durable messages ketika B offline.

**Exit criteria:** dua klarifikasi paralel tak tertukar; duplicate message tidak diproses dua kali; expired conversation menolak B message.

## Fase 5 — Deployment ngrok, load & security

**Tujuan:** memastikan sistem aman pada banyak mesin dan jaringan berbeda.

**Pekerjaan**

- Compose stack Go Hub/PostgreSQL/ngrok, Redis optional; peer-only WSS.
- Stable HTTPS/WSS public hostname via ngrok **assigned dev domain atau reserved domain sesuai plan**, dan cek batas quota jaringan serta rencana migrasi produksi.
- Run tests di mesin/VM/container jaringan terpisah dan NAT.
- 5 → 20 → 50 peer connected; uji load request, reconnect storm, DB pool, message queue backlog.
- Security hardening: replay, impersonation, **fake approvals / forged fingerprints**, expired invite, prompt injection **B→A**, file exfiltration, owner intent bypass, rate/concurrency/cost limits.
- Metrics (active peers, pending deliveries, failed auth, latensi, errors) dan alert.

**Deliverable:** staging deployment dengan 20 peer simulasi dan ≥ 2 OpenClaw native nyata.

**Exit criteria:** seluruh P0 security cases lulus dan SLO kandidat Fase 5 tercapai dalam load test (lihat goals/testing).

## Fase 6 — Rilis dan operasi

**Tujuan:** bisa dikelola tanpa selalu masuk ke container/mesin peer.

**Pekerjaan**

- Release plugin versi pin yang kompatibel; prosedur install & update; checksum/signature artifact.
- CI: lint, unit, contract, integration, E2E, security gates; migration plan dan backup.
- Dokumen operator: rotate keys, revoke, peer offline, expiry, incident.
- Runbook restart Gateway, Hub, ngrok; test rollback serta restore DB.
- Penilaian risiko data sharing, retention, audit permissions.

**Deliverable:** release candidate dengan version matrix, release notes, runbooks, test evidence.

**Exit criteria:** bisa enroll peer baru dan recover dari restart ngrok/Hub tanpa bantuan pengembang, selama URL publik tetap dapat dijangkau.

## Urutan implementasi minimum (Vertical slice)

> Vertical slice paling awal adalah **security-first**: `owner command → Hub invite → B pending + verifies A + local approve → A verifies B + final approve → ACTIVE → owner ask → native reader → answer`. Jangan demo jaringan aktif yang melompati approval dua pihak.

| Iterasi | Skema | Output demo |
|---|---|---|
| 1 | A + Hub + B di dev | Satu read-only pertanyaan terjawab |
| 2 | Enrollment | B install/join invite sekali |
| 3 | Clarification | B bertanya, A menjawab, B melanjutkan |
| 4 | Multi-peer | B/C/D/E/F register & routing |
| 5 | Reliability | Offline/reconnect, restart, revoke |
| 6 | Production readiness | Ngrok URL, secrets, test reports, audit |

## Definition of block / stop-ship

Jangan naik fase/rollout jika ada salah satu: peer eksternal dapat memulai task; peer dapat mengeksekusi shell/write; owner spoofing; cross-peer knowledge leakage; invite dapat diredeem lebih dari sekali; revoke tidak efektif; pesan pribadi/secrets keluar lewat response; context B/C tertukar.

**Lanjutan:** [04-TARGET-GOALS.md](04-TARGET-GOALS.md)

## Revisi roadmap v0.2 — gerbang keamanan native-first

**Prinsip urutan baru:** keamanan inisiasi/pairing harus siap **sebelum** membuka jalur A2A antar Gateway; bukan fitur yang ditambahkan setelah koneksi berjalan.

### Gate P0-A: buktikan host owner, native A2A dan isolasi

- Catat versi binary OpenClaw A dan B + commit/build, `registerCommand` owner identity `assertOwnerCurrent`, `commands.ownerAllowFrom`, tool factory `contextVersion:2` + `senderIsOwner` + `assertInvocationCurrent`, serta hook `before_tool_call` pada channel WhatsApp/Telegram/chat yang benar-benar digunakan.
- Uji hasil owner, public DM, group member, sender unknown, sesi lama, subagent, cron, tool result mengandung prompt injection, dan setelah restart. Hanya owner-initiated event diberi grant yang tidak dapat diambil model.
- Buktikan channel A2A `SendMessage` ke **agent reader khusus** dan `GetTask` memisahkan B dari agent personal. Default A2A authenticated peer dianggap trusted caller: jika privilege separation tidak terbukti, **STOP**.
- **Fallback:** hanya command owner-gated jika tool-scoped owner identity belum terpercaya pada runtime; tidak boleh mempertahankan `superlink_ask` otomatis tanpa bukti.

### Gate P0-B: mutual-pairing vertical slice

- Owner membuat link single-use melalui command; tidak ada public/group delivery.
- B menebus → `PENDING`, memverifikasi fingerprint A lewat jalur kedua, melakukan local approval bertanda tangan.
- Owner melihat fingerprint B, memverifikasi dengan pemilik B lewat jalur kedua, dan menjalankan `/superlink approve` dengan live owner guard.
- Hub baru mengaktifkan credential peer setelah **kedua approval valid**. Keduanya dapat reject/revoke.
- Uji invite dicuri, fingerprint ditukar, replay signed approval, approval pihak yang salah, dan time-of-check/time-of-use.

### Gate P0-C: conversation, recoverability dan untrusted responses

- OpenClaw B menerima pertanyaan melalui native A2A dan `contextId` (bukan API AI custom).
- B hanya boleh `ANSWER`/`CLARIFICATION_REQUEST` untuk turn aktif. Respons B masuk ke A sebagai *untrusted data*; tidak boleh menghasilkan request ke peer lain tanpa owner-origin intent baru.
- Tambahkan durable inbox di B: execution state `RECEIVED/RUNNING/COMPLETED/UNKNOWN`; setelah crash `UNKNOWN` diblok dari auto-rerun sampai rekonsiliasi.
- Sediakan handoff summary transparan bila session native tidak dapat di-attach kembali.

### Gate P1-D: pilot multi-peer dan deployment

- Kuota per peer/owner: rate, concurrency, daily request, reply/clarification ceilings, operator B consent terhadap biaya.
- ngrok harus menggunakan hostname stabil yang diuji pada restart; production ingress bisa diganti tanpa mengubah identitas peer.
- Pengujian ≥5 peer nyata + 20/50 koneksi simulasi (tidak menyatakan setara 50 AI inference).

**Urutan release acceptance:** P0-A → P0-B → P0-C → P1-D → deployment. Owner-only dan mutual approval **tidak bisa didefer ke sprint sesudah MVP**.
