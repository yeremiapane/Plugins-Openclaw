import json, sys
sys.stdout.reconfigure(encoding="utf-8", errors="replace")
d = json.load(open(r"D:/Plugins-Openclaw/scratch_runs3.json", encoding="utf-8"))
for e in d.get("entries", [])[:5]:
    print(e.get("tsIso"), "|", e.get("runId"), "|", e.get("status"), "|", e.get("completionStatus"), "|", e.get("durationMs"))
    s = e.get("summary")
    if s:
        print("  SUMMARY:", s[:3000])
    err = e.get("error")
    if err:
        print("  ERROR:", err[:300])
    print("---")
