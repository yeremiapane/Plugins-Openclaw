# SuperLink

Control plane ("Hub") berbahasa Go yang memungkinkan satu owner OpenClaw bertanya ke banyak OpenClaw eksternal
(peer) lewat WSS keluar. Hanya owner yang boleh memulai percakapan; peer hanya menjawab atau meminta klarifikasi
dalam giliran aktif. Setiap peer wajib melewati pairing dua pihak dengan fingerprint terverifikasi. Semua otorisasi
fail-closed dan tersimpan permanen di PostgreSQL.

**Versi:** lihat [`VERSION`](VERSION) · [CHANGELOG](CHANGELOG.md) · [Lisensi](LICENSE)

## Komponen

| Komponen | Lokasi | Keterangan |
|---|---|---|
| Hub | `apps/hub` | Go; REST + WSS, listener admin mTLS, migrasi otomatis |
| Dashboard | `apps/dashboard` | BFF Go (tanpa dependensi eksternal) + UI React/Vite |
| Konsol peer | `apps/peerconsole` | Go; halaman loopback untuk pairing dan kebijakan lokal peer |
| Protokol | `packages/protocol` | skema envelope v1 dan tipe bersama |
| Plugin OpenClaw | `packages/openclaw-superlink` | peer, CLI `superlink-admin/-owner/-peer`, adapter A2A |
| Deploy & ops | `deploy/`, `ops/` | compose, runbook, pemasang native, skill dan cron |
| Tes | `tests/` | vektor kontrak dan E2E |

## Mulai cepat

Persyaratan: Go 1.26 (build dari sumber), Node 22+, PostgreSQL 14+ (atau Docker). Panduan lengkap Docker maupun
native, Windows/Linux/macOS: **[docs/installation.md](docs/installation.md)**.

```sh
# Hub + dashboard native; PostgreSQL privat dibuat otomatis bila --pg-url tidak diberikan
superlink-admin setup --release-tag vX.Y.Z      # atau --source-dir <repo>, --bin-dir <folder>
```

Peer: `ops/install/install-peer.sh` (atau `.ps1`), lalu `openclaw superlink join <KODE>` dengan kode undangan dari dashboard.

## Dokumentasi

[docs/README.md](docs/README.md) adalah indeksnya: instalasi, [konfigurasi](docs/configuration.md),
[arsitektur](docs/architecture.md), [pemecahan masalah](docs/troubleshooting.md), [upgrade](docs/upgrading.md),
[kebijakan rilis](docs/policies/RELEASE_POLICY.md), dan [desain](docs/design/README.md).
Berkontribusi: [CONTRIBUTING](CONTRIBUTING.md) · Keamanan: [SECURITY](SECURITY.md) · Bantuan: [SUPPORT](SUPPORT.md).

## Struktur repositori

```
apps/hub/            Hub (Go): cmd/, internal/, migrations/ (0001..0025)
apps/dashboard/      BFF Go + ui/ (React, Vite) -> web/ (hasil build, ter-embed)
apps/peerconsole/    konsol lokal peer (Go)
packages/protocol/   skema dan tipe protokol v1
packages/openclaw-superlink/  plugin TypeScript
deploy/              compose.yaml, .env.example, runbooks/
ops/                 install/ (pemasang native), peer/, cron/, host-b-skill/
scripts/             check-version.sh, release-notes.sh
tests/               contract/, e2e/
docs/                installation, configuration, architecture, troubleshooting, upgrading, design/, policies/, framework/
templates/srmf/      template kerangka rilis yang dapat dipakai ulang
```

## Build & test (pengembang)

Butuh Go 1.26. Dari root repo (workspace menyambungkan semua modul Go):

```sh
make build        # go build both modules
make test         # go test both modules
make test-race    # go test -race (needs CGO + a C compiler)
make vet          # go vet both modules
make fmt          # gofmt
```

Or directly:

```sh
go work sync
cd apps/hub && go build ./... && go vet ./... && go test ./...
cd packages/protocol && go build ./... && go vet ./... && go test ./...
```

DB-backed tests are tagged `//go:build integration` and skipped unless a
database is provided:

```sh
TEST_DATABASE_URL=postgres://... go test -tags integration ./internal/storage/postgres/...
```

## Kontrak penyimpanan

Later waves depend on the repository interfaces in
`apps/hub/internal/domain/repo.go`: `OwnerRepo`, `InviteRepo` (atomic single-use
`RedeemInviteAtomic`), `PeerRepo`, `PairingRepo` (`RecordApproval`,
`ActivateIfBothApproved`), `ConversationRepo`, `TurnRepo`, `MessageRepo`
(idempotent insert), `DeliveryRepo`, `AuditRepo`, aggregated by `Store` with a
`WithTx` transaction runner. Two implementations satisfy them: `inmem` (tests)
and `postgres` (production).

## Rilis

Satu versi untuk seluruh produk (`VERSION`); tag `vX.Y.Z` memicu workflow rilis yang membangun plugin `.tgz`,
binary, dan `SHA256SUMS`. Kebijakan: [RELEASE_POLICY](docs/policies/RELEASE_POLICY.md). Kerangka: [SRMF](docs/framework/SRMF.md).
