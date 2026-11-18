#!/usr/bin/env python3
"""Orkestrator laporan: 1 atau banyak tim -> SATU PDF, 1 halaman per tim.

Contoh:
  python3 scripts/make_report.py --teams "Enterprise dan SMB All" --cutoff 18/11/2026
  python3 scripts/make_report.py --teams "Public Sector; FSI; SMB Utara"
  python3 scripts/make_report.py --teams "semua tim"            # Enterprise + SMB All (2 halaman)
  python3 scripts/make_report.py --teams "semua territory"      # tiap territory 1 halaman
Tahap (agar isi/tampilan bisa disesuaikan permintaan user):
  --stage collect  -> hanya kumpulkan data ke reports/data_<tim>.json (lalu EDIT JSON sesuai permintaan)
  --stage build    -> build PDF dari JSON yang ada (tanpa collect ulang)
  --stage all      -> (default) collect + build
Urutan halaman = urutan tim yang disebut. Satu tim = PDF 1 halaman (sama seperti sebelumnya).
"""
import argparse, os, re, subprocess, sys
from datetime import datetime

HERE = os.path.dirname(os.path.abspath(__file__))
SKILL = os.path.abspath(os.path.join(HERE, ".."))
SEG = ["Enterprise", "SMB All"]
TERRITORIES = ["Public Sector", "TMT", "FSI", "MLH", "Retail", "Ai & Cloud Solution", "IT Professional Solution",
               "SMB Utara", "SMB Barat", "SMB Timur", "SMB Selatan"]


def split_teams(text):
    """'Enterprise dan SMB' -> [Enterprise, SMB All]. Pemisah: ; | + 'dan' 'and'. Koma/& TIDAK memisah (ada di nama tim)."""
    out = []
    for part in re.split(r"\s*(?:;|\||\+|\bdan\b|\band\b)\s*", text.strip(), flags=re.I):
        k = " ".join(part.lower().replace("_", " ").split())
        if not k:
            continue
        if k in ("semua tim", "seluruh tim", "all team", "all teams", "semua"):
            out += SEG
        elif k in ("semua territory", "per territory", "semua divisi", "all territories"):
            out += TERRITORIES
        else:
            out.append(part.strip())
    seen, res = set(), []
    for t in out:
        if t.lower() not in seen:
            seen.add(t.lower()); res.append(t)
    return res


def slug(t):
    return re.sub(r"[^a-z0-9]+", "_", t.lower()).strip("_")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--teams", required=True)
    ap.add_argument("--cutoff", default=None, help="dd/mm/yyyy; default hari ini")
    ap.add_argument("--stage", choices=["collect", "build", "all"], default="all")
    ap.add_argument("--no-2027-detail", action="store_true")
    ap.add_argument("--out", default=None, help="default: Management Report Team <tim>_<dd-mm-yyyy>.pdf di reports/")
    a = ap.parse_args()
    teams = split_teams(a.teams)
    if not teams:
        sys.exit("ERROR: --teams kosong")
    cutoff = a.cutoff or datetime.now().strftime("%d/%m/%Y")
    rep = os.path.join(SKILL, "reports")
    os.makedirs(rep, exist_ok=True)
    files, labels = [], []
    for t in teams:
        f = os.path.join(rep, f"data_{slug(t)}.json")
        if a.stage in ("collect", "all"):
            cmd = [sys.executable, os.path.join(HERE, "collect_data.py"), "--team", t, "--cutoff", cutoff, "--out", f]
            if a.no_2027_detail:
                cmd.append("--no-2027-detail")
            print(f"== collect: {t}")
            r = subprocess.run(cmd)
            if r.returncode != 0:
                sys.exit(f"ERROR: collect_data gagal untuk tim '{t}' (lihat pesan di atas); tidak ada PDF dibuat.")
        elif not os.path.exists(f):
            sys.exit(f"ERROR: {f} belum ada; jalankan --stage collect dulu.")
        import json
        labels.append(json.load(open(f, encoding="utf-8")).get("team", t))
        files.append(f)
    if a.stage == "collect":
        print("DATA SIAP (edit JSON bila perlu), file:", *files, sep="\n  ")
        return
    d = cutoff.replace("/", "-")
    name = a.out or os.path.join(rep, f"Management Report Team {' dan '.join(labels) if len(labels) <= 3 else 'Semua Tim'}_{d}.pdf")
    r = subprocess.run([sys.executable, os.path.join(HERE, "build_report.py"), *files, "--out", name,
                        "--png", name.rsplit(".", 1)[0] + ".png"])
    print("PDF:", name)
    sys.exit(r.returncode)


if __name__ == "__main__":
    main()
