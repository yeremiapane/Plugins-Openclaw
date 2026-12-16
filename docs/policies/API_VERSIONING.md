# Kebijakan Versi API dan Protokol

## Yang diversikan

| Permukaan | Penanda versi | Lokasi |
|---|---|---|
| Envelope pesan peer ↔ Hub (WSS) | `v1` pada skema/paket | `packages/protocol/schema/v1`, `packages/protocol/v1` |
| REST Hub (peer, owner, admin) | prefiks path versi bila ada; selain itu mengikuti versi produk | `apps/hub` |
| Empat konstruksi pesan bertanda tangan (signed message) | vektor kontrak | `tests/contract` |
| Skema database | nomor migrasi `NNNN_*.sql` | `apps/hub/migrations` |
| Konfigurasi | nama variabel lingkungan dan format file | [configuration.md](../configuration.md) |

## Aturan kompatibilitas

1. **Penambahan** field/endpoint/kind bersifat kompatibel (MINOR). Penerima **harus** mengabaikan field yang tidak
   dikenal, kecuali pada pesan bertanda tangan yang kanonikalisasinya sudah dibekukan.
2. **Pengubahan makna, penghapusan, atau penajaman validasi** terhadap input yang sah adalah *breaking* (MAJOR),
   kecuali [Pengetatan keamanan](RELEASE_POLICY.md#pengetatan-keamanan).
3. Konstruksi pesan bertanda tangan **tidak boleh berubah** dalam satu MAJOR. Perubahan dilakukan dengan versi
   konstruksi baru yang berjalan berdampingan dulu. Vektor di `tests/contract` adalah penjaganya; mengubah vektor
   berarti MAJOR.
4. **Hub baru harus melayani peer lama** dalam satu MAJOR yang sama. Peer baru terhadap Hub lama tidak dijamin;
   upgrade Hub lebih dulu, lalu peer ([upgrading](../upgrading.md)).
5. Migrasi database hanya bergerak maju dan aditif dalam satu MINOR (tambah tabel/kolom/indeks).
   Penghapusan atau perubahan tipe kolom hanya di MAJOR, dengan tahap ganda (tambah → migrasi data → hapus).

## Perubahan protokol

Perubahan protokol wajib: pembaruan skema JSON, vektor kontrak baru, tes di kedua sisi (Go dan TypeScript),
dan entri di CHANGELOG. Perubahan yang breaking membutuhkan ADR singkat di `docs/design/`.
