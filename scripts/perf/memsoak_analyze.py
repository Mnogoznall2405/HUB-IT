"""Analyze a memory-soak run: per-role memory at milestones and peaks.

Usage: python memsoak_analyze.py <run-dir> [<run-dir2> ...]

Milestones are anchored to probeEnd (scenario complete, assistant open and idle):
30s / 60s / 300s / 900s after probe end. For each milestone the mean per-role private
bytes over a +-10 s window is reported (falls back to nearest available sample).
Peaks are max instantaneous sums across the whole timeline. Writes summary.json into
each run dir and prints a compact table.
"""

import json
import os
from pathlib import Path
import sys

MILESTONES = (("30s", 30), ("1m", 60), ("5m", 300), ("15m", 900))
MIB = 1024 * 1024


def load(path):
    rows = []
    for line in open(path, encoding="ascii", errors="ignore"):
        try:
            rows.append(json.loads(line))
        except json.JSONDecodeError:
            pass
    return rows


def summarize(run):
    run = Path(run)
    samples = load(run / "processes.jsonl")
    timeline = json.loads((run / "timeline.json").read_text(encoding="utf-8"))
    marks = timeline.get("marks", {})
    probe_end_tick = None
    if "probeEnd" in marks and "desktopLaunched" in marks:
        # ticks in processes.jsonl are relative to sampler start ~= desktop launch
        probe_end_tick = marks["probeEnd"] - marks["desktopLaunched"]
    out = {"label": timeline.get("label"), "probeExitCode": timeline.get("probeExitCode"),
           "desktopDiedEarly": "desktopDiedEarly" in timeline, "milestones": {}, "peak": {}}
    if not samples:
        out["error"] = "no samples"
        return out
    tmax = samples[-1]["t"]

    def aggregate(center, half=10.0):
        window = [s for s in samples if abs(s["t"] - center) <= half]
        if not window:
            window = [min(samples, key=lambda s: abs(s["t"] - center))]
        roles = {}
        for s in window:
            for row in s["rows"]:
                acc = roles.setdefault(row["role"], {"private": [], "rss": [], "cpu_end": 0, "handles": []})
                acc["private"].append(row["private"])
                acc["rss"].append(row["rss"])
                acc["handles"].append(row["handles"])
        result = {}
        for role, acc in roles.items():
            result[role] = {
                "privateMiB": round(sum(acc["private"]) / len(acc["private"]) / MIB, 1),
                "rssMiB": round(sum(acc["rss"]) / len(acc["rss"]) / MIB, 1),
                "handles": round(sum(acc["handles"]) / len(acc["handles"])),
            }
        result["TOTAL"] = {
            "privateMiB": round(sum(v["privateMiB"] for v in result.values()), 1),
            "rssMiB": round(sum(v["rssMiB"] for v in result.values()), 1),
        }
        return result

    if probe_end_tick is not None:
        for name, offset in MILESTONES:
            center = probe_end_tick + offset
            if center <= tmax + 5:
                out["milestones"][name] = aggregate(center)
    else:
        out["error"] = "probeEnd mark missing"

    # peaks: instantaneous total private bytes + per-role peak
    peak_total = 0.0
    peak_roles = {}
    peak_t = 0.0
    for s in samples:
        total = sum(r["private"] for r in s["rows"])
        if total > peak_total:
            peak_total = total
            peak_t = s["t"]
        for r in s["rows"]:
            peak_roles[r["role"]] = max(peak_roles.get(r["role"], 0), r["private"])
    out["peak"] = {"totalPrivateMiB": round(peak_total / MIB, 1), "atT": peak_t,
                   "perRole": {k: round(v / MIB, 1) for k, v in sorted(peak_roles.items())}}
    out["sampleCount"] = len(samples)
    out["durationS"] = round(tmax, 1)
    (run / "summary.json").write_text(json.dumps(out, indent=1), encoding="utf-8")
    return out


def main():
    for run in sys.argv[1:]:
        out = summarize(run)
        print(f"== {out.get('label')} ({os.path.basename(os.path.dirname((Path(run) / 'x').as_posix())) if False else run})")
        print(f"   probe rc={out.get('probeExitCode')} diedEarly={out.get('desktopDiedEarly')} samples={out.get('sampleCount')}")
        peak = out.get("peak", {})
        print(f"   peak total private: {peak.get('totalPrivateMiB')} MiB at t={peak.get('atT')}s")
        for name, _ in MILESTONES:
            ms = out.get("milestones", {}).get(name)
            if ms:
                tot = ms.get("TOTAL", {})
                bun = ms.get("bun.exe", {})
                rend = ms.get("renderer", {})
                print(f"   +{name}: total {tot.get('privateMiB')} MiB | bun {bun.get('privateMiB')} | renderer {rend.get('privateMiB')}")


if __name__ == "__main__":
    main()
