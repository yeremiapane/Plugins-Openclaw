# OpenClaw SuperLink — Dokumen Diskusi & Rencana Implementasi

**Versi dokumen:** 0.2 (revisi arsitektur native-first + mutual verification)  
**Tanggal:** 19 Oktober 2026  
**Status:** desain asli (catatan keputusan). Sistem **sudah dibangun**; keadaan terkini ada di [docs/README.md](../README.md).

> **Yang berbeda dari desain:** Redis dan adapter Python pengetahuan tidak dibangun; ditambahkan dashboard admin, konsol lokal peer, kebijakan lokal peer, dan pemasang native tanpa Docker.

## Tujuan paket

Mendefinisikan sistem **satu OpenClaw Super-User → banyak OpenClaw eksternal independen** (5, 20, 50, atau lebih) yang dapat didaftarkan melalui tautan undangan dan plugin. Hanya Super-User yang dapat memulai pertanyaan. Peer eksternal dapat **menjawab dan meminta klarifikasi terikat percakapan aktif**, tetapi **tidak dapat memulai percakapan**, mengeksekusi tugas baru, atau memodifikasi data atas nama Super-User. Jawaban menggunakan engine, sesi, dan pengetahuan yang telah diizinkan pada OpenClaw masing-masing.

## Indeks dokumen

| Urutan | Dokumen | Fokus |
|---|---|---|
| 01 | [01-OVERVIEW.md](01-OVERVIEW.md) | Definisi produk, arsitektur, batasan, aturan percakapan, peran stack |
| 02 | [02-RENCANA-AWAL.md](02-RENCANA-AWAL.md) | Analisis kebutuhan, keputusan desain, modul, database, API, protokol dan pekerjaan awal |
| 03 | [03-TAHAPAN.md](03-TAHAPAN.md) | Roadmap bertahap, dependensi, deliverable, exit criteria |
| 04 | [04-TARGET-GOALS.md](04-TARGET-GOALS.md) | Sasaran, KPI, SLO awal, acceptance criteria, Definition of Done |
| 05 | [05-TESTING.md](05-TESTING.md) | Unit/integration/E2E, keamanan, performa, recovery, test matrix |
| 06 | [06-DEPLOYMENTS.md](06-DEPLOYMENTS.md) | Local/Docker, ngrok publik, enrollment mesin lain, operasi dan rollback |

## Keputusan yang telah disepakati

1. **Satu Super-User** adalah otoritas yang dapat memulai pertanyaan; banyak OpenClaw eksternal terdaftar.
2. OpenClaw eksternal **read-only terhadap sumber pengetahuan yang secara eksplisit diizinkan** di mesin masing-masing; tidak diberi shell, write, edit, task execution ataupun peer-to-peer send via SuperLink.
3. Peer eksternal **boleh meminta klarifikasi**, tetapi hanya sebagai child message dari task/conversation yang dimulai oleh Super-User dan masih aktif.
4. Setiap Gateway OpenClaw independen; **tidak** memerlukan public IP/port inbound di peer. Peer membuat koneksi **outbound WSS** ke Hub.
5. Installer/plugin dan link undangan mempermudah pendaftaran; undangan **single-use, short-lived** hanya memulai proses pairing, **tidak mengaktifkan koneksi** sebelum pemilik B dan Super-User A sama-sama memverifikasi identitas dan memberi persetujuan eksplisit.
6. Engine agent/skills/session serta **A2A native OpenClaw** tetap digunakan. SuperLink hanya menambah enrollment dua pihak, relay transport, pemetaan session, authorization, audit, kuota, dan durabilitas; **tidak menjalankan model AI alternatif**.
7. **Tech stack:** Go untuk Hub; Python untuk *opsional* knowledge adapter read-only; TypeScript untuk plugin native OpenClaw (mengikuti SDK); PostgreSQL sumber data; Redis opsional untuk presence/fan-out; Docker Compose; ngrok untuk alamat HTTPS/WSS publik Hub.

## Keputusan teknis penting / asumsi

- Rencana awal menghubungkan plugin remote ke **channel A2A native lokal** (`POST /a2a/v1`), menggunakan bearer token *khusus dari plugin lokal* dan `contextId` yang stabil. Dalam spike pertama, verifikasi kompatibilitas API, routing ke agent `superlink-reader`, serta isolasi sesi. Jika integrasi lokal tidak sesuai dengan versi OpenClaw yang terpasang, pilih **OpenClaw Plugin SDK runtime agent** sebagai adapter, **bukan** membuat AI kedua. Catat hasil spike sebagai ADR.
- Native A2A saat dicek mendukung text/JSON dan `contextId`, tetapi **task store in-memory**, **tanpa push notification** dan **tanpa multi-tenant routing**. Karena itu task/delivery status harus persisten di Hub, dan klarifikasi asinkron dibuat pada protokol SuperLink.
- Go, Python, dan plugin TypeScript berada pada **tiga tanggung jawab berbeda**. Tidak ada kewajiban Python hadir di tiap peer pada MVP; Python hanya digunakan bila membutuhkan adapter pengetahuan terstruktur.
- **Read-only bukan berarti “boleh membaca semua informasi mesin B”.** B hanya menjawab dari workspace snapshot atau endpoint data yang pemilik B setujui, termasuk metadata sumber dan waktu pembaruan.
- **ngrok mengekspos Hub saja** dengan hostname stabil yang sudah dimiliki akun; jangan mengekspos Gateway/control UI, database, Redis, atau API pengetahuan lokal ke internet. Untuk produksi, evaluasi SLA ngrok atau Cloudflare Tunnel/reverse proxy yang aman.

## Urutan pembacaan

Mulai dari **Overview → Rencana Awal → Tahapan → Goals → Testing → Deployments**. Developer dapat menggunakan `02-RENCANA-AWAL.md` sebagai backlog awal dan `05-TESTING.md` sebagai kontrak penerimaan teknis.

## Referensi resmi yang diperiksa

- [OpenClaw A2A channel](https://docs.openclaw.ai/channels/a2a)
- [OpenClaw Plugin SDK — infrastructure](https://docs.openclaw.ai/plugins/sdk-overview/infrastructure)
- [OpenClaw Plugin SDK — tools and commands](https://docs.openclaw.ai/plugins/sdk-overview/tools-and-commands)
- [OpenClaw plugins install](https://docs.openclaw.ai/cli/plugins/install)
- [OpenClaw tool and agent permissions](https://docs.openclaw.ai/gateway/security/tool-permissions)
- [OpenClaw workspace access](https://docs.openclaw.ai/gateway/sandboxing/workspace-access)
- [ngrok Linux agent](https://ngrok.com/download/linux)
- [ngrok Docker agent](https://ngrok.com/download/docker)

> **Catatan:** perintah `openclaw superlink ...` kini ada (plugin dipasang dari `.tgz` rilis). Nama npm `@your-org/openclaw-superlink` dan domain pada dokumen ini hanya contoh; paket belum dipublikasikan ke registry. Versi Plugin SDK dan konfigurasi agent harus diuji pada **versi OpenClaw aktual** sebelum diimplementasikan.

## Revisi v0.2 — keputusan wajib (19 Oktober 2026)

**Prioritas prinsip:** native-first (bukan reimplementasi OpenClaw), dua verifikasi pemilik, owner-only initiation, reader isolation dan fail-closed.

1. **Owner A adalah satu-satunya penerbit kode undangan dan penyetuju akhir.** Administrative command `/superlink invite|approve|reject|revoke` adalah *command rancangan plugin* yang harus memakai host-authoritative owner identity + guard saat eksekusi; `requireAuth` sendiri **tidak sama dengan owner-only**. Kode undangan disampaikan di channel privat/CLI terautentikasi, tidak diposting di group/public chat.
2. **Mutual verification & approval wajib:** B harus memverifikasi fingerprint identitas A dan memberikan persetujuan lokal; A harus memverifikasi fingerprint identitas B dan menyetujui. Verifikasi fingerprint/SAS sebaiknya lewat kanal terpisah yang dipercaya, bukan hanya mengandalkan link undangan. **Redeem invite ≠ connected/active.**
3. **A2A native tetap menjalankan percakapan** (`SendMessage`, `GetTask`, `contextId`). Agent `superlink-reader` dengan workspace serta tools read-only adalah boundary eksplisit. **Authenticated A2A peer dianggap trusted caller oleh channel**; authorization/sandbox dan routing agent wajib diuji di versi OpenClaw aktual.
4. **Tool `superlink_ask` harus dibuktikan owner-scoped pada runtime dan kanal yang digunakan.** SDK baru mendokumentasikan `registerTool(contextVersion:2)`, `senderIsOwner`, dan `assertInvocationCurrent`; fallback ke command-only apabila bukti runtimenya belum kuat. Owner identity dan owner intent dibedakan; respons dari B adalah data tidak tepercaya.
5. **Percakapan persisten bersifat logis**, bukan jaminan melanjutkan internal reasoning saat Gateway B restart. DB Hub menyimpan state/riwayat, plugin menggunakan local durable inbox dan resumable summary; task cache native A2A bersifat in-memory.
6. **Quota & budget:** tiap inferensi di B dapat memakai token/biaya milik B; wajib ada rate/concurrency/request limit, consent biaya operator B, dan metrik usage bila tersedia.

### Release blockers utama

- Tidak bisa membuktikan owner request context + guard untuk jalur yang digunakan.
- Satu pihak belum menyetujui pairing atau fingerprint tidak cocok tetapi Hub mengaktifkan peer.
- Reader agent dapat memanggil write/exec, mengakses sesi personal, atau responder B dapat menginisiasi request baru.
- Prompt injection B→A dapat memicu tool atau akses cross-peer tanpa permintaan owner baru.
- Hub tidak dapat merekonsiliasi delivery setelah restart sehingga terjadi pengulangan inferensi tidak terkendali.

### Dokumen dan referensi yang ditambahkan

- [Owner tool lifecycle](https://docs.openclaw.ai/plugins/tool-plugins)
- [Hook requester identity / tool policy](https://docs.openclaw.ai/plugins/hooks/tool-policy)
- [Plugin commands & owner guard](https://docs.openclaw.ai/plugins/sdk-overview/tools-and-commands)
- [A2A native](https://docs.openclaw.ai/channels/a2a)
- [Native device join-code: **berbeda** dari SuperLink pairing](https://docs.openclaw.ai/cli/connect)
- [ngrok plan dan static development domain](https://ngrok.com/pricing)

> **Catatan:** `/superlink ...`, API Hub, payload pairing, dan relay kini diimplementasikan; yang berlaku adalah kode dan [configuration](../configuration.md). Contoh kode konfigurasi adalah blueprint yang perlu diuji pada OpenClaw versi target. Ketentuan persetujuan dua pihak merupakan **fitur custom SuperLink**; pairing native `openclaw connect` bukan pengganti A2A multi-Gateway independen.
