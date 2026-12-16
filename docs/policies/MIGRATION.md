# Migrasi Konfigurasi dan Database

Ringkasan kebijakan. Langkah rinci per versi ada di [docs/upgrading.md](../upgrading.md).

## Database

- Migrasi SQL berurutan di `apps/hub/migrations` (`0001` … `0025`), tertanam di binary Hub dan berjalan
  **otomatis saat Hub start** (log `migrations applied`). Tidak ada langkah manual.
- Migrasi bersifat **maju dan aditif** dalam satu MINOR; tidak ada migrasi turun otomatis.
  Mundur ke versi lama berarti memulihkan dari cadangan ([restore runbook](../../deploy/runbooks/restore.md)).
- **Selalu cadangkan sebelum upgrade.** Jangan pernah `docker compose down -v` pada upgrade.
- Hub baru dengan skema lebih tinggi tidak boleh dijalankan lagi memakai Hub lama pada database yang sama
  tanpa memulihkan cadangan.

## Konfigurasi

- Setiap perubahan nama/format variabel dicatat di CHANGELOG (*Changed*/*Deprecated*) dan
  [upgrading.md](../upgrading.md). Nama lama dipertahankan sebagai cadangan sesuai [DEPRECATION](DEPRECATION.md).
- File `hub.env`/`dashboard.env`/`service.env` yang dibuat pemasang **tidak pernah ditimpa**; pemasang berhenti bila
  sudah ada. Migrasi file ini dilakukan manual mengikuti upgrading.md.
- File konfigurasi peer (`peer.json`, `local-policy.json`) dibaca dengan toleransi terhadap field baru.
