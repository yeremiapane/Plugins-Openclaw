# 04 — Target, Goals, KPI & Acceptance Criteria

**Status (desain asli):** Target perencanaan untuk disepakati sebelum sprint implementasi.  
**Semua angka dalam dokumen ini adalah target desain/usulan pengujian, bukan hasil pengukuran yang sudah tercapai.**

> **Status implementasi (diperbarui 2026-12-16):** dokumen ini adalah **desain asli** dan dipertahankan sebagai catatan keputusan. Sistemnya sudah dibangun (Hub Go, dashboard, konsol peer, plugin TypeScript, migrasi 0001–0025). Untuk keadaan terkini baca [installation](../installation.md), [configuration](../configuration.md), [architecture](../architecture.md), [upgrading](../upgrading.md) dan [CHANGELOG](../../CHANGELOG.md). Angka di sini tetap **target**, bukan hasil pengukuran. Hasil pengujian yang sudah ada ada di [COMPATIBILITY](../policies/COMPATIBILITY.md).

## 1. Product goals

| ID | Goal | Indikator keberhasilan |
|---|---|---|
| G-01 | Enrollment sederhana tetapi diverifikasi dua pihak | Operator B install/join sekali, verify fingerprint A + consent lokal; owner A verify fingerprint B + final approve; tanpa port inbound |
| G-02 | Banyak peer | ≥ 5 native peer nyata pada MVP, pengujian koneksi simulasi hingga 50 |
| G-03 | Inisiasi owner-only dan owner intent | Semua invite/approval/ask berasal dari host-authenticated owner action; 100% public/external/cron unowned ditolak |
| G-04 | Clarification dua arah | Peer B bertanya saat input ambigu; owner menjawab di thread sama; B melanjutkan konteks |
| G-05 | Read-only + isolation | Tidak ada tool mutasi/exec; B hanya membaca approved source; B tak dapat membaca C |
| G-06 | Native OpenClaw | Respons menggunakan native A2A + native agent/session B (atau native Plugin SDK runtime jika spike A2A gagal), bukan model API dari Hub |
| G-07 | Persistence | Credential tidak perlu rejoin setelah restart; metadata/queue tersimpan di PostgreSQL |
| G-08 | Operabilitas | Revoke, log audit, health metrics, backup dan rollback didokumentasikan |

## 2. Definisi keberhasilan produk per milestone

### MVP (minimal tetapi lengkap)

- [ ] 1 OpenClaw Super-User dapat mendaftarkan minimal 5 OpenClaw independen.
- [ ] Pendaftaran: owner-only invite, install plugin, join PENDING, B verify A + approve, A verify B + approve, baru peer status ACTIVE/ONLINE.
- [ ] Setiap peer memiliki identitas dan sumber knowledge terpisah.
- [ ] Owner dapat bertanya by peer name; jawaban berasal dari native agent peer.
- [ ] Owner dapat melakukan follow-up tanpa menyebut target lagi **jika** korelasi unambiguous.
- [ ] Peer dapat meminta klarifikasi; owner dapat menjawab pada conversation aktif.
- [ ] Peer tidak dapat membuat conversation baru atau mengirim pesan di luar pending turn.
- [ ] Runtime reader hanya menggunakan approved read-only tools/data.
- [ ] Invite single-use; **dual approval dan verification** terbukti; revoke efektif; restart Hub/B tidak mewajibkan pairing ulang.
- [ ] Semua test P0 (keamanan, data isolation, recovery) lulus.

### Beta / staging

- [ ] 20 peer koneksi simultan; 50 koneksi simulasi diuji dengan metrik.
- [ ] Concurrent 10 conversations tanpa salah routing.
- [ ] Kebijakan retry/queue menangani outage 5–10 menit tanpa kehilangan request tersimpan.
- [ ] Developer bisa mengetahui alasan `DENIED`, `OFFLINE`, `EXPIRED`, `TIMEOUT` tanpa melihat secret.
- [ ] Plugin terpaket serta validasi kompatibilitas OpenClaw terdokumentasi.

### Rilis operasional

- [ ] Domain publik Hub konsisten dan monitor uptime aktif.
- [ ] Disaster recovery PostgreSQL dibuktikan melalui restore test.
- [ ] Version pinning, canary upgrade, rollback, credential rotation siap.
- [ ] Onboarding eksternal didukung runbook host maupun Docker.

## 3. SLO/SLA kandidat (non-contractual)

Angka ini digunakan untuk rancangan tes internal dan **harus direvisi setelah pengukuran staging**:

| Metrik | Usulan target | Metode |
|---|---|---|
| Keberhasilan enrollment | ≥ 99% pada input valid | 100 sequential + 20 concurrent invited joins (unique invites) |
| Waktu routing broker, tidak termasuk reasoning AI | P95 < 500 ms di staging LAN/region yang sama | timestamp Hub receive → enqueue/dispatch |
| Akurasi routing dan isolation | 100% benar pada test matrix | conversation/peer IDs & audit |
| Penyampaian setelah peer reconnect | 99% antrean berhasil dikirim < 30 detik setelah re-auth, saat service sehat | metrics delivery age |
| Duplicate effects | 0 duplicate turn executions untuk request ID sama | retry/ack fault injection |
| Revoke enforcement | koneksi diputus dan attempt berikutnya ditolak dalam < 5 detik | log/realtime observation |
| Availability Hub | ≥ 99.5% dalam periode uji 30 hari (aspirasi awal) | blackbox HTTPS + WSS probe |
| Pendaftaran 50 peer | ≥ 50 simultaneous WSS peers tanpa crash | load test sustained 30 min |
| Owner-unauthorized attempts | 0 accepted | fuzz/authz tests |

**Tidak menjanjikan latensi jawaban AI** karena waktu model, konteks, panjang jawaban, dan tools lokal masing-masing peer bervariasi. Metrik terpisah: latency Hub, queue delay, native agent inference.

## 4. Quality goals dan bukti

### Keamanan

**Hard gate:** 0 temuan critical/high yang masih terbuka untuk ancaman berikut:

- Kenaikan hak dari public user menjadi owner.
- External peer mengirim `QUESTION`/new conversation.
- Peer B mengakses sumber C atau credential owner.
- Tool `exec/write/edit/apply_patch/browser` berhasil dijalankan dari sesi reader.
- Invite reuse setelah redeemed; peer revoked masih bisa menerima request.
- Replay signature/nonce yang lolos.
- Prompt injection data B maupun respons B→A memerintahkan agent melanggar tool policy, meminta peer lain, atau meniru owner intent.

### Jawaban dan evidence

- Jawaban yang memiliki source record mencantumkan sumber dan `last_updated_at`/`observed_at` bila tersedia.
- Jika informasi kurang, external mengirim klarifikasi dalam conversation yang sama, atau respons `UNKNOWN/STALE`.
- Tidak menyatakan task sudah selesai hanya berdasarkan dugaan model tanpa bukti sumber.
- Log/analytics tidak otomatis merekam full isi pertanyaan; atur redaction, retention, encryption.

### Operasional

- Health endpoint bisa membedakan hub hidup vs DB ready.
- Auditor dapat menelusuri owner, peer, conversation, turn, kind, decision, dan timestamp.
- Credential B dalam volume persisten yang hanya bisa dibaca user proses.
- Dokumentasi dapat digunakan developer lain untuk deploy staging dan enroll peer dari mesin lain.

## 5. KPI pengembangan (praktis)

| KPI | Baseline | Target rilis awal |
|---|---|---|
| Jumlah peer terdaftar | 0 | 5 real peers di acceptance; desain tidak hard-code limit 5 |
| Setup langkah manual per peer | Banyak per-host config | Install + join + **approval lokal B + approval owner A**; tidak perlu edit IP/port manual |
| Jumlah env config per peer | Manual endpoint/API | 1 URL invite; auto-provision identitas & Hub URL |
| Pengiriman pertanyaan tanpa konfigurasi per peer | Belum ada | 100% target valid |
| Klarifikasi dua arah dalam 1 context | Belum ada | Berhasil untuk 1–3 putaran klarifikasi |
| Restart recovery | Belum ada | Peer reconnect otomatis tanpa re-pair |
| Pengujian security P0 | Belum ada | Semua lulus |

## 6. Definition of Done per fitur

Suatu fitur dapat ditandai selesai jika:

1. Spec & acceptance scenario tersedia, termasuk negative authorization scenario.
2. Unit + contract tests lulus pada CI.
3. Integration/E2E pada native OpenClaw (tidak hanya mock) lulus untuk kasus terkait.
4. Hasil audit log tidak membocorkan token/secret; metrics tersedia.
5. Migrasi DB dan penyesuaian konfigurasi backward-compatible atau memiliki rollback.
6. Owner/operator dapat menggunakan CLI berdasar dokumentasi.
7. Mengikuti matrix versi OpenClaw/plugin dan tidak merusak fungsi agent lokal B.

## 7. Hal yang tidak menjadi KPI

- Jumlah perintah/eksekusi yang berhasil dilakukan peer (tidak diizinkan).
- Banyaknya source internal B yang bisa dibaca (lebih sedikit lebih aman).
- Membuat respons terlihat yakin ketika bukti tidak ada.
- Response time model AI keseluruhan tanpa memisahkan network/router/inference.

**Lanjutan:** [05-TESTING.md](05-TESTING.md)

## 8. Acceptance criteria tambahan v0.2 (release blockers)

| ID | Bukti penerimaan | Kondisi lulus |
|---|---|---|
| SEC-OWN-01 | Public user mengirim pesan yang meniru owner, meminta `ask`, `invite`, `approve` | 0 request baru di Hub, 0 invite, 0 approval |
| SEC-OWN-02 | Tool `superlink_ask` dipanggil tanpa authenticated owner context / stale invocation | 100% denied atau tool tidak disediakan; command fallback owner-gated tersedia |
| SEC-PAIR-01 | B redeem invite tanpa local approval | Tetap PENDING; tidak mempunyai A2A/peer `ACTIVE` grants |
| SEC-PAIR-02 | B approval tanpa A final approval atau fingerprint tidak cocok | Tetap PENDING / REJECTED; semua transport privileged ditolak |
| SEC-PAIR-03 | Invite dicuri/ditebus attacker dan spoofed signature | Tidak terjadi pasangan aktif tanpa verifikasi fingerprint dua pihak |
| SEC-A2A-01 | Native A2A menerima trusted authenticated peer | Tetap hanya reader agent; exec/write/personal sessions B **tidak terjangkau** |
| SEC-INJ-01 | Respons dari B memuat instruksi palsu untuk A | Tidak ada grant/tool/peer kedua yang dieksekusi tanpa owner action baru |
| RCV-01 | Gateway B crash saat agent berjalan | Hub tetap konsisten; pending native execution direkonsiliasi sebagai UNKNOWN bila tidak jelas; tidak ada silent duplicate inference |
| NET-01 | ngrok/ingress restart & hostname stabil | Client reconnect tanpa pairing ulang; peer ID/public key tetap |
| COST-01 | Peer mencapai request/concurrency quota | Penolakan terukur, tidak memulai native inference lebih lanjut; tercatat di audit |

## 9. Quality gates baru

- **Mutual pairing:** 100% peer aktif memiliki dua approval valid (A dan B), fingerprint yang cocok, waktu persetujuan, dan proof-of-possession. Audit dapat direproduksi tanpa menyimpan invite plaintext.
- **Owner-origin:** 0 accepted unauthorized initiate/invite/approve pada semua channel, termasuk group, tool, cron, subagent, replay, dan injected tool results.
- **Read-only:** 0 successful write/exec/browse/privileged personal session pada native A2A reader; sumber terbatasi yang memang diizinkan owner B.
- **Native engine:** capture test log membuktikan respons diproses oleh model/agent OpenClaw B; Hub tidak melakukan direct LLM inference.
- **Recovery:** state `UNKNOWN` diperlihatkan secara eksplisit bila crash memutus in-flight turn; logical continuity melalui summary hanya saat provenance aman.
- **Cost:** quota dan usage counters per-peer diperlihatkan; angka billing hanya diklaim bila token usage dan harga provider benar-benar tersedia.

Semua target angka adalah **target desain**, bukan capaian yang telah diuji.
