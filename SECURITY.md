# Kebijakan Keamanan

## Melaporkan kerentanan

**Jangan** membuat Issue publik untuk kerentanan. Gunakan salah satu:

1. **GitHub Private Vulnerability Reporting:** tab *Security* pada repositori, lalu *Report a vulnerability*.
2. Hubungi pemilik repositori secara privat melalui kanal resmi organisasi Anda.

Sertakan: versi (`VERSION`), komponen (Hub/dashboard/plugin/konsol peer), langkah reproduksi, dan dampak.
Jangan sertakan rahasia produksi nyata (token, kunci, isi percakapan); gunakan nilai uji.

## Target waktu tanggapan

| Tahap | Target |
|---|---|
| Konfirmasi laporan diterima | 3 hari kerja |
| Penilaian awal dan tingkat keparahan | 7 hari kerja |
| Perbaikan untuk tingkat Kritis/Tinggi | 30 hari (rilis PATCH) |
| Pengumuman publik | setelah perbaikan tersedia; pelapor dikreditkan bila bersedia |

Target ini adalah niat baik, bukan jaminan kontrak.

## Versi yang mendapat perbaikan keamanan

| Versi | Status |
|---|---|
| Rilis MINOR terbaru (`1.x` saat ini) | didukung penuh |
| Satu rilis MINOR sebelumnya | hanya perbaikan keamanan Kritis/Tinggi |
| Lebih lama | tidak didukung; upgrade |

## Model ancaman singkat

- Hanya owner yang dapat memulai percakapan; peer hanya menjawab/meminta klarifikasi dalam giliran aktif.
- Pairing wajib persetujuan dua pihak dengan fingerprint terverifikasi; semua otorisasi fail-closed.
- Listener admin Hub hanya loopback/jaringan privat dan **wajib mTLS**.
- Kemampuan berbahaya di peer (`SKILL_WRITE`, `AGENT_ADMIN`) hanya dapat dinyalakan dari mesin peer itu sendiri.
- Rilis biner diverifikasi dengan `SHA256SUMS` (belum ditandatangani; lihat [docs/policies/RELEASE_POLICY.md](docs/policies/RELEASE_POLICY.md)).

## Kebijakan pembaruan keamanan

Perbaikan keamanan dirilis sebagai PATCH dengan entri di bagian **Security** pada [CHANGELOG.md](CHANGELOG.md).
Bila perbaikan mengetatkan konfigurasi yang sebelumnya tidak aman, hal itu dijelaskan di
[docs/upgrading.md](docs/upgrading.md).
