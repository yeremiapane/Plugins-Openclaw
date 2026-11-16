import json
d = json.load(open(r"D:/Plugins-Openclaw/scratch_runs2.json", encoding="utf-8"))
for e in d.get("entries", [])[:8]:
    print(e.get("tsIso"), "|", e.get("runId"), "|", e.get("status"), "|", e.get("completionStatus"), "|", e.get("durationMs"))
    s = e.get("summary")
    if s:
        print("  SUMMARY:", s[:1500])
    err = e.get("error")
    if err:
        print("  ERROR:", err[:300])
