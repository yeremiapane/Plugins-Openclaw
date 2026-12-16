# Kebijakan Rilis

Versi tunggal di berkas `VERSION`; tag Git `vX.Y.Z`. Format [SemVer](https://semver.org).

| Naik | Kapan |
|---|---|
| MAJOR | perubahan yang memutus kompatibilitas ([API_VERSIONING](API_VERSIONING.md)) |
| MINOR | fitur baru yang kompatibel mundur |
| PATCH | perbaikan bug/keamanan yang kompatibel |

## Alur

1. Development → 2. Validation (CI hijau, review) → 3. Release preparation (CHANGELOG, `VERSION`, checklist) →
4. Publication (tag, workflow rilis) → 5. Maintenance ([SUPPORT](../../SUPPORT.md), [SECURITY](../../SECURITY.md)).

## Checklist rilis

- [ ] CI hijau; `bash scripts/check-version.sh` lulus
- [ ] Kompatibilitas mundur ditinjau; perubahan memutus ditandai MAJOR
- [ ] Migrasi konfigurasi/data dicatat di [upgrading](../upgrading.md) dan [MIGRATION](MIGRATION.md)
- [ ] Langkah rollback tertulis
- [ ] Catatan rilis memisahkan pengguna baru dan yang meng-upgrade
- [ ] Deprecation jatuh tempo ditangani ([DEPRECATION](DEPRECATION.md))

## Rollback

Hentikan layanan, pulihkan cadangan data, jalankan artefak versi sebelumnya. Tuliskan batasan di `docs/upgrading.md`.
