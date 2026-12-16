# Ops — Management Report (SuperLink)
- `cron/management-report-cron-message.txt` — prompt cron host-a (id abcccdf3-…, Jumat 05:00 WIB, agen superuser, Enterprise).
- `cron/send_extra.sh` — job command 3316f845-… (Jumat 05:10) kirim PDF terbaru ke penerima tambahan (ubah nomor di `--target`).
- `cron/apply.sh` — terapkan ulang keduanya ke container. Jalankan `openclaw` di container SELALU sebagai `-u openclaw`.
- `host-b-skill/` — salinan skill `management-report-team` dari host-b (`/home/support/.openclaw/workspace/skills`), tanpa folder reports, + `management_report_history.json` (histori tren 2 bulan; snapshot terbaru berasal dari run nyata).
- State cron hidup di volume Docker `openclaw_state` (sqlite); jangan `docker compose down -v`.
- `install/install-hub.*` dan `install/install-peer.*`: pemasang native (Hub; peer + plugin). Lihat [docs/installation.md](../docs/installation.md).
- `peer/`: unit systemd dan contoh env peer (`superlink-peer.env.example`).
- `admin/AGENTS.md`: instruksi agent admin.
