# Kebijakan Penghentian Fitur

## Prosedur

1. **Umumkan** pada rilis MINOR: tandai di dokumentasi, tulis di CHANGELOG bagian *Deprecated*, dan bila
   memungkinkan keluarkan peringatan satu kali di log (tanpa membocorkan nilai).
2. **Masa tenggang:** minimal **dua rilis MINOR** *dan* **90 hari**, mana yang lebih lama.
3. **Hapus** hanya pada rilis MAJOR berikutnya, tercatat di *Removed* dan [upgrading](../upgrading.md).
4. Penghentian yang diminta keamanan boleh dipercepat; alasannya dicatat di bagian *Security*.

## Daftar saat ini

| Fitur | Pengganti | Status |
|---|---|---|
| Variabel `OPENCLAW_SUPERLINK_*` | `SUPERLINK_*` (peer: `SUPERLINK_PEER_CONFIG_DIR`, `SUPERLINK_PEER_HUB_URL`) | *Deprecated* sejak 1.27.0, masih dibaca; dihapus paling cepat di 2.0.0 |
| `superlink-peer join --token <T> --hub <URL>` | `superlink-peer join <KODE sl1>` dari dashboard | masih didukung; belum dijadwalkan dihapus |
