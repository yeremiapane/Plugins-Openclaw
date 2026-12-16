# Kompatibilitas

Hanya yang **sudah diuji** yang ditulis sebagai didukung. Sisanya ditandai jelas.

## Komponen

| Komponen | Teknologi | Syarat |
|---|---|---|
| Hub | Go 1.26 | PostgreSQL 14+ |
| Dashboard (BFF + UI) | Go 1.26, React/Vite (UI ditanam ke binary) | listener admin Hub dengan mTLS |
| Konsol peer | Go 1.26, tanpa dependensi | berjalan di mesin peer, loopback |
| Plugin `openclaw-superlink` | TypeScript, Node.js >= 22 | OpenClaw atau Hermes |

## AI agent / runtime

| Runtime | Status | Catatan |
|---|---|---|
| OpenClaw (container resmi) | **diuji** end-to-end | A2A native di port internal 18789; pasang plugin sebagai user `openclaw` |
| Hermes (Docker) | **diuji** | `SUPERLINK_RUNTIME=hermes`; peer dijalankan lewat skrip/ service s6 |
| Server Linux biasa (tanpa agent bawaan) | diuji sebagian | lihat [installation 2.4c](../installation.md) |
| Agent lain | tidak didukung | tambahkan lewat issue bila ada kebutuhan |

## Sistem operasi

| OS | Hub/dashboard | Peer/plugin | Catatan |
|---|---|---|---|
| Linux (Debian, container) | **diuji**: `setup` penuh + Hub + dashboard | tes plugin lulus | systemd belum dijalankan sungguhan |
| Windows 11 | **diuji**: `setup`, Hub, dashboard | diuji | autostart (kunci Run `HKCU`) belum diuji; 5 tes plugin gagal karena path |
| macOS | **belum diuji** | **belum diuji** | file launchd dibangkitkan tetapi belum dijalankan |

## Matriks versi (diisi tiap rilis)

| Hub | Peer yang kompatibel | Migrasi DB terakhir |
|---|---|---|
| 1.27.0 | 1.27.x | 0025 |
| Unreleased (1.28.0) | 1.27.x dan 1.28.x (diharapkan; verifikasi sebelum rilis) | 0025 |

Aturan: Hub baru melayani peer dalam MAJOR yang sama ([API_VERSIONING](API_VERSIONING.md)).
