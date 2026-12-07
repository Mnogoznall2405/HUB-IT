"""Analyze shim memstats artifacts: JS heap vs native decomposition over time.

Joins hub-shim-memstats-*.jsonl (in-process memoryUsage) with the external sampler
timeline by wall clock. Reports at the soak milestones:
  heapUsed / heapTotal (JS engine arena), external+arrayBuffers,
  and native-ish = bun private bytes - heapTotal (approximation documented in ledger).
"""
import glob
import json
import os
import sys

MIB = 1048576.0


def load_memstats(run_dir):
    files = glob.glob(os.path.join(run_dir, "memstats-hub-shim-memstats-*.jsonl"))
    rows = []
    for f in files:
        for line in open(f, encoding="ascii"):
            line = line.strip()
            if line:
                rows.append(json.loads(line))
    rows.sort(key=lambda r: r["utc"])
    return rows


def load_samples(run_dir):
    out = []
    for line in open(os.path.join(run_dir, "processes.jsonl"), encoding="ascii"):
        out.append(json.loads(line))
    return out


def main():
    run_dir = sys.argv[1]
    mem = load_memstats(run_dir)
    if not mem:
        print("no memstats rows collected - instrumentation absent or file not collected")
        return 1
    timeline = json.load(open(os.path.join(run_dir, "timeline.json"), encoding="utf-8"))
    marks = timeline["marks"]
    probe_end_wall = marks["probeEnd"]
    sampler_start_wall = marks["desktopLaunched"]

    samples = load_samples(run_dir)
    # wall clock of each sample tick: sampler t is monotonic seconds since sampler start;
    # we need wall per tick. monotonic and wall drift minimally; approximate wall =
    # sampler_start_wall + t. documented approximation.
    def bun_private_at(wall_target):
        best = None
        for s in samples:
            wall = sampler_start_wall + s["t"]
            if best is None or abs(wall - wall_target) < abs(sampler_start_wall + best["t"] - wall_target):
                best = s
        return sum(r["private"] for r in best["rows"] if r["role"] == "bun.exe"), sampler_start_wall + best["t"]

    def memstats_at(wall_target):
        best = None
        for r in mem:
            wall = r["utc"] / 1000.0
            if best is None or abs(wall - wall_target) < abs(best["utc"] / 1000.0 - wall_target):
                best = r
        return best

    print(f"memstats rows: {len(mem)}, span {(mem[-1]['utc'] - mem[0]['utc']) / 1000:.0f}s")
    print(f"{'mile stone':>10} {'bunPriv':>8} {'heapTot':>8} {'heapUsed':>8} {'extern':>7} {'arrBuf':>7} {'native~':>8} {'heapShr':>7}")
    for ms in (30, 60, 300, 900):
        wall = probe_end_wall + ms
        priv, _ = bun_private_at(wall)
        row = memstats_at(wall)
        heap_total = row["heapTotal"]
        heap_used = row["heapUsed"]
        ext = row.get("external", 0) + row.get("arrayBuffers", 0)
        native = priv - heap_total
        share = heap_total / priv * 100 if priv else 0
        print(f"+{ms:>8}s {priv / MIB:8.1f} {heap_total / MIB:8.1f} {heap_used / MIB:8.1f} {ext / MIB:7.1f} {row.get('arrayBuffers', 0) / MIB:7.1f} {native / MIB:8.1f} {share:6.0f}%")

    # peak heapUsed overall
    peak = max(mem, key=lambda r: r["heapUsed"])
    print(f"\npeak heapUsed {peak['heapUsed'] / MIB:.1f} MiB (heapTotal {peak['heapTotal'] / MIB:.1f})")
    first, last = mem[0], mem[-1]
    print(f"first row: heapUsed {first['heapUsed'] / MIB:.1f} heapTotal {first['heapTotal'] / MIB:.1f} rss {first['rss'] / MIB:.1f}")
    print(f"last  row: heapUsed {last['heapUsed'] / MIB:.1f} heapTotal {last['heapTotal'] / MIB:.1f} rss {last['rss'] / MIB:.1f}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
