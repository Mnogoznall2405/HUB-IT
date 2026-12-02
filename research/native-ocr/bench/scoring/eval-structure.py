"""Structure evaluation v2 — strict methodology.

Fixes over eval-verify.py v1:
- expected page set comes from the MANIFEST, not from whatever the results contain
- a page missing from results costs all of its truth cells (recall) and coverage
- a missing table on a present page costs all of its cells
- missing rows/cells count as recall misses (never silently truncated)
- extra rows/cells count as precision false-positives
- duplicate imageId records are detected and reported
- corrupted JSONL lines are counted and reported, never silently skipped
- no absolute paths: usage  eval-structure.py <results.jsonl> <manifest.jsonl>
- metrics: coverage, cell positional precision/recall/F1 (raw and corrected),
  dim accuracy over the full expected set

Positional alignment: cell (i,j) of the first output table vs cell (i,j) of truth.
This matches the corpus shape (one bordered table per page) and is deliberately
strict — no credit for correct text in the wrong position.
"""
import json, sys, io

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", errors="replace")


def main():
    if len(sys.argv) < 3:
        print("usage: eval-structure.py <results.jsonl> <manifest.jsonl>", file=sys.stderr)
        sys.exit(2)
    results_path, manifest_path = sys.argv[1], sys.argv[2]

    truth = {}
    with open(manifest_path, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            m = json.loads(line)
            rows = m["expected"].get("tableRows")
            if rows:
                truth[m["id"]] = rows

    results = {}
    duplicates = []
    corrupted = 0
    error_pages = []
    elapsed, mems = [], []
    with open(results_path, encoding="utf-8", errors="replace") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                r = json.loads(line)
            except json.JSONDecodeError:
                corrupted += 1
                continue
            rid = r.get("imageId")
            if rid in results:
                duplicates.append(rid)
            results[rid] = r

    tp_raw = tp_corr = 0
    truth_cells = out_cells = 0
    pages_expected = len(truth)
    pages_present = 0      # page record exists, no error, and table output present
    dim_ok = 0
    for tid, exp in sorted(truth.items()):
        r = results.get(tid)
        exp_cells = sum(len(row) for row in exp)
        truth_cells += exp_cells
        if r is None or r.get("error"):
            if r is not None:
                error_pages.append(tid)
            else:
                error_pages.append(tid + " (missing)")
            continue  # missing page: zero recall contribution, cells already in denominator
        if r.get("elapsedMs") is not None:
            elapsed.append(r["elapsedMs"])
        if r.get("peakRssBytes") is not None:
            mems.append(r["peakRssBytes"])
        tables = r.get("tables") or []
        if not tables:
            error_pages.append(tid + " (no table)")
            continue  # missing table: zero recall contribution
        pages_present += 1
        # defect fix (V4.4 review): previously only tables[0] was scored and additional tables
        # were free — extra table cells now count in the precision denominator, and the scored
        # table is the one with the most rows (best-match approximation for the one-table corpus)
        best = max(tables, key=lambda t: len(t.get("rows") or []))
        got = best.get("rows") or []
        gotc = best.get("correctedRows") or got
        for t in tables:
            out_cells += sum(len(row) for row in (t.get("correctedRows") or t.get("rows") or []))
        # dim accuracy over the full expected set — missing table already excluded above
        if len(got) == len(exp) and all(len(got[i]) == len(exp[i]) for i in range(len(exp))):
            dim_ok += 1
        for i, erow in enumerate(exp):
            grow = got[i] if i < len(got) else []
            gcrow = gotc[i] if i < len(gotc) else grow
            for j, ec in enumerate(erow):
                if j < len(grow) and grow[j] == ec:
                    tp_raw += 1
                if j < len(gcrow) and gcrow[j] == ec:
                    tp_corr += 1

    def prf(tp):
        rec = tp / truth_cells if truth_cells else 0.0
        prec = tp / out_cells if out_cells else 0.0
        f1 = 2 * prec * rec / (prec + rec) if prec + rec else 0.0
        return prec, rec, f1

    pr, rr, fr = prf(tp_raw)
    pc, rc, fc = prf(tp_corr)
    coverage = pages_present / pages_expected if pages_expected else 0.0

    print(f"expected pages: {pages_expected}, evaluated with table: {pages_present}, coverage: {coverage:.3f}")
    print(f"dim accuracy: {dim_ok}/{pages_expected}")
    print(f"truth cells: {truth_cells}, output cells: {out_cells}")
    print(f"raw positional:       P {pr:.3f} R {rr:.3f} F1 {fr:.3f}  (exact {tp_raw})")
    print(f"corrected positional: P {pc:.3f} R {rc:.3f} F1 {fc:.3f}  (exact {tp_corr})")
    if duplicates:
        print(f"DUPLICATE imageIds: {len(duplicates)} -> {sorted(set(duplicates))[:5]}")
    if corrupted:
        print(f"CORRUPTED jsonl lines: {corrupted}")
    if error_pages:
        print(f"pages with errors/missing: {len(error_pages)} -> {error_pages[:6]}")
    if elapsed:
        elapsed.sort()
        n = len(elapsed)
        print(f"p50 {elapsed[n//2]/1000:.1f}s p95 {elapsed[min(n-1, int(n*0.95))]/1000:.1f}s max {elapsed[-1]/1000:.1f}s")
    if mems:
        print(f"peak working set: {max(mems)/1048576:.0f} MB")
    # strict failures that invalidate a run
    if corrupted or duplicates:
        sys.exit(1)


if __name__ == "__main__":
    main()
