# Skema data JSON untuk `build_report.py`

JSON ini **dihasilkan otomatis** dari teks laporan OpenClaw oleh `scripts/parse_openclaw.py`; agen hanya melengkapi `section6.columns` (ringkasan). Semua nilai berupa **string berformat Indonesia seperti di OpenClaw** (mis. `"7.777,1"`, `"119,65%"`, `"30/11/2026"`). Skrip render tidak mengubah nilai. Field kosong atau hilang ditulis `-` di PDF. Contoh: `assets/example_fsi.json` (hasil parse + ringkasan S6 dari `assets/example_openclaw_fsi.txt`; hanya contoh struktur, bukan untuk tim lain).

## Pemetaan teks OpenClaw → JSON
| Teks OpenClaw | JSON |
|---|---|
| `MANAGEMENT REPORT — TEAM FSI`, `per 30/10/2026` | `team`, `report_date` |
| `Head Sales: X - Join Date: …` / `Sales Name: X - Join Date: …` | `section1.rows[]` (`role` Head Sales / Sales) |
| `(⬇/⬆/⏸ 1,86% vs 25/09)` | `delta {dir: down/up/flat, value}`, `compare_date` |
| `vs Gap (%): 21,18%⚠` | `vs_gap`, `low_coverage: true` |
| baris `ℹ …` | `section1.notes[]` |
| `2./3. … (Total Rp … jt atas …, hanya N deal …)` | `total`, `note` |
| `ACCOUNT - PROJECT - TYPE - Rp V jt - GP x% - …` | `section2/3/4.rows[]` |
| `Leads on Progress - OTC: …`, `Total Committed: …`, `Total Revenue Pipeline 2027: …` | `section5` |
| `Analysis` / `Executive Strategy` (bullet •) | `section6.analysis_raw` / `strategy_raw` (diringkas agen ke `columns`) |


```json
{
  "team": "FSI",                     // nama tim dari user -> "TEAM FSI"
  "report_date": "30/10/2026",       // tampil sebagai "per 30/10/2026"
  "compare_date": "25/09",           // header kolom "Δ vs 25/09"
  "logo_text": "HYPERNET",           // opsional, default HYPERNET
  "section1": { "rows": [...], "notes": ["ℹ ..."] },
  "section2": { "total": "1.351,9", "note": "hanya 4 deal memenuhi filter", "rows": [...] },
  "section3": { "total": "2.181,1", "note": "hanya 4 deal Committed", "rows": [...] },
  "section4": { "rows": [...] },
  "section5": { "by_type": {...}, "by_status": {...}, "pipeline_2027": "31.146,8" },
  "section6": { "columns": [ {"title": "...", "bullets": ["..."]}, x3 ] }
}
```

## section1.rows[] (satu per orang; Head Sales di baris pertama)
| field | contoh | catatan |
|---|---|---|
| name, role | "Hilmadriasti", "Head Sales" | role: "Head Sales" atau "Sales" |
| join_date | "01/10/2024" | |
| ach_rp, ach_pct | "7.777,1", "119,65%" | |
| delta | `{"dir":"down","value":"1,86%"}` | dir: `up` ▲ hijau, `down` ▼ merah, `flat` ⏸ abu-abu |
| gap | "-7.222,9" / "+1.145,5" | tanda `-` merah, `+` hijau; sertakan tandanya |
| lop | "1.530,0" | Leads on Progress |
| vs_gap, cr | "21,18%", "23,62%" | |
| low_coverage | true/false | true -> merah + ikon ⚠ kuning (hanya bila sumber menyatakan pipeline coverage rendah) |

`notes[]`: catatan ℹ dari data, ditampilkan sebagai footnote kecil di bawah tabel.

## section2.rows[] / section3.rows[]
`account, project, type (MRC/OTC), value, gp, est_close, status (CM/BC/HL/PRO/NEG atau "Committed"/"Best-Case"...), mundur ("2x"), mundur_detail ("25/11→30/11"), pic, next_step`
Section 3 tidak menampilkan kolom status (field `status` diabaikan). `total` dan `note` dipakai di judul section: "(Total Rp … jt) · note".

## section4.rows[]
`account, project, type, value, gp, status, pic, mundur, close_from_to` (mis. `"31/07 → 17/12"`, salin persis seperti sumber, termasuk bila tanpa tahun).

## section5
`by_type`/`by_status` tampil sebagai **daftar teks dengan swatch warna** (bukan donut/chart) — tidak ada busur yang dihitung, `pct` hanya ditulis apa adanya:
```json
"by_type":   {"title":"(a) By Revenue Type","subtitle":"Leads on Progress","total":"38.634,8",
              "items":[{"label":"OTC","value":"35.473,6","pct":"91,82%"}, {"label":"MRC",...}, {"label":"Blank",...}]},
"by_status": {"title":"(b) By Pipeline Status","subtitle":"Total Pipeline","total":"38.634,8",
              "items":[{"label":"CM",...},{"label":"BC",...},{"label":"HL",...},{"label":"Blank",...}]}
```
Item dengan 0,00% tetap muncul di daftar. Warna swatch tiap `label` memakai `DONUT_COLORS`/`FALLBACK` di `build_report.py` (label `OTC/MRC/CM/BC/HL/Blank` sudah punya warna tetap; label lain, mis. "PS"/"TMT", dapat warna fallback berurutan) — ini jugalah warna yang dipakai di legenda sumber data lain, bukan bagian tema yang perlu diedit manual.

**Opsional — hanya muat kalau ringkas** (Section 5 tetap satu kartu kecil, ~45% lebar x ~224px; isi dua field ini HANYA jika benar-benar ada di laporan sumber, jangan mengarang):
- `by_month[]`: breakdown per bulan, tiap item `{"label":"JAN","value":"28.497,4","pct":"7,3%"}`. Ditampilkan sebagai grid kecil 4 kolom; isi sebanyak yang ada di sumber (tidak harus 12 — misal cuma YTD berjalan).
- `leads`: tabel ringkas tambahan di dalam Section 5, `{"title":"Top 3 Leads 2027","rows":[...]}` — `rows[]` memakai field yang sama seperti `section2/3.rows[]` (lihat di atas). Dipakai bila laporan sumber punya daftar deal terpisah untuk Section 5 (mis. "Top 3 Leads 2027"), bukan pengganti Section 2/3.
- Karena ruangnya sangat sempit, batasi `leads.rows` maks 3–4 baris dan `by_month` tidak usah dipaksa 12 — kalau kepanjangan, skrip akan mencetak `OVERFLOW` (lihat alur kerja langkah 6).

## section6.columns[] (tepat tiga kolom, maksimal 5 bullet per kolom)
Kolom 1 "Proyeksi Final Dec 2026", kolom 2 "Pipeline 2026 vs 2027", kolom 3 "Konsentrasi Risiko & Action Plan". Setiap bullet satu–dua kalimat pendek; angka dipertahankan persis. Bullet panjang memicu `OVERFLOW`; perpendek.

## Pemeriksaan otomatis (WARNING)
Persentase section5 tidak berjumlah 100%; jumlah item/deal tidak sama dengan total (selisih ditampilkan); Section 2/3 kurang dari 5 deal; Section 4 berisi deal non-Committed; Ach ≥ 100% tetapi Gap negatif (atau sebaliknya). Sebutkan temuan ini ke user di akhir jawaban; skrip tidak memperbaikinya.
## Field opsional (dipakai untuk data non-OpenClaw, lihat `assets/example_enterprise.json`)
- `section1.rp_unit` (default "Rp jt"); baris: `nov_mtd`, `po`, `panel`; kolom Join Date, Nov MTD, Δ vs, PO, CR hanya tampil bila ada baris yang mengisinya.
- `section2/3/4.notes[]` (catatan kecil di bawah tabel); `section3.table {columns, rows, bold_last}` bila `rows` kosong.
- `section5.*.items[].sub` (teks tambahan di legenda) dan `pct: "-"` bila persentase tidak ada di data.
- `"title"` di **section1, 2, 3, 4, 5, 6** (atau top-level `"rp_unit"` untuk satuan di header) — mengganti judul kartu/satuan default tanpa mengedit Python. Default masing-masing: "Achievement Head Sales & Team", "TOP 5 Priority Leads", "TOP 5 Committed Leads", "Leads dgn Committed Close Date Mundur", "Pipeline 2026", "Analysis & Executive Strategy". Lihat SKILL.md bagian "Base yang akan terus berubah" untuk aturan edit tema/isi.
- `section4` boleh **dihilangkan seluruhnya** (tidak diisi `rows` atau `table`) bila laporan sumber memang tidak punya tabel ini — kartunya otomatis disembunyikan dan Section 2–3 melebar, bukan dipaksa tampil kosong.
- `section3.rows[].status` opsional — kalau diisi (mis. laporan dengan status campuran, bukan "semua Committed"), kolom Status otomatis ikut tampil seperti di Section 2.

**Alias**: `section5.months_2027[]` = `[{month,value,pct}]` diterima sama seperti `by_month[]` (dipakai `collect_data.py`); top-3 2027 dari `top3_2027[]` atau `leads.rows[]`. Persentase bulanan ditulis `28.497,4 (7,3%)` (hanya tanda kurung).
