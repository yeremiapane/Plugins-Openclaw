#!/usr/bin/env python3
"""
collect_data.py — Single permanent data collection script for Management Report Team.
Usage: python3 scripts/collect_data.py --team Enterprise --cutoff 17/11/2026
Writes: reports/data_enterprise.json
"""

import sys
import argparse, json, re, subprocess, sys, os
from datetime import datetime, date, timedelta
from pathlib import Path
from collections import defaultdict

# ---------------------------------------------------------------------------
# CONFIG
# ---------------------------------------------------------------------------
EXCEL_PATH = "/home/support/Sales-Performance-Ai/sales-performance/data/Achievement_Report_2026.xlsx"
HISTORY_PATH = "/home/support/.openclaw/workspace/data/management_report_history.json"
API_CRM = "http://10.254.201.82:8000"

ENTERPRISE_TERRITORIES = {
    "Public Sector", "Telco, Media, & Technology", "Financial Services Industry",
    "Manufacture, Logistic, & Healthcare", "Retail", "Ai & Cloud Solution",
    "IT Professional Solution", "Retail & SMB"
}
HEAD_SALES_ENTERPRISE = {
    "Roy Wahana", "Robert Simatupang", "Hilmadriasti",
    "Dwi Permadi", "Lazarus Bona Simarmata", "Harry Nugroho", "Bagas Dirgantara"
}
SMB_REGIONS = {"utara": "SMB Bag Utara", "barat": "SMB Bag Barat",
               "timur": "SMB Bag Timur", "selatan": "SMB Bag Selatan"}

# Satu tim = satu territory di Excel (Head = baris No=1 di territory itu). Grup: Enterprise, SMB All, All.
# Alias -> nama territory Excel. Tambah tim/alias baru di sini.
TERRITORY_ALIASES = {
    "Public Sector": ["public sector", "ps"],
    "Telco, Media, & Technology": ["tmt", "telco media technology", "telco media dan technology", "telco"],
    "Financial Services Industry": ["fsi", "financial services industry", "financial services"],
    "Manufacture, Logistic, & Healthcare": ["mlh", "manufacture logistic healthcare", "manufacture logistic dan healthcare", "manufacture"],
    "Retail": ["retail"],
    "Ai & Cloud Solution": ["ai cloud solution", "ai cloud", "ai dan cloud solution", "ai & cloud solution", "aics"],
    "IT Professional Solution": ["it professional solution", "it professional", "ips"],
    "SMB Bag Utara": ["smb utara", "smb bag utara", "smb wilayah utara"],
    "SMB Bag Barat": ["smb barat", "smb bag barat", "smb wilayah barat"],
    "SMB Bag Timur": ["smb timur", "smb bag timur", "smb wilayah timur"],
    "SMB Bag Selatan": ["smb selatan", "smb bag selatan", "smb wilayah selatan"],
}
SMB_TERRITORIES = set(SMB_REGIONS.values()) | {"Retail & SMB"}


def _nk(x):
    import re as _re
    return " ".join(_re.sub(r"[^a-z0-9]+", " ", str(x).lower().replace("&", " ")).split())


ENT_HIST = ["Public Sector", "Telco, Media, & Technology", "Financial Services Industry",
            "Manufacture, Logistic, & Healthcare", "Retail", "Retail & SMB", "Ai & Cloud Solution", "IT Professional Solution"]
SMB_HIST = ["SMB Bag Utara", "SMB Bag Barat", "SMB Bag Timur", "SMB Bag Selatan", "Retail & SMB", "SMB"]

# Tim Regional = sheet Excel "Regional" (bukan "Commercial"), CRM endpoint "regional"; deals_of_team di CRM = nama territory.
# Boleh seluruh Regional, atau hanya sebagian territory (mis. "Regional Jabar/Jatim", "Jakarta"). Tambah alias di sini.
REGIONAL_ALIASES = {
    "Reg West Java": ["west java", "jawa barat", "jabar", "jabar west java"],
    "Reg Central Java": ["central java", "jawa tengah", "jateng", "yogyakarta", "diy"],
    "Reg East Java": ["east java", "jawa timur", "jatim"],
    "Reg Bali": ["bali", "nusra", "bali nusra"],
    "Reg Sulawesi": ["sulawesi", "sulsel", "makassar"],
    "Reg Kalimantan": ["kalimantan", "kalbar", "kaltim", "kalsel"],
    "Reg Sumatera": ["sumatera", "sumatra", "sumbagut", "sumbagsel", "sumut"],
    "Reg Jakarta": ["jakarta", "dki", "dki jakarta", "jabodetabek"],
}
REGIONAL_ALL = ("regional", "regional all", "all regional", "regional semua", "semua regional", "seluruh regional",
                "regional all teams", "reg all", "regionals")
REGIONAL_HIST = ["Regional"]


def _regional_territories(team):
    """'Regional' -> semua; 'Regional Jabar/Jatim', 'Jakarta', 'Reg West Java & Reg Bali' -> subset. Selain itu None."""
    import re as _re
    raw = str(team).strip().lower()
    k = _nk(raw)
    if k in REGIONAL_ALL:
        return list(REGIONAL_ALIASES)
    body = _re.sub(r"^(regional|region|reg)[\s:\-]+", "", raw)
    parts = [_nk(x) for x in _re.split(r"\s*(?:/|,|&|\+|;|\bdan\b|\band\b)\s*", body) if _nk(x)]
    found = []
    for part in parts:
        part = _re.sub(r"^(regional|region|reg)\s+", "", part)
        hit = None
        for terr, al in REGIONAL_ALIASES.items():
            if part == _nk(terr) or part == _nk(terr[4:]) or part in [_nk(a) for a in al]:
                hit = terr
                break
        if not hit:
            return None
        if hit not in found:
            found.append(hit)
    return found or None


def team_profile(team):
    p = _team_profile(team)
    # history_key = kunci tempat snapshot disimpan; history_keys = sumber pembanding (urutan rendah -> tinggi, kunci sendiri terakhir)
    lab = p["label"]
    p.setdefault("sheet", "Commercial")
    p.setdefault("deal_teams", None)
    if p.get("regional"):
        if lab == "Regional":
            p["history_key"], p["history_keys"] = "Regional", REGIONAL_HIST + sorted(p["territories"]) + ["Regional"]
        else:
            p["history_key"] = lab
            p["history_keys"] = REGIONAL_HIST + sorted(p["territories"]) + [lab]
    elif lab == "Enterprise":
        p["history_key"], p["history_keys"] = "Enterprise", ENT_HIST + ["Enterprise"]
    elif lab == "SMB All":
        p["history_key"], p["history_keys"] = "SMB All", SMB_HIST + ["SMB All"]
    elif lab == "All Team":
        p["history_key"], p["history_keys"] = "All Team", ENT_HIST + SMB_HIST + ["Enterprise", "SMB All", "All Team"]
    else:
        main_t = sorted(p["territories"], key=lambda t: t == "Retail & SMB")[0]
        p["history_key"], p["history_keys"] = main_t, [t for t in p["territories"] if t != main_t] + [main_t]
    return p


def _team_profile(team):
    """Profil tim. api = endpoint CRM (list), owner_filter = saring deal CRM berdasarkan anggota Excel tim."""
    k = _nk(team)
    if k in ("enterprise", "ent"):
        return {"label": "Enterprise", "territories": set(ENTERPRISE_TERRITORIES), "api": ["enterprise"],
                "owner_filter": False, "heads": set(HEAD_SALES_ENTERPRISE)}
    if k in ("smb all", "smb", "smb semua", "smb all regions"):
        return {"label": "SMB All", "territories": set(SMB_TERRITORIES), "api": ["smb"], "owner_filter": False, "heads": set()}
    if k in ("all", "semua", "semua tim", "all team", "all teams", "commercial", "seluruh tim"):
        return {"label": "All Team", "territories": set(ENTERPRISE_TERRITORIES) | SMB_TERRITORIES, "api": ["enterprise", "smb"],
                "owner_filter": False, "heads": set()}
    reg = _regional_territories(team)
    if reg:
        allreg = len(reg) == len(REGIONAL_ALIASES)
        short = [t[4:] for t in reg]
        return {"label": "Regional" if allreg else "Regional " + " + ".join(short), "territories": set(reg),
                "api": ["regional"], "owner_filter": False, "heads": set(), "sheet": "Regional",
                "deal_teams": None if allreg else set(reg), "regional": True}
    for terr, aliases in TERRITORY_ALIASES.items():
        if k == _nk(terr) or k in [_nk(a) for a in aliases]:
            terrs = {terr}
            if terr == "Retail":
                terrs.add("Retail & SMB")
            return {"label": terr.replace("Bag ", ""), "territories": terrs,
                    "api": ["smb"] if terr.startswith("SMB") else ["enterprise"], "owner_filter": True, "heads": set()}
    sup = ["Enterprise", "SMB All", "All Team", "Regional (atau sebagian: Regional Jabar/Jatim, Jakarta, ...)"] + list(TERRITORY_ALIASES)
    sys.exit(f"ERROR: tim '{team}' belum didukung di collect_data.py. Didukung: {', '.join(sup)}. "
             f"Tambahkan di team_profile()/TERRITORY_ALIASES, jangan memakai data tim lain.")


PROFILE = team_profile("Enterprise")

RESIGNED = {"Eko", "Sheilla", "Edwin", "Kanopan", "Dulkarim", "Sabili", "Rizky"}

# Column indices in Excel Commercial (0-based, header row=2, data from row=3)
COL_NO = 0; COL_NAME = 1; COL_JOIN = 4; COL_TERR = 5; COL_STATUS = 6
COL_TOTAL_YTD = 73; COL_YTD_PCT = 74
COL_GAP = 110; COL_LOP = 111; COL_VS_GAP = 112

# ---------------------------------------------------------------------------
# HELPERS
# ---------------------------------------------------------------------------

def curl_json(url, out_file=None):
    if out_file:
        cmd = ["curl", "-sL", url, "-o", out_file]
        r = subprocess.run(cmd, capture_output=True, text=True)
        if r.returncode != 0:
            return None
        try:
            with open(out_file) as f:
                return json.load(f)
        except:
            return None
    else:
        r = subprocess.run(["curl", "-sL", url], capture_output=True, text=True)
        if r.returncode != 0:
            return None
        try:
            return json.loads(r.stdout)
        except:
            return None


def parse_date_api(s):
    """Parse various date strings to date."""
    if not s:
        return None
    # "Thu, 28 May 2026 00:00:00 GMT"
    try:
        return datetime.strptime(s[:16], "%a, %d %b %Y").date()
    except:
        pass
    for fmt in ["%Y-%m-%d", "%d/%m/%Y"]:
        try:
            return datetime.strptime(s[:10], fmt).date()
        except:
            pass
    return None


def fmt_rp(val):
    if val is None:
        return "-"
    try:
        val = float(val)
    except (TypeError, ValueError):
        return "-"
    jt = val / 1_000_000
    sign = "-" if jt < 0 else ""
    abs_jt = abs(jt)
    s = f"{abs_jt:,.1f}".replace(",", "X").replace(".", ",").replace("X", ".")
    return f"{sign}{s}"


def fmt_pct_ratio(r):
    """Format 0.1862 → '18,62%'"""
    if r is None:
        return "-"
    return f"{float(r)*100:.2f}%".replace(".", ",")


def fmt_date(d):
    if d is None:
        return "-"
    if isinstance(d, (datetime,)):
        return d.strftime("%d/%m/%Y")
    if isinstance(d, date):
        return d.strftime("%d/%m/%Y")
    if isinstance(d, str):
        pd = parse_date_api(d)
        if pd:
            return pd.strftime("%d/%m/%Y")
    return str(d)[:10]


def name2(name):
    if not name:
        return "-"
    return " ".join(str(name).split()[:2])


def ap10(text):
    if not text:
        return "⚠"
    words = str(text).split()
    if len(words) <= 24:
        return str(text)
    return " ".join(words[:24]) + "..."


def svc5(text):
    if not text:
        return "-"
    words = str(text).split()
    if len(words) <= 9:
        return str(text)
    return " ".join(words[:9]) + "..."


def fc_label(raw):
    if not raw:
        return "-"
    r = raw.lower().strip()
    if r in ("committed", "commited"):
        return "Committed"
    if r in ("best-case", "best case"):
        return "Best Case"
    if r in ("hot lead", "hotlead"):
        return "Hot Lead"
    return raw


def stage_short(raw):
    if not raw:
        return "-"
    r = raw.lower()
    if "negotiation" in r:
        return "Negotiation"
    if "proposal" in r:
        return "Proposal"
    if "survey boq" in r or "survey" in r:
        return "Survey BOQ"
    return raw


# ---------------------------------------------------------------------------
# STEP 1: READ EXCEL — HEAD SALES ENTERPRISE
# ---------------------------------------------------------------------------

def read_excel_enterprise():
    import openpyxl
    wb = openpyxl.load_workbook(EXCEL_PATH, read_only=True, data_only=True)
    ws = wb[PROFILE.get('sheet', 'Commercial')]

    rows = []
    for row in ws.iter_rows(min_row=3, values_only=True):
        if len(row) <= COL_NAME:
            continue
        name = row[COL_NAME]
        if not name:
            continue
        name = str(name).strip()
        status = str(row[COL_STATUS]).strip() if len(row) > COL_STATUS else ""
        terr = str(row[COL_TERR]).strip() if len(row) > COL_TERR else ""
        no_val = str(row[COL_NO]).strip() if len(row) > COL_NO else ""

        if terr not in PROFILE["territories"]:
            continue
        if status.lower() != "active":
            continue
        if name in RESIGNED:
            continue

        is_head = (name in PROFILE["heads"]) or (no_val in ("1", "1.0"))

        rows.append({
            "name": name, "territory": terr, "status": status,
            "is_head": is_head, "no": no_val,
            "join_raw": row[COL_JOIN] if len(row) > COL_JOIN else None,
            "total_ytd": row[COL_TOTAL_YTD] if len(row) > COL_TOTAL_YTD else None,
            "ytd_pct": row[COL_YTD_PCT] if len(row) > COL_YTD_PCT else None,
            "gap": row[COL_GAP] if len(row) > COL_GAP else None,
            "lop": row[COL_LOP] if len(row) > COL_LOP else None,
            "vs_gap": row[COL_VS_GAP] if len(row) > COL_VS_GAP else None,
        })

    wb.close()

    # Deduplicate by name: keep first occurrence
    seen = set()
    deduped = []
    for r in rows:
        if r["name"] not in seen:
            seen.add(r["name"])
            deduped.append(r)
    return deduped


# ---------------------------------------------------------------------------
# STEP 2: TREND FROM HISTORY
# ---------------------------------------------------------------------------

def _add_months(d, n):
    from calendar import monthrange
    y, m = d.year, d.month + n
    while m <= 0:
        m += 12; y -= 1
    while m > 12:
        m -= 12; y += 1
    return date(y, m, min(d.day, monthrange(y, m)[1]))


def merged_history(keys):
    """Gabungkan snapshot dari beberapa kunci history per tanggal (kunci terakhir menimpa)."""
    try:
        with open(HISTORY_PATH) as f:
            hist = json.load(f)
    except Exception:
        return []
    by_date = {}
    for k in keys:
        for e in hist.get(k, []):
            try:
                by_date.setdefault(e["date"], {}).update(e.get("sales", {}))
            except Exception:
                pass
    out = []
    for ds, sales in by_date.items():
        try:
            out.append((datetime.strptime(ds, "%Y-%m-%d").date(), sales))
        except Exception:
            pass
    return sorted(out, key=lambda x: x[0])


def get_trend(history_keys, cutoff_date, window_months=2, max_points=8):
    """Tren BERJALAN 2 bulan: pembanding = snapshot terdekat ke (cutoff - 2 bulan); series = titik-titik snapshot
    di antara awal window dan cutoff (di-resample <= max_points) supaya terlihat arah selama 2 bulan, bukan 1 hari."""
    if isinstance(history_keys, str):
        history_keys = [history_keys]
    hist = [(d, sl) for d, sl in merged_history(history_keys) if d < cutoff_date]
    if not hist:
        return {}
    start = _add_months(cutoff_date, -window_months)
    names = set()
    for _, sl in hist:
        names.update(sl.keys())
    result = {}
    for name in names:
        pts = [(d, float(sl[name])) for d, sl in hist if name in sl and sl[name] is not None]
        if not pts:
            continue
        near = [p for p in pts if abs((p[0] - start).days) <= 14]
        if near:
            base = min(near, key=lambda p: abs((p[0] - start).days))
        else:
            inwin = [p for p in pts if p[0] >= start]
            if inwin:
                base = inwin[0]                      # titik paling awal di dalam window
            else:
                before = [p for p in pts if p[0] < start]
                base = before[-1] if before and (start - before[-1][0]).days <= 45 else None
        if not base:
            continue
        series = [p for p in pts if p[0] >= base[0]]
        if len(series) > max_points - 1:             # sisakan 1 slot untuk titik 'sekarang'
            step = (len(series) - 1) / (max_points - 2)
            idx = sorted({0, len(series) - 1} | {round(i * step) for i in range(max_points - 1)})
            series = [series[i] for i in idx]
        result[name] = {"compare_pct": base[1], "compare_date": base[0].strftime("%d/%m"),
                        "series": [round(p[1], 2) for p in series], "series_dates": [p[0].strftime("%d/%m") for p in series]}
    return result


def save_snapshot(team_key, cutoff_date, head_rows):
    try:
        try:
            with open(HISTORY_PATH) as f:
                hist = json.load(f)
        except:
            hist = {}

        entries = hist.get(team_key, [])
        date_str = cutoff_date.strftime("%Y-%m-%d")
        entries = [e for e in entries if e.get("date") != date_str]

        sales_snap = {}
        for r in head_rows:
            pct = r.get("ytd_pct")
            if pct is not None:
                sales_snap[r["name"]] = round(float(pct) * 100, 2)

        entries.append({"date": date_str, "sales": sales_snap})
        hist[team_key] = entries

        with open(HISTORY_PATH, "w") as f:
            json.dump(hist, f, indent=2)
        print(f"[INFO] Snapshot saved: {team_key} {date_str}")
    except Exception as e:
        print(f"WARNING: Could not save history snapshot: {e}")


# ---------------------------------------------------------------------------
# STEP 3: FETCH ALL ENTERPRISE DEALS (paginated)
# ---------------------------------------------------------------------------

def crm_url(suffix, query="", api=None):
    """URL CRM sesuai tim aktif (endpoint + filter deals_of_team bila ada)."""
    q = [x for x in (query,) if x]
    return f"{API_CRM}/api/sales/deals/{api or PROFILE['api'][0]}{suffix}" + ("?" + "&".join(q) if q else "")


def fetch_deals_paginated(url_base, label="deals"):
    """Fetch all pages. Stop when page returns < 200 items."""
    all_deals = []
    page = 1
    per_page = 200
    while True:
        sep = "&" if "?" in url_base else "?"
        url = f"{url_base}{sep}per_page={per_page}&page={page}"
        resp = curl_json(url)
        if not resp or not resp.get("success"):
            print(f"WARNING: {label} page {page} failed")
            break
        inner = resp.get("data", {}).get("data", [])
        all_deals.extend(inner)
        if len(inner) < per_page:
            break  # last page
        page += 1
        if page > 50:
            break
    print(f"[INFO] Fetched {len(all_deals)} {label}")
    return all_deals


_MEMBER_IDX = None


def _norm(n): return " ".join(str(n).lower().split())


def team_filter(deals):
    """Untuk tim satu-territory: hanya deal milik anggota tim (nama pemilik cocok dengan Excel)."""
    global _MEMBER_IDX
    if PROFILE.get("deal_teams"):
        want = {_nk(t) for t in PROFILE["deal_teams"]}
        out = [d for d in deals if _nk(d.get("deals_of_team") or "") in want]
        print(f"[INFO] filter territory Regional {sorted(PROFILE['deal_teams'])}: {len(deals)} -> {len(out)} deals")
        return out
    if not PROFILE["owner_filter"]:
        return deals
    if _MEMBER_IDX is None:
        _MEMBER_IDX = [_norm(nm).split() for nm, _ in read_members()]
    out = []
    for d in deals:
        ot = set(_norm(d.get("sales_owner_name") or "").split())
        if ot and any(ot <= set(m) or set(m) <= ot or names_cover(_norm(d.get("sales_owner_name") or "").split(), m) for m in _MEMBER_IDX):
            out.append(d)
    print(f"[INFO] filter anggota tim: {len(deals)} -> {len(out)} deals")
    if deals and not out:
        print(f"WARNING: tidak ada deal CRM untuk anggota tim {PROFILE['label']} (nama pemilik deal tidak cocok / tim belum punya deal di CRM)")
    return out


def _fetch_multi(suffix_query, label):
    allx = []
    for api in PROFILE["api"]:
        allx.extend(fetch_deals_paginated(crm_url("", suffix_query, api), f"{api} {label}"))
    return team_filter(allx)


def fetch_all_deals(status_filter="in_progress"):
    return _fetch_multi(f"status={status_filter}", f"{status_filter} deals")


def fetch_all_deals_no_filter():
    return _fetch_multi("", "all-stage deals (CR)")


# ---------------------------------------------------------------------------
# STEP 4: FETCH CHANGE LOGS
# ---------------------------------------------------------------------------

def fetch_change_logs():
    out = []
    for api in PROFILE["api"]:
        out.extend(_fetch_change_logs_api(api))
    return team_filter(out)


def _fetch_change_logs_api(api):
    """Fetch in-progress deals dengan moved_back=true untuk satu endpoint."""
    all_cl = []
    cursor = None
    while True:
        url = crm_url("/change_logs", "status=in_progress&moved_back=true&sort=revenue&per_page=200", api)
        if cursor:
            url += f"&cursor={cursor}"
        resp = curl_json(url)
        if not resp or not resp.get("success"):
            print("WARNING: change_logs fetch failed")
            break
        inner = resp.get("data", {}).get("data", [])
        all_cl.extend(inner)
        has_more = resp.get("data", {}).get("has_more", False)
        cursor = resp.get("data", {}).get("next_cursor")
        if not has_more or not cursor:
            break
    print(f"[INFO] Change log deals (moved_back, {api}): {len(all_cl)}")
    return all_cl


# ---------------------------------------------------------------------------
# STEP 5: BUILD MUNDUR MAP
# ---------------------------------------------------------------------------

def build_mundur_map(change_log_deals):
    mundur_map = {}
    for deal in change_log_deals:
        did = str(deal.get("id") or "")
        ecc = deal.get("expected_close_change") or {}
        mundur_n = ecc.get("moved_back", 0)
        first = ecc.get("first", "")
        last = ecc.get("last", "")
        # Format dates
        fd = parse_date_api(first)
        ld = parse_date_api(last)
        mundur_map[did] = {
            "mundur_n": mundur_n,
            "first": fd.strftime("%d/%m") if fd else "-",
            "last": ld.strftime("%d/%m") if ld else "-",
        }
    return mundur_map


# ---------------------------------------------------------------------------
# STEP 6: BUILD CR MAP
# ---------------------------------------------------------------------------

def build_cr_map(all_stage_deals):
    """CR = Closed Won / (Proposal + Negotiation + Closed Won + Lost) per sales owner."""
    owner_counts = defaultdict(lambda: {"prop": 0, "nego": 0, "won": 0, "lost": 0})
    for deal in all_stage_deals:
        owner = deal.get("sales_owner_name") or ""
        stage = (deal.get("deals_stage") or "").lower()
        if "proposal" in stage:
            owner_counts[owner]["prop"] += 1
        elif "negotiation" in stage:
            owner_counts[owner]["nego"] += 1
        elif "closed won" in stage or "won" in stage:
            owner_counts[owner]["won"] += 1
        elif "closed lost" in stage or "lost" in stage:
            owner_counts[owner]["lost"] += 1

    cr_map = {}
    for owner, c in owner_counts.items():
        denom = c["prop"] + c["nego"] + c["won"] + c["lost"]
        cr_map[owner] = round((c["won"] / denom * 100) if denom > 0 else 0.0, 2)
    return cr_map


def _tok_eq(a, b):
    """Dua token nama dianggap sama: identik, salah satu awalan/inisial dari yang lain (T = Taufik), atau mirip (typo kecil)."""
    if a == b:
        return True
    if min(len(a), len(b)) <= 2 and (a.startswith(b) or b.startswith(a)):
        return True            # inisial
    if min(len(a), len(b)) >= 4:
        import difflib
        return difflib.SequenceMatcher(None, a, b).ratio() >= 0.88
    return False


def names_cover(x, y):
    """x, y = daftar token nama. True bila semua token nama yang lebih pendek cocok ke token nama lain (urutan bebas),
    dan token pertama keduanya cocok (nama depan harus sama) - mencegah salah-tempel antar orang."""
    if not x or not y:
        return False
    a, b = (x, y) if len(x) <= len(y) else (y, x)
    if not _tok_eq(x[0], y[0]):
        return False
    return all(any(_tok_eq(t, u) for u in b) for t in a)


def read_members():
    """Semua baris Excel di territory tim (status apa pun, kecuali resigned): [(nama, territory)]."""
    import openpyxl
    wb = openpyxl.load_workbook(EXCEL_PATH, read_only=True, data_only=True)
    ws = wb[PROFILE.get('sheet', 'Commercial')]
    out = []
    for row in ws.iter_rows(min_row=3, values_only=True):
        if len(row) <= COL_TERR or not row[COL_NAME]:
            continue
        terr = str(row[COL_TERR]).strip()
        nm = str(row[COL_NAME]).strip()
        if terr in PROFILE["territories"] and nm not in RESIGNED:
            out.append((nm, terr))
    wb.close()
    return out


def build_cr_map_team(all_stage_deals, members, head_rows):
    """CR Head = Closed Won / (Proposal+Negotiation+Won+Lost) atas SEMUA leads member timnya (territory yang sama)."""
    cr_map = build_cr_map(all_stage_deals)          # per owner (fallback)
    def norm(n): return " ".join(str(n).lower().split())
    owner_terr = {}
    for nm, terr in members:
        owner_terr[norm(nm)] = terr
        owner_terr.setdefault(norm(name2(nm)), terr)
    counts = defaultdict(lambda: {"prop": 0, "nego": 0, "won": 0, "lost": 0})
    unmatched = set()
    for deal in all_stage_deals:
        owner = deal.get("sales_owner_name") or ""
        terr = owner_terr.get(norm(owner)) or owner_terr.get(norm(name2(owner)))
        if not terr and owner:   # fallback: token nama saling mencakup, hanya bila tepat satu kandidat
            ot = set(norm(owner).split())
            cand = {t for nm, t in members if ot and (ot <= set(norm(nm).split()) or set(norm(nm).split()) <= ot
                                                       or names_cover(norm(owner).split(), norm(nm).split()))}
            if len(cand) == 1:
                terr = cand.pop()
        if not terr:
            unmatched.add(owner); continue
        st = (deal.get("deals_stage") or "").lower()
        key = "prop" if "proposal" in st else "nego" if "negotiation" in st else "won" if "won" in st else "lost" if "lost" in st else None
        if key: counts[terr][key] += 1
    for h in head_rows:
        c = counts.get(h["territory"])
        if PROFILE["owner_filter"] or (PROFILE["label"] in ("SMB All", "All Team") and h["territory"] == "Retail & SMB"):   # Head Retail & SMB ALL = semua wilayah SMB
            c = {k: sum(v[k] for v in counts.values()) for k in ("prop", "nego", "won", "lost")}
        if c:
            den = sum(c.values())
            cr_map[h["name"]] = round(c["won"] / den * 100, 2) if den else 0.0
    if unmatched:
        print(f"[INFO] CR: {len(unmatched)} nama pemilik deal tidak cocok dengan Excel (tidak dihitung ke Head): {sorted(unmatched)[:8]}")
    return cr_map


# ---------------------------------------------------------------------------
# STEP 7: BUILD SECTION 2/3 (Top 5 OTC & MRC)
# ---------------------------------------------------------------------------

def build_top5(all_deals, mundur_map, cutoff_date):
    cur_month_start = cutoff_date.replace(day=1)
    # Next month end
    if cutoff_date.month == 12:
        next_month_end = date(cutoff_date.year + 1, 1, 1) - timedelta(days=1)
    else:
        next_month_end = date(cutoff_date.year, cutoff_date.month + 1, 1).replace(day=28)
        # Last day of next month
        if cutoff_date.month + 1 <= 12:
            nm = cutoff_date.month + 1
            ny = cutoff_date.year
        else:
            nm = 1
            ny = cutoff_date.year + 1
        # Find last day
        from calendar import monthrange
        next_month_end = date(ny, nm, monthrange(ny, nm)[1])

    valid_fc = {"committed", "commited", "best-case", "best case"}
    valid_stage_kw = ["proposal", "negotiation", "survey boq"]

    eligible = []
    for deal in all_deals:
        fc = (deal.get("forecast_categories") or "").lower().strip()
        stage = (deal.get("deals_stage") or "").lower()
        if fc not in valid_fc:
            continue
        if not any(s in stage for s in valid_stage_kw):
            continue
        close_dt = parse_date_api(deal.get("expected_close_date") or "")
        if not close_dt:
            continue
        if not (cur_month_start <= close_dt <= next_month_end):
            continue
        eligible.append(deal)

    def svc_type(deal):
        t = (deal.get("type_of_service") or "").lower()
        if t in ("one time", "otc", "onetime", "one-time"):
            return "OTC"
        if t in ("monthly", "mrc", "monthly recurring"):
            return "MRC"
        return t.upper()[:3] if t else "?"

    otc = [d for d in eligible if svc_type(d) == "OTC"]
    mrc = [d for d in eligible if svc_type(d) == "MRC"]
    def _r(d):
        try:
            return float(d.get("revenue_in_rp") or 0)
        except:
            return 0.0
    otc.sort(key=_r, reverse=True)
    mrc.sort(key=_r, reverse=True)

    def to_row(deal):
        did = str(deal.get("id") or "")
        try:
            rev = float(deal.get("revenue_in_rp") or 0)
        except:
            rev = 0.0
        try:
            gp = float(deal.get("gp_percentage") or 0)
        except:
            gp = 0.0
        close_dt = parse_date_api(deal.get("expected_close_date") or "")
        close_fmt = close_dt.strftime("%d/%m/%Y") if close_dt else "-"
        if close_dt and close_dt < cutoff_date:
            close_fmt += "⚠"
        fc = fc_label(deal.get("forecast_categories"))
        stage = stage_short(deal.get("deals_stage"))
        owner = name2(deal.get("sales_owner_name"))
        account = name2(deal.get("sales_account_name") or deal.get("account_name") or "-")
        service = svc5(deal.get("service_name"))
        st = svc_type(deal)
        ap = ap10(deal.get("action_plan"))

        mi = mundur_map.get(did, {})
        mundur_n = mi.get("mundur_n", 0)
        mf = mi.get("first", "-")
        ml = mi.get("last", "-")
        if mundur_n > 0:
            mundur_str = f"{mundur_n}x ({mf}→{ml})"
        else:
            mundur_str = "0"

        return {
            "account": account, "project": service, "type": st,
            "value": fmt_rp(rev),
            "gp": f"{float(gp):.1f}%".replace(".", ",") if gp else "-",
            "est_close": close_fmt, "status": fc,
            "mundur": f"{mundur_n}x", "mundur_detail": f"{mf}→{ml}" if mundur_n > 0 else "",
            "pic": owner, "next_step": ap,
            "_rev": rev,
        }

    otc_rows = [to_row(d) for d in otc[:5]]
    mrc_rows = [to_row(d) for d in mrc[:5]]
    def safe_rev(d):
        try:
            return float(d.get("revenue_in_rp") or 0)
        except:
            return 0.0
    total_otc = sum(safe_rev(d) for d in otc[:5])
    total_mrc = sum(safe_rev(d) for d in mrc[:5])

    s2 = {
        "total": fmt_rp(total_otc),
        "note": f"hanya {len(otc)} deal memenuhi filter" if len(otc) < 5 else "",
        "rows": otc_rows,
    }
    s3 = {
        "total": fmt_rp(total_mrc),
        "note": f"hanya {len(mrc)} deal memenuhi filter" if len(mrc) < 5 else "",
        "rows": mrc_rows,
    }
    return s2, s3


# ---------------------------------------------------------------------------
# STEP 8: BUILD PIPELINE (Section 4/5)
# ---------------------------------------------------------------------------

def build_pipeline(all_deals, cutoff_date):
    from calendar import monthrange
    exclude_stage_kw = ["closed won", "closed lost", "won", "lost"]

    deals_2026 = []
    deals_2027 = []
    for deal in all_deals:
        stage = (deal.get("deals_stage") or "").lower()
        if any(s in stage for s in exclude_stage_kw):
            continue
        close_dt = parse_date_api(deal.get("expected_close_date") or "")
        yr = close_dt.year if close_dt else None
        if yr == 2026:
            deals_2026.append((deal, close_dt))
        elif yr == 2027:
            deals_2027.append((deal, close_dt))

    def rev(d):
        try:
            return float(d[0].get("revenue_in_rp") or 0)
        except:
            return 0.0

    # By type 2026
    total_otc = sum(rev(d) for d in deals_2026 if (d[0].get("type_of_service") or "").lower() in ("one time","otc","onetime","one-time"))
    total_mrc = sum(rev(d) for d in deals_2026 if (d[0].get("type_of_service") or "").lower() in ("monthly","mrc","monthly recurring"))
    total_blank_t = sum(rev(d) for d in deals_2026 if (d[0].get("type_of_service") or "").lower() not in ("one time","otc","onetime","one-time","monthly","mrc","monthly recurring"))
    total_2026 = sum(rev(d) for d in deals_2026)

    total_cm = sum(rev(d) for d in deals_2026 if (d[0].get("forecast_categories") or "").lower() in ("committed","commited"))
    total_bc = sum(rev(d) for d in deals_2026 if (d[0].get("forecast_categories") or "").lower() in ("best-case","best case"))
    total_hl = sum(rev(d) for d in deals_2026 if (d[0].get("forecast_categories") or "").lower() in ("hot lead","hotlead"))
    total_blank_fc = sum(rev(d) for d in deals_2026 if not (d[0].get("forecast_categories") or "").strip())

    def pct(part, total):
        if not total:
            return "0,00%"
        return f"{part/total*100:.2f}%".replace(".", ",")

    # Pipeline 2027 by month
    by_month = defaultdict(float)
    for d, dt in deals_2027:
        if dt:
            by_month[dt.month] += rev((d, dt))
    total_2027 = sum(rev(d) for d in deals_2027)

    month_names = ["JAN","FEB","MAR","APR","MAY","JUN","JUL","AUG","SEP","OCT","NOV","DEC"]
    months_2027 = [{"label": month_names[m-1], "value": fmt_rp(by_month.get(m,0)),
                    "pct": pct(by_month.get(m,0), total_2027)} for m in range(1,13)]

    # Top 3 2027 by revenue
    def safe_rev2(x):
        try:
            return float(x[0].get("revenue_in_rp") or 0)
        except:
            return 0.0
    deals_2027_sorted = sorted(deals_2027, key=safe_rev2, reverse=True)
    top3_2027 = []
    for d, dt in deals_2027_sorted[:3]:
        try:
            gp = float(d.get("gp_percentage") or 0)
        except:
            gp = 0.0
        close_fmt = dt.strftime("%d/%m/%Y") if dt else "-"
        fc = fc_label(d.get("forecast_categories"))
        st = (d.get("type_of_service") or "").lower()
        stype = "OTC" if st in ("one time","otc","onetime","one-time") else "MRC"
        owner = name2(d.get("sales_owner_name"))
        account = name2(d.get("sales_account_name") or "-")
        service = svc5(d.get("service_name"))
        ap = ap10(d.get("action_plan"))
        top3_2027.append({
            "account": account, "project": service, "type": stype,
            "value": fmt_rp(d.get("revenue_in_rp") or 0),
            "gp": f"{float(gp):.1f}%".replace(".", ",") if gp else "-",
            "est_close": close_fmt, "status": fc,
            "mundur": "0", "mundur_detail": "",
            "pic": owner, "next_step": ap,
        })

    section5 = {
        "by_type": {
            "title": "(a) By Revenue Type", "subtitle": "Leads on Progress",
            "total": fmt_rp(total_2026),
            "items": [
                {"label": "OTC", "value": fmt_rp(total_otc), "pct": pct(total_otc, total_2026)},
                {"label": "MRC", "value": fmt_rp(total_mrc), "pct": pct(total_mrc, total_2026)},
                {"label": "Blank", "value": fmt_rp(total_blank_t), "pct": pct(total_blank_t, total_2026)},
            ]
        },
        "by_status": {
            "title": "(b) By Pipeline Status", "subtitle": "Total Pipeline",
            "total": fmt_rp(total_2026),
            "items": [
                {"label": "CM", "value": fmt_rp(total_cm), "pct": pct(total_cm, total_2026)},
                {"label": "BC", "value": fmt_rp(total_bc), "pct": pct(total_bc, total_2026)},
                {"label": "HL", "value": fmt_rp(total_hl), "pct": pct(total_hl, total_2026)},
                {"label": "Blank", "value": fmt_rp(total_blank_fc), "pct": pct(total_blank_fc, total_2026)},
            ]
        },
        "pipeline_2027": fmt_rp(total_2027),
        "months_2027": months_2027,
        "top3_2027": top3_2027,
    }
    return section5


# ---------------------------------------------------------------------------
# STEP 9: BUILD SECTION 1 ROWS
# ---------------------------------------------------------------------------

def _is_zero(v):
    """True bila capaian kosong/0 (None, '', '-', 0, atau nilai yang tampil sebagai 0,0)."""
    try:
        return abs(float(str(v).replace(",", ".").strip() or 0)) < 0.05
    except Exception:
        return str(v).strip() in ("", "-", "None")


def _hide_name(name):
    """Nama di Excel bisa lebih panjang (mis. 'Lazarus Bona Simarmata'): cocok bila 2 kata pertama ada di HIDE_WHEN_ZERO."""
    return " ".join(str(name).lower().split()[:2]) in HIDE_WHEN_ZERO


HIDE_WHEN_ZERO = {"lazarus bona", "bagas dirgantara"}   # tampil lagi otomatis setelah Ach YTD > 0


def build_section1(excel_rows, cr_map, trend_map, cutoff_date):
    rows = []
    _n2 = [name2(x["name"]) for x in excel_rows if x["is_head"]]
    dup_names = {n for n in _n2 if _n2.count(n) > 1}   # mis. 3 Head Regional bernama "Ibnu Malik"
    for r in excel_rows:
        if not r["is_head"]:
            continue

        name = r["name"]
        join_dt = r["join_raw"]
        join_fmt = fmt_date(join_dt) if join_dt else "-"

        ytd_pct_ratio = r["ytd_pct"]
        ytd_pct_val = float(ytd_pct_ratio) * 100 if ytd_pct_ratio is not None else 0.0
        ach_rp = fmt_rp(r["total_ytd"])
        ach_pct = f"{ytd_pct_val:.2f}%".replace(".", ",")

        gap_val = r["gap"]
        if gap_val is not None and float(gap_val) < 0:
            gap_fmt = f"-{fmt_rp(abs(float(gap_val)))}"
        elif gap_val is not None:
            gap_fmt = f"+{fmt_rp(float(gap_val))}"
        else:
            gap_fmt = "-"

        lop_fmt = fmt_rp(r["lop"])

        vs_gap_ratio = r["vs_gap"]
        vs_gap_val = float(vs_gap_ratio) * 100 if vs_gap_ratio is not None else 0.0
        low_cov = vs_gap_val < 100.0 if vs_gap_ratio is not None else False
        vs_gap_str = f"{vs_gap_val:.2f}%".replace(".", ",")
        if low_cov:
            vs_gap_str += "⚠"

        # CR — match by full name or first 2 words
        cr_pct = cr_map.get(name) or cr_map.get(name2(name)) or 0.0
        # Try partial match
        if cr_pct == 0.0:
            for owner, cr in cr_map.items():
                if name.split()[0].lower() in owner.lower():
                    cr_pct = cr
                    break
        cr_str = f"{cr_pct:.2f}%".replace(".", ",")

        # Trend
        delta = None
        compare_date = ""
        ti = trend_map.get(name)
        if ti:
            cmp_pct = ti["compare_pct"]
            compare_date = ti["compare_date"]
            diff = ytd_pct_val - cmp_pct
            abs_diff = abs(diff)
            diff_str = f"{abs_diff:.2f}".replace(".", ",")
            if diff > 0.01:
                delta = {"dir": "up", "value": f"{diff_str}%"}
            elif diff < -0.01:
                delta = {"dir": "down", "value": f"{diff_str}%"}
            else:
                delta = {"dir": "flat", "value": "0,00%"}
            delta["from"] = compare_date
            delta["series"] = list(ti.get("series", [])) + [round(ytd_pct_val, 2)]

        rows.append({
            "name": (name2(name) + " (" + r["territory"].replace("Reg ", "") + ")") if (PROFILE.get("regional") and name2(name) in dup_names) else name2(name),
            "role": ("Head Sales · " + r["territory"].replace("Reg ", "")) if PROFILE.get("regional") else "Head Sales",
            "join_date": join_fmt,
            "ach_rp": ach_rp, "ach_pct": ach_pct,
            "delta": delta, "compare_date": compare_date,
            "gap": gap_fmt,
            "lop": lop_fmt,
            "vs_gap": vs_gap_str,
            "low_coverage": low_cov,
            "cr": cr_str,
        })

    # Sort by Ach Rp descending
    def parse_rp_val(s):
        s2 = (s or "").replace(".", "").replace(",", ".").lstrip("+-")
        try:
            return float(s2)
        except:
            return 0
    rows.sort(key=lambda x: parse_rp_val(x["ach_rp"]), reverse=True)
    return rows


# ---------------------------------------------------------------------------
# STEP 10: BUILD SECTION 6 ANALYSIS
# ---------------------------------------------------------------------------

def build_section6(section1_rows, section2, section3, section5, cutoff_date=None):
    """Analisa = REKOMENDASI ke depan (siapa/deal mana yang harus digerakkan & bagaimana), bukan membacakan
    ulang angka yang sudah tampil di Section 1-5. Semua bullet disusun dari data (nama/deal/nominal spesifik)."""
    def num(s):
        try:
            return float(str(s).replace("⚠", "").replace("%", "").replace(".", "").replace(",", ".").strip() or 0)
        except ValueError:
            return 0.0

    def noplan(r):
        ns = (r.get("next_step") or "").strip()
        return ns in ("", "-", "⚠", "⚠️")

    def short(a):
        t = " ".join(str(a).title().split()[:3])
        return re.sub(r"\bPt\b\.?", "PT", t).replace(" Ep", " EP")

    def parse_d(s):
        try:
            return datetime.strptime(s, "%d/%m/%Y").date()
        except (ValueError, TypeError):
            return None

    deals = [r for r in (section2.get("rows", []) + section3.get("rows", []))]
    today = cutoff_date or date.today()

    # ① Prioritas closing
    col1 = []
    firm = sorted([r for r in deals if r.get("status") in ("Committed", "Best Case")], key=lambda r: -num(r.get("value")))
    for r in firm[:2]:
        col1.append(f"{short(r['account'])} Rp {r['value']} jt ({r.get('pic','-')}): pasang sponsor eksekutif dan "
                    f"cek progres tiap 2 hari sampai closing {r.get('est_close','-')} — satu deal ini menggeser Ach.")
    fragile = [r for r in deals if r.get("status") == "Committed" and str(r.get("mundur", "0x")) not in ("0x", "0", "")]
    if fragile:
        col1.append("Committed yang sudah pernah mundur (" + ", ".join(short(r["account"]) for r in fragile[:3]) +
                    "): minta tanggal PO/SPK tertulis dari customer, bukan estimasi lisan; tanpa itu turunkan ke Best Case.")
    short_heads = sorted([r for r in section1_rows if num(r.get("gap")) < 0], key=lambda r: num(r.get("gap")))[:2]
    if short_heads:
        col1.append("Alihkan dukungan presales & pimpinan ke " + " dan ".join(short(r["name"]) for r in short_heads) +
                    " (kekurangan target terbesar), bukan ke yang sudah melampaui target.")

    # ② Celah kinerja
    col2 = []
    low = [r["name"] for r in section1_rows if r.get("low_coverage")]
    if low:
        col2.append(", ".join(short(n) for n in low) + ": pipeline belum menutup gap. Wajib tambah leads baru dan percepat "
                    "leads tahap awal ke Proposal/Negotiation agar coverage ≥100% sebelum akhir bulan.")
    repeat = [r for r in deals if str(r.get("mundur", "0x")).rstrip("x").isdigit() and int(str(r.get("mundur")).rstrip("x")) >= 2]
    if repeat:
        col2.append("Mundur ≥2x (" + ", ".join(short(r["account"]) for r in repeat[:3]) + "): eskalasi ke management, "
                    "minta komitmen tanggal customer atau jujur turunkan kategorinya.")
    noact = [r for r in deals if noplan(r)] + [r for r in (section5.get("top3_2027") or []) if noplan(r)]
    if noact:
        col2.append(f"{len(noact)} lead besar tanpa Action Plan ({', '.join(short(r['account']) for r in noact[:3])}): "
                    "isi minggu ini; lead tanpa next step tidak dihitung sebagai peluang nyata.")
    expired = [r for r in deals if (parse_d(r.get("est_close")) or today) < today]
    if expired:
        col2.append("Est won date sudah lewat (" + ", ".join(short(r["account"]) for r in expired[:3]) + "): revisi tanggal realistis hari ini.")
    blank = next((i for i in section5["by_type"]["items"] if i["label"] == "Blank"), None)
    if blank and num(blank["pct"]) >= 10:
        col2.append("Lead tanpa kategori OTC/MRC masih besar: wajibkan sales melengkapinya agar forecast bisa dipercaya.")

    # ③ Strategi 2027
    col3 = []
    months = section5.get("months_2027") or []
    peak = max(months, key=lambda m: num(m["pct"]), default=None)
    if peak and num(peak["pct"]) >= 40:
        col3.append(f"Pipeline 2027 menumpuk di {peak['label']} ({peak['pct']}): amankan lewat LOI/kontrak dan siapkan resource "
                    "dari Q4 supaya tidak slip; sebarkan target closing ke bulan lain.")
    for r in (section5.get("top3_2027") or [])[:2]:
        col3.append(f"{short(r['account'])} Rp {r['value']} jt ({r.get('est_close','-')}, {r.get('pic','-')}): mulai pre-sales/PoC dan "
                    "petakan decision maker sekarang, jangan menunggu tahun berjalan.")
    if section5.get("top3_2027") and all(r.get("status") == "Hot Lead" for r in section5["top3_2027"]):
        col3.append("Seluruh top lead 2027 masih Hot Lead: terapkan qualification gate (budget, timeline, decision maker) "
                    "sebelum dihitung sebagai forecast.")

    def pad(c, fb):
        return (c or [fb])[:4]

    return [
        {"title": "Prioritas Closing Nov–Des", "bullets": pad(col1, "Tidak ada deal Committed/Best Case yang perlu dikawal khusus.")},
        {"title": "Celah yang Harus Ditutup", "bullets": pad(col2, "Tidak ada celah menonjol; pertahankan disiplin update Action Plan mingguan.")},
        {"title": "Strategi 2027", "bullets": pad(col3, "Belum ada lead 2027 yang cukup besar untuk strategi khusus.")},
    ]


# ---------------------------------------------------------------------------
# MAIN
# ---------------------------------------------------------------------------

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--team", default="Enterprise")
    parser.add_argument("--cutoff", default=None, help="dd/mm/yyyy; default = hari ini")
    parser.add_argument("--no-2027-detail", action="store_true", help="sembunyikan rincian bulan & top-3 2027 di PDF")
    parser.add_argument("--out", default=None)
    args = parser.parse_args()

    global PROFILE
    PROFILE = team_profile(args.team)
    team = PROFILE["label"]
    include_2027_detail = not args.no_2027_detail
    try:
        cutoff_date = datetime.strptime(args.cutoff, "%d/%m/%Y").date()
    except:
        cutoff_date = date.today()

    out_path = args.out or f"reports/data_{team.lower().replace(' ', '_')}.json"
    Path(out_path).parent.mkdir(parents=True, exist_ok=True)

    print(f"[INFO] Team={team}, cutoff={cutoff_date}")

    # Excel
    print("[INFO] Reading Excel Commercial sheet...")
    excel_rows = read_excel_enterprise()
    head_rows_raw = [r for r in excel_rows if r["is_head"]]
    print(f"[INFO] Active {team} rows: {len(excel_rows)}, Head Sales: {len(head_rows_raw)} -> {[r['name'] for r in head_rows_raw]}")
    if not head_rows_raw and PROFILE.get("regional"):
        print(f"WARNING: tidak ada Head Sales/anggota {team} di sheet Regional; Section 1 kosong, Section 2-6 tetap dari deal CRM territory ini.")
    elif not head_rows_raw:
        sys.exit(f"ERROR: tidak ada Head Sales untuk tim {team} di Excel; berhenti (jangan memakai data tim lain).")

    # Trend
    trend_map = get_trend(PROFILE["history_keys"], cutoff_date)
    compare_date = ""
    if trend_map:
        from collections import Counter as _C; compare_date = _C(v.get("compare_date", "") for v in trend_map.values()).most_common(1)[0][0]
    print(f"[INFO] Trend compare date: {compare_date or 'none'}")

    # CRM — in-progress deals (for sections 2/3/4/5)
    all_inprogress = fetch_all_deals("in_progress")

    # CRM — all stage (for CR)
    all_stage = fetch_all_deals_no_filter()

    # Change logs
    cl_deals = fetch_change_logs()
    mundur_map = build_mundur_map(cl_deals)

    # CR map
    cr_map = build_cr_map_team(all_stage, read_members(), head_rows_raw)

    # Build sections
    section2, section3 = build_top5(all_inprogress, mundur_map, cutoff_date)
    section5 = build_pipeline(all_inprogress, cutoff_date)
    # Sembunyikan head tertentu selama capaian (Ach YTD) masih 0; otomatis tampil begitu ada capaian.
    s1_src = [r for r in head_rows_raw
              if not (_hide_name(r["name"]) and _is_zero(r.get("total_ytd")))]
    if len(s1_src) != len(head_rows_raw):
        print(f"[INFO] Section 1: {len(head_rows_raw) - len(s1_src)} head disembunyikan (capaian 0): "
              f"{[r['name'] for r in head_rows_raw if r not in s1_src]}")
    section1_rows = build_section1(s1_src, cr_map, trend_map, cutoff_date)
    section6_cols = build_section6(section1_rows, section2, section3, section5, cutoff_date)

    # Skema v4 (assets/example_enterprise_weekly.json): tanpa section4;
    # section5 = Pipeline 2026 {title, by_type, by_status, pipeline_2027 = total saja}
    section2["title"] = "TOP 5 Leads OTC"
    section3["title"] = "TOP 5 Leads MRC"
    section5_out = {
        "title": "Pipeline 2026",
        "by_type": section5["by_type"],
        "by_status": section5["by_status"],
        "pipeline_2027": section5["pipeline_2027"],
    }
    if include_2027_detail:   # opsional: sesuaikan dengan permintaan super user (--no-2027-detail untuk menyembunyikan)
        section5_out["months_2027"] = [{"month": m["label"], "value": m["value"], "pct": m["pct"]}
                                       for m in section5.get("months_2027", [])]
        section5_out["top3_2027"] = section5.get("top3_2027", [])

    output = {
        "team": team,
        "report_date": cutoff_date.strftime("%d/%m/%Y"),
        "compare_date": compare_date,
        "section1": {"rows": section1_rows, "notes": []},
        "section2": section2,
        "section3": section3,
        "section5": section5_out,
        "section6": {"title": "Analisa", "columns": section6_cols},
    }

    with open(out_path, "w") as f:
        json.dump(output, f, indent=2, ensure_ascii=False)

    print(f"\n[DONE] → {out_path}")
    print(f"  S1 rows: {len(section1_rows)}")
    print(f"  S2 OTC: {len(section2['rows'])} rows, Rp {section2['total']} jt")
    print(f"  S3 MRC: {len(section3['rows'])} rows, Rp {section3['total']} jt")
    print(f"  Pipeline 2026: {section5['by_type']['total']} jt")
    print(f"  Pipeline 2027: {section5['pipeline_2027']} jt")

    # Save snapshot
    save_snapshot(PROFILE["history_key"], cutoff_date, head_rows_raw)


if __name__ == "__main__":
    main()
