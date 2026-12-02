---
name: management-report-team
description: Ubah laporan teks "MANAGEMENT REPORT — TEAM X" hasil OpenClaw menjadi PDF 1 halaman landscape 16:9 bertema hijau neon (6 section, pipeline berupa teks tanpa chart, legenda). Tim dipilih user. Pakai saat user minta management report/PDF laporan tim, atau menempelkan teks laporan tim.
version: 1.1.0
metadata:
  openclaw:
    requires:
      bins:
        - python3
---

# Management Report Team (PDF 1 halaman, 16:9)

Skill ini hanya **memformat** laporan. Semua angka sudah ada di laporan teks yang dihasilkan OpenClaw; skill mengubahnya menjadi PDF. Jangan mengambil, menghitung, atau memeriksa ulang angka dari Excel/CRM. Jika angka perlu dikoreksi, koreksi di sumber laporan, bukan di PDF. Yang berubah antar laporan hanya **tim** (dipilih user) dan **isi laporan**; format dikunci di skrip.

Semua path di bawah relatif terhadap folder skill ini. Jalankan perintah dari folder skill, atau tambahkan path folder skill di depannya.

## Persiapan satu kali

Butuh Python 3, paket Playwright, dan Chromium:

```bash
pip install -r requirements.txt && python3 -m playwright install chromium
```

Jika `build_report.py` gagal meluncurkan Chromium, jalankan perintah di atas lalu ulangi. Beri tahu user bila instalasi tidak bisa dilakukan di lingkungan ini.

## Alur kerja

1. **Tentukan tim** dari user (mis. "FSI"). Jika tidak disebut, tanyakan satu pertanyaan singkat.
2. **Ambil laporan teks tim itu** dari OpenClaw: teks yang ditempel user, file, atau keluaran laporan yang sudah ada di percakapan. Jika belum ada, minta laporannya; jangan menyusun data dari sumber lain dan jangan memakai `assets/example_*` (contoh format dengan data tim FSI). Simpan ke file di workspace, mis. `reports/openclaw.txt`. Pesan chat di sekitar laporan ("sudah saya kirim ulang ke group…") bukan bagian laporan; parser mengabaikannya.
3. **Parse ke JSON:**
   ```bash
   python3 scripts/parse_openclaw.py reports/openclaw.txt --out reports/data.json --team FSI
   ```
   Parser menyalin nilai apa adanya (hanya pembungkus "Rp"/"jt" dibuang) dan mencetak `WARNING` untuk baris yang tidak dikenali (juga tersimpan di `_unparsed`) serta bila tim yang diminta berbeda dari header laporan. Jangan menebak isi baris yang gagal di-parse; tulis "-" untuk field yang tidak ada, atau tanyakan ke user.
4. **Isi Section 6.** Parser menyimpan analisis dan strategi secara mentah di `section6.analysis_raw` dan `strategy_raw`. Ringkas menjadi `section6.columns` di `data.json` (tepat 3 kolom, maksimal 5 bullet pendek per kolom, satu–dua baris per bullet). Angka dipertahankan persis, tanpa rekomendasi atau kesimpulan baru di luar isi laporan:
   - ① **Proyeksi Final Dec 2026**: basis target, estimasi pesimis/realistis/optimis, peluang menembus 100%, gap vs pipeline 2026, aturan forecast.
   - ② **Pipeline 2026 vs 2027**: porsi Est Won 2027, pipeline yang gugur (Lost) dan Closed Won, dugaan salah ketik tahun, kebutuhan pipeline pengganti.
   - ③ **Konsentrasi Risiko & Action Plan**: Committed yang rapuh, penurunan Ach, coverage/CR rendah, action per orang.

   Format kolom ada di `references/data_schema.md`.
5. **Render:**
   ```bash
   python3 scripts/build_report.py reports/data.json --out reports/Management_Report_Team_FSI.pdf --png reports/preview.png
   ```
   Ganti `FSI` dengan nama tim. Skrip mencetak `WARNING:` untuk ketidakkonsistenan di data dan `OVERFLOW:` bila ada kotak yang meluap (exit code 2).
6. **Periksa visual.** Lihat `preview.png` (jika Anda bisa melihat gambar) untuk mencari teks terpotong atau tumpang tindih. Section 6 (Analisa) otomatis dikecilkan fontnya agar muat; JANGAN memotong teks dengan "..." atau memendekkan kalimat Analisa hanya karena overflow kecil. Jika `OVERFLOW` pada Section 6 masih tersisa setelah auto-fit, laporkan, jangan dipotong. Teks tabel yang berasal langsung dari laporan jangan diubah kecuali memang terpotong; jika harus dipersingkat, beri tahu user. Jika Anda tidak bisa melihat gambar, andalkan laporan `OVERFLOW` dan pastikan exit code 0.
7. **Kirim PDF** ke user lewat kanal percakapan yang sedang dipakai, sebagai lampiran file. Jika kanal tidak mendukung lampiran, sebutkan lokasi file di workspace. Tutup dengan teks singkat berisi ketidakkonsistenan data (lihat di bawah).

## Aturan data

- **Laporan OpenClaw adalah sumber kebenaran.** Angka, tanggal, nama, status, dan catatan disalin persis. Jangan membulatkan, menghitung ulang, atau mengarang. Tidak ada perhitungan sama sekali (pipeline Section 5 hanya teks, tanpa donut/chart).
- **Format Indonesia** (titik ribuan, koma desimal, `dd/mm/yyyy`) mengikuti laporan; pertahankan.
- **Field kosong atau tidak ada → `-`.** Skrip melakukannya otomatis.
- **Tampilkan hanya deal yang ada.** Section 2 dan 3 bertajuk "TOP 5" tetapi bisa berisi kurang dari 5; alasan dari laporan (mis. "hanya 4 deal memenuhi filter") ikut tampil di judul section.
- **Catatan ℹ dari laporan** (mis. dua basis target berbeda) tampil sebagai footnote di Section 1.
- **Jangan menambah** section, kesimpulan, atau rekomendasi di luar isi laporan.
- **Ketidakkonsistenan: jangan memilih diam-diam.** Laporkan di akhir jawaban gabungan `WARNING` kedua skrip dan temuan Anda sendiri, misalnya: dua basis target; rumus "vs Gap (%)" berbeda antara gap positif dan negatif; jumlah "mundur (x)" tidak cocok dengan riwayat tanggal atau tanggalnya malah maju; Section 4 berjudul Committed tetapi berisi Best-Case dan tanggalnya tanpa tahun; selisih pembulatan total vs jumlah item; dugaan salah ketik tahun. Sarankan user memperbaikinya di sumber laporan bila perlu.

## Spesifikasi format (sudah tertanam di skrip dan CSS)

- Latar putih, tema hijau neon (default `--accent-bright`/`--accent` = #39FF14 → #00A651, lihat blok tema di bawah), kartu membulat dengan border gradien. Tanpa `box-shadow`/`text-shadow` di mana pun (sengaja dihapus — beberapa PDF viewer seperti Adobe Acrobat salah me-render soft-mask blur-nya jadi blok warna solid yang menutupi teks).
- Header: "MANAGEMENT REPORT –" hitam tebal + "TEAM X" hijau; "per [tanggal]" tebal dan "(Report in Rp jt)"; logo resmi HYPERNET di kanan atas (disimpan sebagai base64 di `assets/logo_hypernet.b64.txt`; untuk mengganti logo, ganti isi file itu dengan base64 PNG baru; jika file hilang, dipakai logo teks "HYPERNET").
- Layout: baris atas Section 1 (±55%) dan Section 5 (±45%); tengah Section 2, 3, 4; bawah Section 6 (tiga kolom) + legenda.
- Warna: gap/persentase positif hijau, negatif atau turun merah; ▲ hijau, ▼ merah, ⏸ abu-abu; kolom Mundur merah; ⚠ kuning di "vs Gap (%)" bila laporan menandainya dengan ⚠.
- Chip status: CM, BC, HL, Pro, Neg (legenda ada di halaman).

Kapasitas yang sudah diuji: sampai 6 orang di Section 1 dan 5 baris di Section 2–4.

## Base yang akan terus berubah: siapa pun yang edit, ikuti ini

Skill ini sengaja dibuat sebagai **base awal**, bukan versi final — tampilan dan isi tiap section akan terus diminta berubah oleh super user seiring waktu, baik lewat Claude maupun langsung oleh agent Openclaw yang menulis ke file skill ini. Supaya kedua jalur edit itu tidak saling merusak, ada dua area yang sengaja dipisah:

- **Tema (tampilan/warna/font)** → hanya di blok `:root{...}` paling atas `assets/report.css`. Ini satu-satunya tempat yang perlu disentuh untuk mengubah skema warna, dan **Python ikut membaca blok ini** (`_load_theme()` di `build_report.py`) supaya warna swatch pipeline, swatch legenda, dan logo hexagon otomatis sinkron dengan CSS — tidak perlu menyentuh Python untuk ganti warna.
- **Isi & judul section** → lewat field data JSON (`title` di tiap section, `section6.columns`, dll — lihat `references/data_schema.md`), bukan lewat string hardcoded di Python. Judul "TOP 5 Priority Leads", "Pipeline 2026", "Achievement Head Sales & Team", dst hanyalah **nilai default** yang dipakai bila data tidak memberi `title` sendiri.
- **Struktur grid (jumlah baris/kolom, posisi slot 1–6)** masih tetap di `build_report.py` dan BELUM dibuat fleksibel di versi ini (di luar lingkup saat ini: tema + isi section saja). Mengubah ini perlu mengedit f-string HTML di `build_html()` secara langsung — kalau ada permintaan ke arah sini, perlakukan sebagai perubahan arsitektur baru, bukan tweak data.

### Mengubah tema (warna/font)

1. Edit **hanya nilai** di dalam blok `:root{...}` di baris-baris awal `assets/report.css` (tiap variabel sudah dikomentari artinya, mis. `--accent` = hijau utama, `--danger` = warna merah peringatan).
2. **Jangan** mengubah nama variabel (`--accent`, dst), menghapusnya, atau memindahkannya keluar dari blok `:root{}` — `build_report.py` mem-parsing blok itu persis dengan regex; kalau namanya berubah, swatch pipeline & logo akan diam-diam balik ke warna fallback lama alih-alih ikut tema baru.
3. Setelah edit, **wajib** jalankan ulang build atas ketiga contoh data dan pastikan masih `OK: rendered` tanpa `OVERFLOW` baru:
   ```bash
   python3 scripts/build_report.py assets/example_fsi.json --out /tmp/t1.pdf --png /tmp/t1.png
   python3 scripts/build_report.py assets/example_enterprise.json --out /tmp/t2.pdf --png /tmp/t2.png
   ```
   Lihat `t1.png`/`t2.png` — pastikan tidak ada teks yang jadi tidak terbaca (mis. kontras warna teks vs background berubah drastis) sebelum mengirim ke user.
4. Ikon ⚠ (segitiga kuning) sengaja **tidak** ikut tema — itu warna semantik universal untuk "perhatian", biarkan tetap kuning/merah apa pun skema warnanya.

### Mengubah judul atau susunan isi section (tanpa mengubah grid)

- Tiap section (`section1`...`section6`) boleh punya key `"title"` sendiri di JSON; kalau tidak diisi, dipakai judul default (daftarnya ada di `build_html()`, dicari lewat `s1.get("title", "...")` dst). Agent/Claude yang mengubah judul laporan ke depan cukup isi `title` ini di data, **tidak perlu** mengedit Python.
- Section 4 (tabel "Leads dgn Committed Close Date Mundur") bersifat **opsional** — kalau data tidak memberi `section4.rows`/`section4.table` sama sekali, kartunya otomatis disembunyikan dan Section 2–3 melebar mengisi barisnya. Jangan diisi baris kosong hanya supaya kartunya tetap muncul.
- Section 3 menampilkan kolom "Status" **otomatis** kalau ada baris yang punya field `status`; kalau tidak ada satu pun (semua baris memang berstatus Committed, seperti format FSI asli), kolom itu otomatis disembunyikan. Tidak perlu flag manual.
- Setiap perubahan isi/judul tetap tunduk pada "Aturan data" di atas: angka & teks disalin persis dari laporan sumber, tidak mengarang kolom atau section baru di luar yang diminta.

## Sumber data bukan format OpenClaw FSI (mis. laporan multi-vertikal)

Jika user memberi laporan dengan struktur lain (mis. PDF "Management Report Team Enterprise" dari CRM dengan banyak vertikal), `parse_openclaw.py` tidak dipakai. Susun JSON manual dengan menyalin nilai dari dokumen (contoh: `assets/example_enterprise.json`), lalu jalankan `build_report.py`. Aturan tetap sama (angka persis, "-" untuk yang kosong, tanpa mengarang). Penyesuaian yang didukung renderer:

- **Section 1 padat (lebih dari 8 baris):** otomatis menjadi dua tabel berdampingan (`panel`: 1 atau 2 per baris; jika kosong dibagi dua). Baris Head Sales (`role` diawali "Head") diberi highlight. Kolom hanya muncul bila ada datanya: `join_date`, `nov_mtd`, `delta` (Δ vs), `po`, `cr`. Satuan Rp bisa diatur lewat `rp_unit` dan angka boleh memuat satuan sendiri ("3,31 M", "102,1 jt", "703 rb").
- **Section 3 tanpa daftar deal:** isi `table` (`columns`, `rows`, `bold_last`) sebagai ringkasan, dan jelaskan di `note` bahwa rincian deal tidak ada di data.
- **Pipeline tanpa persentase di data:** isi `pct` dengan "-"; persentase tidak ditampilkan. `sub` menambah teks pendek (mis. "57 deals"). Judul daftar (b) boleh diganti (mis. "By Vertikal") bila data tidak punya nilai per status; sebutkan penyimpangan ini ke user.
- `notes` tersedia di Section 2, 3, dan 4 untuk catatan kecil di bawah tabel. `pipeline_2027` kosong tampil "-".
- Jika user meminta tanggal laporan berbeda dari tanggal data, ikuti permintaan user pada `report_date`, dan sebutkan perbedaannya di jawaban.

## Jika format laporan berubah

Parser dibuat dari format laporan FSI (`assets/example_openclaw_fsi.txt`). Jika format baris berubah (mis. urutan kolom deal), parser memberi `WARNING` dan melewati baris itu, tidak menebak. Beri tahu user dan sesuaikan regex di `scripts/parse_openclaw.py` (lihat `LEAD_HEAD` dan `parse_leads`), atau susun JSON manual sesuai `references/data_schema.md` dengan menyalin nilai dari teks.

## Aturan operasional (ditambahkan 17/11/2026 — baca sebelum mengerjakan permintaan dari super user)

### 1. Nama file PDF (WAJIB)
Format: `Management Report Team {nama team}_{dd-mm-yyyy}.pdf`, contoh `Management Report Team Enterprise_17-11-2026.pdf`.
- `{nama team}` = tim di header laporan; `{dd-mm-yyyy}` = tanggal "per ..." di header laporan (tanggal cutoff), bukan tanggal acak.
- Tanda `/` TIDAK boleh ada di nama file (tidak valid di Linux/Windows), jadi tanggal ditulis dengan `-`. Spasi tetap dipakai persis seperti contoh.
- **Lampiran superlink_attach (WAJIB, sudah terbukti):** `superlink_attach` HANYA menerima file di dalam `/home/support/.openclaw/superlink-knowledge/` (path lain, termasuk `workspace/reports/`, ditolak dengan "resolveWithinAnyWorkspace: path escapes every configured workspace root"). Jadi: render PDF di `reports/` seperti biasa, lalu `cp "reports/<nama file>.pdf" /home/support/.openclaw/superlink-knowledge/` dan panggil `superlink_attach` dengan **path absolut** `/home/support/.openclaw/superlink-knowledge/<nama file>.pdf` (nama file persis seperti format di atas, jangan disingkat atau diganti). Jangan menjelajah konfigurasi/kode plugin untuk mencari path — jawabannya sudah di sini.

### 2. Format laporan BISA BERUBAH kapan saja
Format section, kolom, urutan, dan aturan tampilan ditentukan oleh prompt super user (host-a). Jika prompt super user berbeda dari format yang dipahami parser/builder (mis. kolom baru seperti GP%, batas kata Action Plan, tag ⚠️, aturan trend, judul section berubah):
1. **Jangan** menambal hasil dengan skrip sementara di /tmp atau mengubah JSON manual setiap kali. Ubah kodenya: sesuaikan regex/field di `scripts/parse_openclaw.py`, struktur HTML di `scripts/build_report.py`, dan skema di `references/data_schema.md`.
2. Perbarui `assets/example_openclaw_fsi.txt` / `assets/example_fsi.json` agar mencerminkan format terbaru, supaya perubahan berikutnya tidak mengulang masalah yang sama.
3. Catat perubahan formatnya di bagian "Riwayat perubahan format" di bawah.
4. Aturan isi di prompt super user (angka, filter, batas kata) selalu menang atas catatan di skill ini.

### 3. Kecepatan (target: selesai jauh di bawah 10 menit)
Waktu terbesar adalah model menulis ulang hal yang sama. Hindari:
- Menulis banyak skrip analisis sekali pakai. Simpan satu skrip tetap (mis. `scripts/collect_data.py`) yang menarik data dari API, menghitung semua section, dan menulis `data.json`; jalankan skrip itu, bukan menulis ulang logikanya tiap run. Jika definisi metrik berubah (lihat bagian 2), ubah skrip itu.
- Menulis teks laporan lengkap, lalu JSON, lalu menyalinnya lagi di jawaban akhir. Jalur tercepat: data mentah → `data.json` → PDF. Parser teks hanya dipakai bila super user memberi teks laporan jadi.
- Memanggil API yang sama berkali-kali: ambil sekali dengan `per_page=200` (ikuti paginasi) dan simpan ke file.
- Jawaban akhir ke super user CUKUP singkat: konfirmasi lampiran PDF + WARNING/ketidakkonsistenan data. Jangan menyalin ulang seluruh teks laporan.

### 4. Hemat usage & waktu (WAJIB — satu run sebelumnya memakai ±50% kuota 5 jam, itu tidak boleh terulang)
Pemakaian terbesar adalah output model (±48 ribu token/run) dari menulis ulang logika yang sama dan dari output API mentah yang dicetak ke konteks. Aturan:
1. **Satu skrip tetap, di folder skill (bukan /tmp):** `scripts/collect_data.py`. Skrip ini menarik data (API sales `:5000`, deals `:8000` + paginasi, `change_logs`, `management_report_history.json`), menghitung SEMUA section (Ach, Top 5 OTC/MRC, Pipeline 2026/2027, CR, mundur, trend, tag ⚠️), lalu menulis `reports/data_<tim>.json` yang langsung bisa dibaca `build_report.py`. Terima argumen `--team` dan `--cutoff dd/mm/yyyy`.
   - Jika file ini **belum ada**: tulis SEKALI (gabungkan logika yang diperlukan, jangan eksplorasi berulang), simpan di `scripts/`, lalu pakai.
   - Jika **sudah ada**: JANGAN menulis ulang logikanya. Cukup jalankan. Ubah file ini hanya bila prompt super user mengubah definisi/format (lihat bagian 2), dan ubah bagian yang berubah saja (edit kecil, bukan tulis ulang seluruh file).
2. **Jangan cetak data mentah ke konteks.** Simpan respons API ke file (`curl ... -o /tmp/x.json`), proses dengan skrip, dan cetak hanya ringkasan (hitungan, total, WARNING). Jangan `print` seluruh JSON, dan jangan memuat ulang `SKILL.md`, `data_schema.md`, atau kode skrip yang sudah pernah dibaca di run yang sama.
3. **Section 6 (Analisa):** otomatis dibuat `collect_data.py::build_section6` sebagai REKOMENDASI ke depan (3 kolom: Prioritas Closing, Celah yang Harus Ditutup, Strategi 2027; maks 4 bullet/kolom, nama sales/deal spesifik). DILARANG membacakan ulang data Section 1-5. Jangan menulis ulang analisa kecuali super user meminta.
4. **Render PDF maksimal 2 kali:** sekali normal, sekali setelah memperbaiki `OVERFLOW`. Perbaiki OVERFLOW dengan memperpendek teks (bullet/Action Plan), bukan dengan mengubah CSS/kode builder berulang kali. Ubah CSS/builder hanya jika format baru dari super user memang tidak muat, dan lakukan sekaligus dalam satu edit.
5. **Jangan instal ulang** `playwright`/Chromium bila sudah terpasang: cek dulu (`python3 -c "import playwright"` dan `ls ~/.cache/ms-playwright`).
6. **Tidak ada penjelajahan.** Jika sebuah langkah gagal, baca pesan errornya dan perbaiki satu kali. Jangan `find /`, jangan membaca konfigurasi/kode plugin, jangan mencoba banyak path. Untuk lampiran, pakai persis aturan di bagian 1. Jika gagal setelah 2 percobaan, hentikan dan laporkan error-nya apa adanya.
7. **Jawaban akhir** hanya: konfirmasi lampiran PDF + WARNING/ketidakkonsistenan data. Jangan menyalin teks laporan.
8. **Menyesuaikan permintaan super user:** prompt super user selalu menang. Bila ada perubahan (kolom baru, batas kata, tag, urutan, judul), terapkan di `collect_data.py` (perhitungan/format data) dan, bila perlu, `build_report.py`/`report.css` (tampilan) lalu catat di "Riwayat perubahan format". Perubahan itu permanen, jadi run berikutnya tidak perlu mengulang.
9. **Target:** < 8 menit dan < 15 ribu token output per run setelah `collect_data.py` ada.

### Riwayat perubahan format
- 17/11/2026: collect_data.py team-aware (SMB All/regional) + CR per Head; sebelumnya semua tim memakai data Enterprise (bug).
- 17/11/2026: nama file PDF diubah ke `Management Report Team {tim}_{dd-mm-yyyy}.pdf`; format section super user terbaru memakai GP%, Action Plan maks 10 kata, tag ⚠️, trend "⬆️/⬇️/⏸️ [selisih]% vs DD/MM" (sumber management_report_history.json 2 bulan sebelumnya).
- 17/11/2026: layout v4 dari super user dipasang sebagai dasar (tanpa section4; Section 5 = Pipeline 2026 + total 2027). Ditambah rincian 2027 opsional (months_2027, top3_2027; flag --no-2027-detail) dan mode ringkas Section 5.

### 5. v4 hanyalah DASAR — tampilan mengikuti permintaan super user (17/11/2026)
Layout v4 (dari super user) adalah titik awal, bukan format tetap. Prompt/laporan yang diminta super user selalu menentukan isi dan tampilan PDF. Cara menyesuaikan, dari yang paling ringan:
1. **Lewat data JSON (tanpa ubah kode):** `title` tiap section (1–6), `title_2027` (judul bar 2027), `rp_unit`, `notes[]`, kolom opsional (Join Date, Δ vs, PO, CR hanya tampil bila ada datanya), `section4` boleh dihapus, kolom Status Section 3 otomatis. Contoh: `assets/example_enterprise_weekly.json`.
2. **Rincian Pipeline 2027 (opsional):** `section5.months_2027` (`[{month,value,pct}]`, bulan bernilai 0 otomatis disembunyikan) dan `section5.top3_2027` (3 lead teratas). Jika ada, Section 5 menampilkannya sebagai grid bulanan `28.497,4 (7,3%)` (persentase hanya dalam kurung) plus tabel top-3. `collect_data.py` mengisinya secara default; jalankan dengan `--no-2027-detail` bila super user tidak menginginkannya. Tanpa keduanya, hanya total 2027 yang tampil.
3. **Lewat kode (permanen):** bila super user meminta kolom/section/susunan/warna yang tidak bisa diatur lewat JSON, UBAH `scripts/collect_data.py` (data), `scripts/build_report.py` (struktur HTML di `build_html()`, `sec1()`..`sec6()`), dan `assets/report.css` (tema di blok `:root` paling atas) — lalu catat di "Riwayat perubahan format" dan perbarui `assets/example_*.json` + `references/data_schema.md` agar sinkron. Jangan menambal dengan skrip sementara di /tmp.
4. **Prinsip:** `collect_data.py` selalu menghasilkan data lengkap (superset); yang ditampilkan di PDF diatur lewat field/flag di atas. Jika super user meminta item yang belum dihitung (mis. kolom baru), tambahkan perhitungannya di `collect_data.py` sekali, jangan dihitung manual tiap run.
5. **Verifikasi setiap perubahan struktur:** render contoh (`assets/example_enterprise_weekly.json`) dan data nyata; pastikan `OK: rendered` tanpa `OVERFLOW` sebelum mengirim.

### 6. Pemilihan TIM (WAJIB)
- Selalu jalankan `python3 scripts/collect_data.py --team "<nama tim sesuai permintaan>"`. Tim didukung: `Enterprise`, `SMB All`, `SMB Utara`, `SMB Barat`, `SMB Timur`, `SMB Selatan`.
- SEMUA tim bisa dibuat: `Enterprise`, `SMB All`, `All Team` (Enterprise+SMB), serta tiap tim/territory: `Public Sector`, `TMT`, `FSI`, `MLH`, `Retail`, `Ai & Cloud Solution`, `IT Professional Solution`, `SMB Utara/Barat/Timur/Selatan` (alias ada di `TERRITORY_ALIASES`). Tim satu-territory: Head = baris No=1 territory itu, deal CRM disaring ke anggota tim; jika script mencetak WARNING 0 deal (mis. Ai & Cloud / IT Professional belum punya deal di CRM), laporkan apa adanya, jangan mengisi dengan data tim lain.
- Script memakai Excel territory + endpoint CRM (`enterprise` / `smb`) sesuai tim. Tim tidak dikenal -> script berhenti dengan ERROR; tambahkan profil di `team_profile()`, JANGAN memakai data tim lain.
- Setelah collect, cek baris `[INFO] Active <tim> rows ... Head Sales: [...]` dan pastikan nama head sesuai tim yang diminta sebelum build PDF.
- CR Head = Closed Won / (Proposal+Negotiation+Won+Lost) seluruh leads member timnya (Head "Retail & SMB" pada SMB All = semua wilayah SMB).
- Kartu Pipeline: tabel top-3 2027 otomatis disembunyikan bila Section 1 < 6 baris (menghindari overflow).
- Jawaban akhir ke pemanggil: HANYA konfirmasi lampiran + WARNING data (jika ada); lampiran bernama `Management Report Team {nama tim}_{dd-mm-yyyy}.pdf`.

### 7. Banyak tim = SATU PDF, 1 halaman per tim (WAJIB, 18/11/2026)
- Jika user meminta lebih dari satu tim ("Enterprise dan SMB", "Public Sector, FSI, SMB Utara", "semua tim"), JANGAN gabungkan datanya dan JANGAN buat PDF terpisah. Pakai orkestrator:
  `python3 scripts/make_report.py --teams "Enterprise dan SMB All" --cutoff dd/mm/yyyy`
  -> satu PDF, tiap tim satu halaman (urutan = urutan yang disebut user). Satu tim = PDF satu halaman seperti biasa.
- Pemisah tim: `;` `|` `+` `dan` `and` (koma dan `&` bagian nama tim, jangan dipakai memisah). `SMB` saja = `SMB All`. `semua tim` = Enterprise + SMB All (2 halaman); `semua territory` = tiap territory 1 halaman. Hanya jika user eksplisit minta GABUNGAN satu halaman (mis. "All Team gabungan"), pakai `collect_data.py --team "All Team"` + `build_report.py` seperti biasa.
- Nama file otomatis: `Management Report Team {tim1} dan {tim2}_{dd-mm-yyyy}.pdf` (>3 tim: `Semua Tim`). Lampirkan lewat superlink_attach seperti aturan nama file di atas.
- Menyesuaikan ISI/TAMPILAN per halaman sesuai prompt user: jalankan `--stage collect` (hanya menulis `reports/data_<tim>.json`), EDIT JSON tiap tim sesuai permintaan (judul section, kolom/notes, jumlah baris, teks Analisa, flag 2027, dll. lihat bagian 5), lalu `--stage build` (build ulang dari JSON tanpa collect). Halaman boleh berbeda isi satu sama lain. `build_report.py a.json b.json c.json --out x.pdf` juga bisa dipakai langsung.
- Cek log: setiap `== collect: <tim>` harus sukses; jika ada WARNING/OVERFLOW laporkan/perbaiki. Gagal di satu tim -> berhenti, jangan kirim PDF parsial tanpa memberi tahu.

### Riwayat perubahan format (tambahan)
- 18/11/2026: `build_report.py` menerima banyak JSON (1 halaman/tim); `make_report.py` orkestrator baru.
- 18/11/2026: trend Section 1 = perbandingan BERJALAN 2 BULAN (bukan 1 hari): `get_trend` memakai snapshot history terdekat ke (cutoff − 2 bulan) sebagai pembanding "vs DD/MM", plus `delta.series` (titik snapshot 2 bulan s/d sekarang, maks 8) yang digambar sebagai mini-grafik di kolom "Δ 2 bln". History tim gabungan (Enterprise/SMB All/All Team) digabung dari history tiap territory; tiap run menyimpan snapshot baru agar window terus bergulir. Section 6 otomatis memuat 1 baris ringkasan tren naik/turun/stagnan. Section 4 & 5 dihitung dari semua stage kecuali Closed Won & Lost.


## Desain v5 (2026-11-18)
- Section 5 tanpa donut: daftar teks + swatch warna. Grid bulanan: `nilai (pct)` tanpa pemisah `·`.
- Padding & font tabel Section 1-4, bullet Section 6, dan Legenda dinaikkan; kolom Section 6 otomatis melebar bila hanya 2 topik.
- Tabel compact (>8 orang): kolom Nama/Role wrap ke bawah, tidak dipotong.

## Pencocokan nama pemilik deal CRM ↔ Excel (CR Head, filter anggota tim)
- `collect_data.py` mencocokkan `sales_owner_name` CRM ke nama anggota Excel lewat `names_cover()`: nama depan harus sama; token lain boleh berupa inisial (`Afrilian T` = Afrilian Taufik Ramadhan), typo kecil (`Adellla` = Adella, kemiripan ≥ 0,88), atau subset nama (`Asti Hilmadriasti` = Hilmadriasti). Dipakai hanya bila tepat SATU territory kandidat.
- Nama yang tetap tidak cocok (tidak ada di Excel / sudah resign) TIDAK dihitung ke CR Head mana pun dan dicetak di log: `[INFO] CR: N nama pemilik deal tidak cocok dengan Excel`. Laporkan daftar itu ke user (Sales Ops perlu menambahkan ke Excel atau mengonfirmasi resign); jangan menebak Head-nya.
- Batas teks lead: nama project 9 kata, next step 24 kata (`svc5()` / `ap10()` di `collect_data.py`); lebih dari itu dipotong "...".

## Head yang disembunyikan saat capaian 0
- `HIDE_WHEN_ZERO` di `collect_data.py` (saat ini Lazarus Bona, Bagas Dirgantara): baris Section 1 disembunyikan HANYA bila Ach YTD (Rp) = 0; begitu ada capaian otomatis tampil. Snapshot history tetap menyimpan semuanya. Tambah nama di set itu untuk head lain.


- 19/11/2026: Section 5 tabel "Top 3 Leads 2027" kini SELALU tampil (sebelumnya hilang bila Section 1 berisi <6 baris); Section 1 diberi tinggi minimal agar muat. Section 6 ditulis ulang menjadi rekomendasi ke depan (bukan ringkasan data).
- 25/11/2026: tim **Regional** (BEDA dari SMB): sumber Excel = sheet `Regional` (bukan `Commercial`), CRM endpoint `regional` (`deals_of_team` = nama territory). Pakai `--teams "Enterprise dan Regional"` (Enterprise hal. 1, Regional hal. 2). Boleh hanya sebagian territory: satu halaman per tim, atau gabung dalam satu halaman dengan `/` (mis. `Regional Jabar/Jatim`); alias: Jabar/West Java, Jateng/Central Java, Jatim/East Java, Bali, Sulawesi, Kalimantan, Sumatera, Jakarta (tambah di `REGIONAL_ALIASES`). Sub-territory tanpa anggota di Excel (mis. Jakarta) tetap dibuat, Section 1 kosong. Nama Head kembar (3x "Ibnu Malik") otomatis diberi wilayah, peran = `Head Sales · <wilayah>`.
- 27/11/2026: `build_report.py` auto-fit Section 6 (font 12px turun bertahap sampai muat). Sebelumnya agen memotong bullet Analisa dengan "..." saat overflow 6px (halaman Enterprise di laporan gabungan 25/11).
