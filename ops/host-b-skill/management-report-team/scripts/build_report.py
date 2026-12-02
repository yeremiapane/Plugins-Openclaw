#!/usr/bin/env python3
"""Render a one-page, 16:9 landscape "Management Report - Team X" PDF from a JSON data file.

Usage:
  python build_report.py data.json --out Management_Report_Team_X.pdf [--png preview.png] [--html report.html]

The script never recalculates business numbers. It only (1) draws donut proportions from the
percentages given in the data, and (2) prints consistency WARNINGS so the caller can mention them.
Exit code 0 = rendered with no overflow, 2 = rendered but some box overflows (shorten text / fewer rows).
"""
import argparse, html as _html, json, os, re, sys
from playwright.sync_api import sync_playwright

DASH = "-"
HERE = os.path.dirname(os.path.abspath(__file__))


def _load_theme():
    """Read the :root{...} theme-token block at the top of assets/report.css so the Python-generated bits
    (donut chart slices, legend swatches, the hexagon logo) always match whatever colors are set there.
    This is the ONLY place that should read report.css for colors - everything else gets its color from
    this dict, so editing report.css's :root block alone reskins the whole report, donuts included."""
    try:
        text = open(os.path.join(HERE, "..", "assets", "report.css"), encoding="utf-8").read()
    except OSError:
        return {}
    m = re.search(r":root\s*\{([^}]*)\}", text, re.S)
    if not m:
        return {}
    raw = {k.strip(): v.strip() for k, v in re.findall(r"--([\w-]+)\s*:\s*([^;]+);", m.group(1))}
    # resolve one level of var(--x) references (e.g. --chip-hl-bg:var(--accent-deep))
    for k, v in list(raw.items()):
        vm = re.fullmatch(r"var\(--([\w-]+)\)", v)
        if vm and vm.group(1) in raw:
            raw[k] = raw[vm.group(1)]
    return raw


THEME = _load_theme()


def theme(key, default):
    return THEME.get(key, default)


def esc(v):
    if v is None or (isinstance(v, str) and v.strip() == ""):
        return DASH
    return _html.escape(str(v))


def num(s):
    """Parse Indonesian-format number string -> float (used for consistency checks only)."""
    try:
        t = str(s).replace("Rp", "").replace("jt", "").replace("%", "").replace("+", "").strip()
        return float(t.replace(".", "").replace(",", "."))
    except Exception:
        return None


WARN = ('<svg class="warn" viewBox="0 0 24 22"><path d="M12 1.5 L23 21 H1 Z" fill="#FFC400" stroke="#B88A00" '
        'stroke-width="1.2" stroke-linejoin="round"/><rect x="11" y="8" width="2.2" height="6.5" fill="#222"/>'
        '<rect x="11" y="16.2" width="2.2" height="2.2" fill="#222"/></svg>')
PAUSE = '<span class="pause"><i></i><i></i></span>'
CHIPS = {"CM", "BC", "HL", "PRO", "NEG"}
STATUS_ALIAS = {"COMMITTED": "CM", "BEST-CASE": "BC", "BEST CASE": "BC", "BESTCASE": "BC", "HOT LEAD": "HL",
                "PROPOSAL": "PRO", "NEGOTIATION": "NEG"}
DONUT_COLORS = {"OTC": theme("accent", "#00A651"), "MRC": theme("accent-bright", "#39FF14"),
                "CM": theme("chip-cm-bg", "#00873A"), "BC": theme("chip-bc-bg", "#8CF26B"),
                "HL": theme("chip-hl-bg", "#064E23"), "BLANK": theme("donut-blank", "#B0B0B0")}
FALLBACK = [theme("chip-hl-bg", "#064E23"), theme("accent", "#00A651"), theme("accent-bright", "#39FF14"),
            theme("chip-bc-bg", "#8CF26B"), "#2E7D32", "#B7F7A8"]


def chip(code):
    if code is None or str(code).strip() in ("", DASH):
        return DASH
    k = str(code).strip().upper()
    k = STATUS_ALIAS.get(k, k)
    label = {"PRO": "Pro", "NEG": "Neg"}.get(k, k)
    cls = k.lower() if k in CHIPS else "bc"
    return f'<span class="chip {cls}">{_html.escape(label)}</span>'


def mundur(x, detail=None):
    if x is None or str(x).strip() == "":
        return DASH
    s = f'<span class="red b">{esc(x)}</span>'
    if detail:
        s += f'<div class="red sm">({esc(detail)})</div>'
    return s


def acct(a, p):
    return f'<div class="b">{esc(a)}</div><div class="proj">{esc(p)}</div>'


def spark(vals, color):
    """Mini-grafik tren berjalan (Ach YTD % selama window 2 bulan)."""
    try:
        v = [float(x) for x in vals]
    except Exception:
        return ""
    if len(v) < 3:
        return ""
    lo, hi = min(v), max(v)
    rng = (hi - lo) or 1.0
    w, h = 40, 12
    pts = " ".join(f"{i * w / (len(v) - 1):.1f},{h - 1 - (x - lo) / rng * (h - 2):.1f}" for i, x in enumerate(v))
    return (f'<svg class="spk" viewBox="0 0 {w} {h}" xmlns="http://www.w3.org/2000/svg"><polyline points="{pts}" fill="none" '
            f'stroke="{color}" stroke-width="1.3" stroke-linejoin="round" stroke-linecap="round"/></svg>')


def delta(d):
    if not d:
        return DASH
    v = esc(d.get("value"))
    k = str(d.get("dir", "")).lower()
    sp = spark(d.get("series", []), {"up": "#16a34a", "down": "#dc2626"}.get(k, "#8a8f98"))
    if sp:
        return ({"up": f'<span class="grn b">▲ {v}</span>', "down": f'<span class="red b">▼ {v}</span>'}
                .get(k, f'<span class="gry b">{PAUSE} {v}</span>')) + sp
    if k == "up":
        return f'<span class="grn b">▲ {v}</span>'
    if k == "down":
        return f'<span class="red b">▼ {v}</span>'
    return f'<span class="gry b">{PAUSE} {v}</span>'


def signed(s):
    t = str(s or "").strip()
    if t in ("", DASH):
        return DASH
    cls = "red" if t.startswith("-") else "grn"
    return f'<span class="{cls} b">{esc(t)}</span>'


# ------------------------------------------------------------------ sections
S1_COLS = [  # key, header, td class, always shown
    ("join_date", "Join Date", "", False),
    ("ach_rp", "Ach YTD<br>({unit})", "r", True),
    ("ach_pct", "Ach YTD<br>(%)", "b", True),
    ("nov_mtd", "Nov MTD", "", False),
    ("delta", "Δ 2 bln<br>vs {cmp}", "", False),
    ("gap", "Gap<br>({unit})", "r", True),
    ("lop", "Leads on Progress<br>({unit})", "r", True),
    ("vs_gap", "vs Gap (%)", "", True),
    ("po", "PO", "b", False),
    ("cr", "CR (%)", "b", False),
]


def s1_cell(key, r):
    if key == "delta":
        return delta(r.get("delta"))
    if key == "gap":
        return signed(r.get("gap"))
    if key == "vs_gap":
        vg = esc(r.get("vs_gap"))
        if r.get("low_coverage"):
            return f'<span class="red b">{vg}</span> {WARN}'
        return f'<span class="grn b">{vg}</span>'
    return esc(r.get(key))


def split_panels(rows):
    """Compact mode: two side-by-side tables. Rows may carry "panel": 1|2; otherwise split in half."""
    if any(r.get("panel") for r in rows):
        return [[r for r in rows if int(r.get("panel", 1)) == 1], [r for r in rows if int(r.get("panel", 1)) == 2]]
    h = (len(rows) + 1) // 2
    return [rows[:h], rows[h:]]


def s1_table(rows, cols, unit, cmp_, compact):
    ths = '<th class="l">Name / Role</th>' + "".join(
        f'<th>{h.format(unit=unit, cmp=cmp_)}</th>' for k, h, c, a in cols)
    body = ""
    for r in rows:
        head = str(r.get("role", "")).startswith("Head")
        rc = ' class="hrow"' if (compact and head) else ""
        if compact:
            name = (f'<td class="l"><span class="b">{esc(r.get("name"))}</span>'
                    f'<span class="role">{esc(r.get("role"))}</span></td>')
        else:
            name = (f'<td class="l"><div class="b">{esc(r.get("name"))}</div>'
                    f'<div class="role">{esc(r.get("role"))}</div></td>')
        tds = "".join(f'<td class="{c}">{s1_cell(k, r)}</td>' for k, h, c, a in cols)
        body += f'<tr{rc}>{name}{tds}</tr>'
    cls = "t t1c" if compact else "t t1"
    return f'<table class="{cls}"><thead><tr>{ths}</tr></thead><tbody>{body}</tbody></table>'


def sec1(d):
    rows = d.get("rows", [])
    cols = [c for c in S1_COLS if c[3] or any(r.get(c[0]) for r in rows)]
    unit = d.get("rp_unit", "Rp jt")
    cmp_ = esc(d.get("compare_date"))
    compact = len(rows) > 8
    if compact:
        panels = "".join(s1_table(p, cols, unit, cmp_, True) for p in split_panels(rows) if p)
        tbl = f'<div class="s1p">{panels}</div>'
    else:
        tbl = s1_table(rows, cols, unit, cmp_, False)
    notes = "".join(f'<div class="foot">{esc(n)}</div>' for n in d.get("notes", []))
    return tbl + notes


def foot(notes):
    return "".join(f'<div class="foot">{esc(n)}</div>' for n in (notes or []))


def generic_table(t, cls, notes=None):
    """Free-form summary table, used when per-deal rows are not available in the source data."""
    head = "".join(f'<th{"" if j else " class=l"}>{esc(h)}</th>' for j, h in enumerate(t.get("columns", [])))
    rows = t.get("rows", [])
    body = ""
    for i, r in enumerate(rows):
        tr = ' class="trow"' if t.get("bold_last") and i == len(rows) - 1 else ""
        body += f'<tr{tr}>' + "".join(
            f'<td{"" if j else " class=l"}>{esc(c)}</td>' for j, c in enumerate(r)) + "</tr>"
    return f'<table class="t {cls}"><thead><tr>{head}</tr></thead><tbody>{body}</tbody></table>' + foot(notes)


def lead_table(rows, with_status, cls, notes=None):
    body = ""
    for i, r in enumerate(rows, 1):
        st = f'<td>{chip(r.get("status"))}</td>' if with_status else ""
        body += (f'<tr><td>{i}</td><td class="l">{acct(r.get("account"), r.get("project"))}</td>'
                 f'<td>{esc(r.get("type"))}</td><td class="r">{esc(r.get("value"))}</td><td>{esc(r.get("gp"))}</td>'
                 f'<td>{esc(r.get("est_close"))}</td>{st}<td>{mundur(r.get("mundur"), r.get("mundur_detail"))}</td>'
                 f'<td class="l">{esc(r.get("pic"))}</td><td class="l">{esc(r.get("next_step"))}</td></tr>')
    sth = "<th>Status</th>" if with_status else ""
    return (f'<table class="t {cls}"><thead><tr><th>#</th><th class="l">Account / Project</th><th>Type</th>'
            f'<th>Value<br>(Rp jt)</th><th>GP<br>(%)</th><th>Est Close</th>{sth}<th>Mundur<br>(x)</th>'
            f'<th class="l">PIC</th><th class="l">Next Step</th></tr></thead><tbody>{body}</tbody></table>' + foot(notes))


def sec4(d):
    notes = d.get("notes")
    body = ""
    for i, r in enumerate(d.get("rows", []), 1):
        body += (f'<tr><td>{i}</td><td class="l">{acct(r.get("account"), r.get("project"))}</td>'
                 f'<td>{esc(r.get("type"))}</td><td class="r">{esc(r.get("value"))}</td><td>{esc(r.get("gp"))}</td>'
                 f'<td>{chip(r.get("status"))}</td><td class="l">{esc(r.get("pic"))}</td>'
                 f'<td>{mundur(r.get("mundur"))}</td><td class="nw">{esc(r.get("close_from_to"))}</td></tr>')
    return ('<table class="t t4"><thead><tr><th>#</th><th class="l">Account / Project</th><th>Type</th>'
            '<th>Value<br>(Rp jt)</th><th>GP<br>(%)</th><th>Status</th><th class="l">PIC</th><th>Mundur<br>(x)</th>'
            '<th>Close Date<br>(From → To)</th></tr></thead>'
            f'<tbody>{body}</tbody></table>' + foot(notes))


def s5_list(block):
    """Pipeline (by_type / by_status) sebagai daftar teks + swatch warna - TANPA chart/donut."""
    total = esc(block.get("total"))
    tot_txt = f"Rp {total} jt" if total != DASH else DASH
    rows = ""
    for i, it in enumerate(block.get("items", [])):
        label = str(it.get("label", ""))
        col = DONUT_COLORS.get(label.upper(), FALLBACK[i % len(FALLBACK)])
        val = esc(it.get("value"))
        valtxt = f"Rp {val} jt" if val != DASH else DASH
        pct = esc(it.get("pct"))
        pcttxt = f' <span class="mut">({pct})</span>' if pct != DASH else ""
        sub = f' <span class="mut">· {esc(it.get("sub"))}</span>' if it.get("sub") else ""
        rows += f'<li><i style="background:{col}"></i><b>{esc(label)}</b><span class="s5v">{valtxt}{pcttxt}{sub}</span></li>'
    sub_t = esc(block.get("subtitle"))
    sub_h = f" {sub_t}" if sub_t != DASH else ""
    return (f'<div class="s5col"><div class="s5h">{esc(block.get("title"))}{sub_h} <span>(Total {tot_txt})</span></div>'
            f'<ul>{rows}</ul></div>')


def s5_grid(items):
    """Breakdown bulanan: sel label / nilai (pct) - persentase hanya dalam tanda kurung."""
    cells = ""
    for it in items:
        val = esc(it.get("value"))
        if val == DASH:
            continue
        pct = esc(it.get("pct"))
        line = f'{val} ({pct})' if pct != DASH else val
        cells += f'<div class="s5cell"><b>{esc(it.get("label"))}</b>{line}</div>'
    ncol = 6 if len(items) > 8 else 4
    return f'<div class="s5grid" style="grid-template-columns:repeat({ncol},1fr)">{cells}</div>' if cells else ""


def s5_months(d):
    """Grid 12 bulan (nol tetap tampil)."""
    items = d.get("by_month") or [{"label": m.get("month"), "value": m.get("value"), "pct": m.get("pct")}
                                  for m in d.get("months_2027", [])]
    return s5_grid(items), len(items)


def s5_top3(d, n1=None):
    """Tabel Top 3 Leads 2027: satu baris penuh di BAWAH daftar pipeline + grid 2027."""
    t3 = d.get("top3_2027") or (d.get("leads") or {}).get("rows") or []
    if not t3 or (n1 is not None and n1 > 8):   # mode compact (Section 1 >8 baris) tidak punya ruang; selain itu SELALU tampil
        return ""
    rows = "".join(
        f'<tr><td class="l"><b>{esc(r.get("account"))}</b><br><small>{esc(r.get("project"))}</small></td><td>{esc(r.get("type"))}</td>'
        f'<td>{esc(r.get("value"))}</td><td>{esc(r.get("gp"))}</td><td>{esc(r.get("est_close"))}</td><td>{esc(r.get("status"))}</td>'
        f'<td>{esc(r.get("mundur"))}</td><td class="l">{esc(r.get("pic"))}</td><td class="l">{esc(r.get("next_step"))}</td></tr>' for r in t3)
    return ('<table class="t27"><tr><th class="l">Top 3 Leads 2027</th><th>Type</th><th>Rp jt</th><th>GP</th><th>Est Close</th><th>Status</th>'
            f'<th>Mundur</th><th class="l">PIC</th><th class="l">Next Step</th></tr>{rows}</table>')


def sec5(d, n1=None):
    grid, _ = s5_months(d)
    bar = (f'<div class="bar27 sm"><span>{esc(d.get("title_2027", "Total Revenue Pipeline 2027"))}</span>'
           f'<b>{("Rp " + esc(d.get("pipeline_2027")) + " jt") if d.get("pipeline_2027") else DASH}</b></div>')
    lists = s5_list(d.get("by_type", {})) + s5_list(d.get("by_status", {}))
    cls = "s5top s5c" if (n1 or 0) > 8 else "s5top"
    return (f'<div class="{cls}"><div class="s5lists">{lists}</div><div class="s5right">{bar}{grid}</div></div>'
            + s5_top3(d, n1))


def sec6(d):
    out = ""
    for n, c in zip("①②③", d.get("columns", [])[:3]):
        lis = "".join(f"<li>{esc(b)}</li>" for b in c.get("bullets", [])[:5])
        out += f'<div class="acol"><div class="ah"><span class="num">{n}</span>{esc(c.get("title"))}</div><ul>{lis}</ul></div>'
    n = max(1, min(3, len(d.get("columns", [])[:3])))
    return f'<div class="bd6" style="grid-template-columns:repeat({n},1fr)">{out}</div>'


def card(n, title, body, extra="", cls=""):
    return (f'<section class="card {cls}"><div class="hd"><span class="badge">{n}</span>'
            f'<span class="tt">{title}{extra}</span></div><div class="bd">{body}</div></section>')


def head_extra(d):
    parts = []
    if d.get("total"):
        parts.append(f'(Total Rp {d["total"]} jt)')
    if d.get("note"):
        parts.append(d["note"])
    return f'<small>{esc(" · ".join(parts))}</small>' if parts else ""


# ------------------------------------------------------------------ consistency checks
def checks(data):
    w = []
    s5 = data.get("section5", {})
    for key in ("by_type", "by_status"):
        b = s5.get(key, {})
        ps = [num(i.get("pct")) for i in b.get("items", [])]
        vs = [num(i.get("value")) for i in b.get("items", [])]
        tot = num(b.get("total"))
        if ps and all(p is not None for p in ps) and abs(sum(ps) - 100) > 0.05:
            w.append(f"section5.{key}: persentase berjumlah {sum(ps):.2f}%, bukan 100%")
        if vs and tot is not None and all(v is not None for v in vs) and abs(sum(vs) - tot) > 0.05:
            w.append(f"section5.{key}: jumlah item {sum(vs):.1f} != total {tot:.1f} (selisih {sum(vs) - tot:+.1f})")
    for sk in ("section2", "section3"):
        s = data.get(sk, {})
        rows = s.get("rows", [])
        if not rows:
            continue
        vs = [num(r.get("value")) for r in rows]
        tot = num(s.get("total"))
        if vs and tot is not None and all(v is not None for v in vs) and abs(sum(vs) - tot) > 0.05:
            w.append(f"{sk}: jumlah deal {sum(vs):.1f} != total {tot:.1f} (selisih {sum(vs) - tot:+.1f})")
        if rows and len(rows) < 5:
            w.append(f"{sk}: hanya {len(rows)} deal (<5) - tampilkan apa adanya, jangan mengarang")
    for r in data.get("section4", {}).get("rows", []):
        if str(r.get("status", "")).upper() not in ("CM", "COMMITTED"):
            w.append("section4: judul 'Committed Close Date mundur' tetapi ada deal non-Committed "
                     f"({r.get('account')} - {r.get('status')})")
            break
    for r in data.get("section1", {}).get("rows", []):
        if r.get("gap") and r.get("ach_pct"):
            g, a = str(r["gap"]).strip(), num(r["ach_pct"])
            if a is not None and ((a >= 100 and g.startswith("-")) or (a < 100 and g.startswith("+"))):
                w.append(f"section1: {r.get('name')} Ach {r['ach_pct']} tetapi Gap {g} "
                         "(tanda tidak searah - kemungkinan dua basis target berbeda)")
    cols = data.get("section6", {}).get("columns", [])
    if len(cols) < 3 or not all(c.get("bullets") for c in cols[:3]):
        w.append("section6: kolom analisis belum lengkap - ringkas section6.analysis_raw/strategy_raw menjadi 3 kolom x maks 5 bullet")
    return w


# ------------------------------------------------------------------ html
LOGO = (f'<svg viewBox="0 0 40 40" class="lico"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">'
        f'<stop offset="0" stop-color="{theme("accent-bright", "#39FF14")}"/>'
        f'<stop offset="1" stop-color="{theme("accent", "#00A651")}"/></linearGradient></defs>'
        '<path d="M20 2 L36 11 V29 L20 38 L4 29 V11 Z" fill="none" stroke="url(#g)" stroke-width="3.5" stroke-linejoin="round"/>'
        '<circle cx="20" cy="20" r="4" fill="url(#g)"/>'
        '<path d="M20 20 L20 9 M20 20 L30 26 M20 20 L10 26" stroke="url(#g)" stroke-width="2.6" stroke-linecap="round"/></svg>')

LEGEND = ('<div class="legend"><div class="lh">LEGENDA</div>'
          f'<div class="li">{chip("CM")} Committed</div><div class="li">{chip("BC")} Best Case</div>'
          f'<div class="li">{chip("HL")} Hot Lead</div><div class="li">{chip("PRO")} Proposal</div>'
          f'<div class="li">{chip("NEG")} Negotiation</div><div class="li">{WARN} Pipeline Coverage Rendah</div></div>')


def logo_html(data):
    """Use the official logo (assets/logo_hypernet.b64.txt, a base64 PNG); fall back to the text logo."""
    path = os.path.join(HERE, "..", "assets", "logo_hypernet.b64.txt")
    try:
        b64 = open(path, encoding="utf-8").read().strip()
        if b64:
            return f'<img class="logoimg" alt="HYPERNET" src="data:image/png;base64,{b64}">'
    except OSError:
        pass
    return LOGO + esc(data.get("logo_text", "HYPERNET"))


def build_html(data):
    css = open(os.path.join(HERE, "..", "assets", "report.css"), encoding="utf-8").read()
    team = esc(data.get("team")).upper()
    s1 = dict(data.get("section1", {}))
    s1.setdefault("compare_date", data.get("compare_date"))
    rows1 = s1.get("rows", [])
    compact = len(rows1) > 8
    if compact:
        per = max(len(p) for p in split_panels(rows1))
        r1h = 34 + 26 + per * 12 + 10 + len(s1.get("notes", [])) * 26 + 12
        r1h = max(r1h, 232)   # kartu Pipeline butuh tinggi minimal
        r2h = 248
    else:
        r1h = 224 + max(0, len(rows1) - 4) * 30
        if data.get("section5", {}).get("top3_2027"):
            r1h = max(r1h, 284)   # ruang untuk tabel Top 3 Leads 2027 di bawah grid pipeline (setara Section 1 = 6 baris)
        r2h = 282
    s2, s3, s4 = data.get("section2", {}), data.get("section3", {}), data.get("section4", {})
    if not s3.get("rows") and s3.get("table"):
        body3 = generic_table(s3["table"], "t3", s3.get("notes"))
    else:
        # Legacy "TOP 5 Committed Leads" rows never carried a per-row status (all were Committed by
        # definition, so parse_openclaw.py never set it) -> column hidden. If the source data does give a
        # status per row (e.g. a mixed-status "TOP 5 Leads MRC" list), show it instead of hiding it.
        s3_with_status = any(r.get("status") for r in s3.get("rows", []))
        body3 = lead_table(s3.get("rows", []), s3_with_status, "t3", s3.get("notes"))
    # section4 (default: "Leads dgn Committed Close Date Mundur") is optional. When the source report has no
    # such table at all (e.g. a weekly OpenClaw digest with only two lead lists + pipeline), omit card 4 and
    # widen cards 2-3 instead of rendering an empty table — never fabricate rows to fill the slot.
    has_s4 = bool(s4.get("rows") or s4.get("table"))
    card4 = (card("4", s4.get("title", "Leads dgn Committed Close Date Mundur"), sec4(s4)) if has_s4 else "")
    r1_style = ' style="grid-template-columns:64fr 36fr"' if False else ""
    r2_style = "" if has_s4 else ' style="grid-template-columns:1fr 1fr"'
    return f'''<!doctype html><html><head><meta charset="utf-8"><style>{css}
.r1{{height:{r1h}px}} .r2{{height:{r2h}px}}{".r1{grid-template-columns:65fr 35fr}" if compact else ""}</style></head><body>
<div class="head"><div><div class="h1">MANAGEMENT REPORT – <span class="g">TEAM {team}</span></div><div class="sub"><b>per {esc(data.get("report_date"))}</b><span>(Report in {esc(data.get("rp_unit", s1.get("rp_unit", "Rp jt")))})</span></div></div><div class="logo">{logo_html(data)}</div></div>
<div class="row r1"{r1_style}>{card("1", s1.get("title", "Achievement Head Sales &amp; Team"), sec1(s1))}{card("5", data.get("section5", {}).get("title", "Pipeline 2026"), sec5(data.get("section5", {}), len(s1.get("rows", []))))}</div>
<div class="row r2"{r2_style}>{card("2", s2.get("title", "TOP 5 Priority Leads"), lead_table(s2.get("rows", []), True, "t2", s2.get("notes")), head_extra(s2))}{card("3", s3.get("title", "TOP 5 Committed Leads"), body3, head_extra(s3))}{card4}</div>
<div class="row r3">{card("6", data.get("section6", {}).get("title", "Analysis &amp; Executive Strategy"), sec6(data.get("section6", {})))}<section class="card lcard"><div class="bd">{LEGEND}</div></section></div>
</body></html>'''


def combine_pages(htmls):
    """Gabungkan beberapa halaman (1 tim = 1 halaman 1600x900) ke satu dokumen HTML."""
    css = open(os.path.join(HERE, "..", "assets", "report.css"), encoding="utf-8").read()
    base = css + (".mp-doc,.mp-doc body{width:1600px;height:auto;overflow:visible}"
                  "body{padding:0;display:block;gap:0}"
                  ".pg{width:1600px;height:900px;overflow:hidden;box-sizing:border-box;padding:10px 16px;"
                  "display:flex;flex-direction:column;gap:8px;background:var(--page-bg);break-after:page;page-break-after:always}"
                  ".pg:last-child{break-after:auto;page-break-after:auto}html{height:auto;overflow:visible}")
    styles, bodies = [], []
    for i, h in enumerate(htmls):
        st = re.search(r"<style>(.*?)</style>", h, re.S).group(1)
        extra = st[len(css):] if st.startswith(css) else ""
        extra = re.sub(r"(^|\})\s*\.(r[123])\{", lambda m: m.group(1) + f"#pg{i} ." + m.group(2) + "{", extra)
        extra = extra.replace("}.r1{", f"}}#pg{i} .r1{{")
        styles.append(extra)
        inner = re.search(r"<body>(.*)</body>", h, re.S).group(1)
        bodies.append(f'<div class="pg" id="pg{i}">{inner}</div>')
    return ("<!doctype html><html><head><meta charset=\"utf-8\"><style>" + base + "".join(styles)
            + "</style></head><body>" + "".join(bodies) + "</body></html>")


def main():
    ap = argparse.ArgumentParser(description="Render 1+ data JSON -> 1 PDF; setiap JSON (tim) = 1 halaman.")
    ap.add_argument("data", nargs="+")
    ap.add_argument("--out", required=True)
    ap.add_argument("--png", help="path PNG; bila >1 halaman -> <nama>_<n>.png")
    ap.add_argument("--html")
    a = ap.parse_args()
    datas = [json.load(open(p, encoding="utf-8")) for p in a.data]
    for d in datas:
        for w in checks(d):
            print("WARNING:", w)
    hp = a.html or a.out.rsplit(".", 1)[0] + ".html"
    single = len(datas) == 1
    html = build_html(datas[0]) if single else combine_pages([build_html(d) for d in datas])
    open(hp, "w", encoding="utf-8").write(html)
    sel = "'.card,.bd'" if single else "'.pg .card,.pg .bd'"
    with sync_playwright() as p:
        b = p.chromium.launch()
        pg = b.new_page(viewport={"width": 1600, "height": 900})
        pg.goto("file://" + os.path.abspath(hp))
        # Auto-fit Section 6 (Analisa): kecilkan font bertahap sampai muat; JANGAN memotong teks dengan "..."
        pg.evaluate("""()=>{document.querySelectorAll(".bd6").forEach(b=>{
            const bd=b.closest(".bd"); let f=12;
            while(bd.scrollHeight>bd.clientHeight+1 && f>8.5){f-=0.25;
                b.querySelectorAll("li").forEach(li=>li.style.fontSize=f+"px");
                b.querySelectorAll(".ah").forEach(h=>h.style.fontSize=Math.min(12.5,f+0.5)+"px");}})}""")
        over = pg.evaluate("""()=>[...document.querySelectorAll(%s)]
            .filter(e=>e.scrollHeight>e.clientHeight+1||e.scrollWidth>e.clientWidth+1)
            .map(e=>((e.closest('.pg')||{}).id||'')+' '+((e.closest('.card').querySelector('.tt')||{}).textContent||'?')+' ['+e.className+'] '+e.scrollHeight+'>'+e.clientHeight)""" % sel)
        pg.pdf(path=a.out, width="1600px", height="900px", print_background=True)
        if a.png:
            if single:
                pg.screenshot(path=a.png)
            else:
                base = a.png.rsplit(".", 1)[0]
                for i in range(len(datas)):
                    pg.locator(f"#pg{i}").screenshot(path=f"{base}_{i + 1}.png")
        b.close()
    if over:
        print("OVERFLOW:", *over, sep="\n  ")
        sys.exit(2)
    print("OK: rendered", a.out, f"({len(datas)} halaman)")


if __name__ == "__main__":
    main()
