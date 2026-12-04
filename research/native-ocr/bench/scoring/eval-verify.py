import json, sys, io
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", errors="replace")

truth = {}
for line in open("C:/Project/ocr-research-artifacts/corpus-main-v3/manifest.jsonl", encoding="utf-8"):
    m = json.loads(line)
    if m["expected"].get("tableRows"):
        truth[m["id"]] = m["expected"]["tableRows"]

tot_pos, tot_cells = 0, 0
tot_pos_corr = 0
pages = 0
dim_ok = 0
dim_pages = 0
elapsed = []
mems = []
errors = 0
for line in open(sys.argv[1] if len(sys.argv) > 1 else "C:/Project/ocr-research-artifacts/struct-verify-out.jsonl", encoding="utf-8", errors="replace"):
    line = line.strip()
    if not line:
        continue
    try:
        r = json.loads(line)
    except json.JSONDecodeError:
        continue
    if r.get("error"):
        errors += 1
        continue
    elapsed.append(r["elapsedMs"])
    mems.append(r["peakRssBytes"])
    tid = r["imageId"]
    if tid not in truth or not r.get("tables"):
        continue
    pages += 1
    exp = truth[tid]
    got = r["tables"][0]["rows"]
    gotc = r["tables"][0]["correctedRows"]
    if len(got) == len(exp) and all(len(got[i]) == len(exp[i]) for i in range(len(exp))):
        dim_ok += 1
    dim_pages += 1
    for i, erow in enumerate(exp):
        if i >= len(got):
            break
        grow = got[i]
        gcrow = gotc[i] if i < len(gotc) else grow
        for j, ec in enumerate(erow):
            if j >= len(grow):
                break
            tot_cells += 1
            if grow[j] == ec:
                tot_pos += 1
            if gcrow[j] == ec:
                tot_pos_corr += 1

print(f"pages evaluated: {pages}, errors: {errors}")
print(f"dim accuracy: {dim_ok}/{dim_pages}")
if tot_cells:
    print(f"raw positional exact: {tot_pos}/{tot_cells} = {tot_pos/tot_cells:.3f}")
    print(f"corrected positional exact: {tot_pos_corr}/{tot_cells} = {tot_pos_corr/tot_cells:.3f}")
if elapsed:
    elapsed.sort()
    n = len(elapsed)
    print(f"p50 {elapsed[n//2]/1000:.1f}s p95 {elapsed[int(n*0.95)]/1000:.1f}s max {elapsed[-1]/1000:.1f}s")
    print(f"peak working set: {max(mems)/1048576:.0f} MB")
