import json, sys, io

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", errors="replace")

results_path = sys.argv[1] if len(sys.argv) > 1 else "C:/Project/ocr-research-artifacts/rowstrip-smoke.jsonl"
manifest_path = sys.argv[2] if len(sys.argv) > 2 else "C:/Project/ocr-research-artifacts/corpus-main-v3/manifest.jsonl"

truth = {}
for line in open(manifest_path, encoding="utf-8"):
    m = json.loads(line)
    rows = m.get("expected", {}).get("tableRows")
    if rows:
        truth[m["id"]] = rows

norm = lambda s: " ".join(str(s).split())
keys = ["upstream", "corrected", "tf6", "tf7", "tb6", "tb7", "lite"]
stats = {k: [0, 0] for k in keys}
fixes = {k: 0 for k in keys}
breaks = {k: 0 for k in keys}
upstream_wrong = 0
upstream_right = 0
samples_fix = []
samples_break = []

for line in open(results_path, encoding="utf-8-sig"):
    line = line.strip()
    if not line:
        continue
    d = json.loads(line)
    if d.get("error"):
        print("error page:", d["imageId"], d["error"][:80])
        continue
    exp = truth.get(d["imageId"])
    if not exp:
        continue
    for c in d.get("cells", []):
        r, j = c["row"], c["col"]
        t = norm(exp[r][j]) if r < len(exp) and j < len(exp[r]) else None
        if t is None:
            continue
        corr = norm(c.get("corrected") or "")
        is_right = corr == t
        if is_right:
            upstream_right += 1
        else:
            upstream_wrong += 1
        for k in keys:
            v = norm(c.get(k) or "")
            stats[k][1] += 1
            if v == t:
                stats[k][0] += 1
                if not is_right and k not in ("upstream", "corrected"):
                    fixes[k] += 1
                    if len(samples_fix) < 8 and k == "tb6":
                        samples_fix.append((r, j, t, corr, v))
            else:
                if is_right and k not in ("upstream", "corrected"):
                    breaks[k] += 1
                    if len(samples_break) < 8 and k == "tb6":
                        samples_break.append((r, j, t, corr, v))

total = stats["corrected"][1]
print(f"cells scored: {total}, upstream-correct: {upstream_right} ({upstream_right/max(1,total):.3f}), upstream-wrong: {upstream_wrong}")
print(f"{'variant':<10} {'exact':>14} {'fix-wrong':>10} {'break-right':>12}")
for k in keys:
    n, tot = stats[k]
    print(f"{k:<10} {n}/{tot} = {n/max(1,tot):.3f}  {fixes[k]:>9}  {breaks[k]:>11}")

print("--- tb6 fixes upstream wrong ---")
for r, j, t, corr, v in samples_fix[:6]:
    print(f"r{r}c{j}: truth={t!r} corrected={corr!r} tb6={v!r}")
print("--- tb6 breaks upstream right ---")
for r, j, t, corr, v in samples_break[:6]:
    print(f"r{r}c{j}: truth={t!r} corrected={corr!r} tb6={v!r}")
