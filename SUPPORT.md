# Dukungan

| Kebutuhan | Ke mana |
|---|---|
| Cara memasang/mengonfigurasi | [docs/installation.md](docs/installation.md), [docs/configuration.md](docs/configuration.md) |
| Ada yang tidak jalan | [docs/troubleshooting.md](docs/troubleshooting.md), lalu runbook di [deploy/runbooks/](deploy/runbooks/) |
| Upgrade/rollback | [docs/upgrading.md](docs/upgrading.md), [deploy/runbooks/rollback.md](deploy/runbooks/rollback.md) |
| Bug | GitHub Issues, template *Bug report* |
| Permintaan fitur | GitHub Issues, template *Feature request* |
| Pertanyaan umum | GitHub Discussions (bila diaktifkan) atau Issues dengan label `question` |
| Kerentanan keamanan | **bukan** Issue: lihat [SECURITY.md](SECURITY.md) |

## Sebelum melapor bug

Siapkan: versi (isi `VERSION` pada checkout/arsip rilis, atau `npm ls -g openclaw-superlink` untuk plugin), sistem operasi, jalur instalasi (Docker/native),
dan log yang **sudah dibersihkan** dari token, bearer, nomor telepon, dan isi percakapan.

## Cakupan dukungan

Yang didukung: rilis terbaru dan satu MINOR sebelumnya (lihat [SECURITY.md](SECURITY.md)). Matriks agent dan
sistem operasi ada di [COMPATIBILITY.md](docs/policies/COMPATIBILITY.md).
