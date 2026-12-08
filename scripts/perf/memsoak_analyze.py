"""Analyze a memory-soak run: per-role memory at milestones and peaks.

Usage: python memsoak_analyze.py <run-dir> [<run-dir2> ...]

Milestones are anchored to probeEnd (scenario complete, assistant open and idle):
30s / 60s / 300s / 900s after probe end. Writes summary.json into each run dir and
prints a compact table.

Methodology v2 (corrected after the v1 aggregation defect):
- per tick, bytes are SUMMED across all processes of each role (v1 averaged the
  per-process observations of a role into a single mean, undercounting roles with
  more than one process — renderer ~2x, utility ~3x);
- milestone values are means of those per-tick sums across the +-10 s window;
- a role absent in a tick contributes zero to that tick (correct whole-tree
  accounting for child processes that appear, exit or are torn down mid-window);
- private bytes (commit) and private working set (physical) are reported as
  separate series and never mixed; a run whose sampler never captured pws
  (all-zero series) reports it as absent rather than zero;
- CPU is a utilization rate (cores) derived per-pid from cumulative user+system
  seconds across the window, robust to processes entering or leaving the tree.

Peaks are max instantaneous whole-tree sums across the timeline.
"""

import json
import os
from pathlib import Path
import sys

MILESTONES = (("30s", 30), ("1m", 60), ("5m", 300), ("15m", 900))
MIB = 1024 * 1024
METHODOLOGY_VERSION = 2


def load(path):
    rows = []
    for line in open(path, encoding="ascii", errors="ignore"):
        try:
            rows.append(json.loads(line))
        except json.JSONDecodeError:
            pass
    return rows


def tick_sums(sample):
    """Sum all processes of a tick: whole-tree totals plus per-role breakdown."""
    total = {"private": 0, "pws": 0, "n": 0}
    roles = {}
    for row in sample["rows"]:
        priv = row.get("private", 0)
        pws = row.get("pws", 0)
        total["private"] += priv
        total["pws"] += pws
        total["n"] += 1
        acc = roles.setdefault(row["role"], {"private": 0, "pws": 0, "n": 0})
        acc["private"] += priv
        acc["pws"] += pws
        acc["n"] += 1
    return total, roles


def window_samples(samples, center, half=10.0):
    window = [s for s in samples if abs(s["t"] - center) <= half]
    if not window:
        window = [min(samples, key=lambda s: abs(s["t"] - center))]
    return window


def window_memory(samples, center, half=10.0):
    """Mean of per-tick sums across the window, per role and whole-tree.

    Roles absent from a tick contribute zero to that tick's sums; a role that is
    absent from every tick in the window is omitted from the breakdown.
    """
    window = window_samples(samples, center, half)
    ticks = len(window)
    tot_priv = 0
    tot_pws = 0
    tot_procs = 0.0
    role_priv = {}
    role_pws = {}
    role_n = {}
    for s in window:
        total, roles = tick_sums(s)
        tot_priv += total["private"]
        tot_pws += total["pws"]
        tot_procs += total["n"]
        for role, acc in roles.items():
            role_priv[role] = role_priv.get(role, 0) + acc["private"]
            role_pws[role] = role_pws.get(role, 0) + acc["pws"]
            role_n[role] = role_n.get(role, 0) + acc["n"]
    out_roles = {}
    for role in role_priv:
        out_roles[role] = {
            "privateMiB": round(role_priv[role] / ticks / MIB, 1),
            "pwsMiB": round(role_pws[role] / ticks / MIB, 1),
            "avgProcesses": round(role_n[role] / ticks, 2),
        }
    return {
        "totalPrivateMiB": round(tot_priv / ticks / MIB, 1),
        "totalPwsMiB": round(tot_pws / ticks / MIB, 1),
        "avgProcesses": round(tot_procs / ticks, 2),
        "roles": out_roles,
    }


def window_cpu_cores(samples, center, half=10.0):
    """Mean CPU utilization in cores across the window.

    cpu in processes.jsonl is cumulative user+system seconds per process. Rates are
    derived per pid between its first and last observation inside the window, so
    processes entering or leaving the tree mid-window contribute exactly the time
    they consumed while observed. Pid reuse inside a single window is not
    distinguished (20 s windows make it negligible).
    """
    window = sorted(window_samples(samples, center, half), key=lambda s: s["t"])
    if len(window) < 2:
        return 0.0
    duration = window[-1]["t"] - window[0]["t"]
    if duration <= 0:
        return 0.0
    first = {}
    last = {}
    for s in window:
        for row in s["rows"]:
            pid = row["pid"]
            cpu = row.get("cpu", 0.0)
            if pid not in first:
                first[pid] = cpu
            last[pid] = cpu
    consumed = sum(max(0.0, last[pid] - first[pid]) for pid in last)
    return round(consumed / duration, 3)


def pws_captured(samples):
    """True when the run's sampler recorded any nonzero private working set."""
    for s in samples:
        for row in s["rows"]:
            if row.get("pws", 0) > 0:
                return True
    return False


def peaks(samples):
    peak_priv = 0.0
    peak_pws = 0.0
    peak_t_priv = 0.0
    peak_t_pws = 0.0
    peak_roles = {}
    for s in samples:
        total, _roles = tick_sums(s)
        if total["private"] > peak_priv:
            peak_priv = total["private"]
            peak_t_priv = s["t"]
        if total["pws"] > peak_pws:
            peak_pws = total["pws"]
            peak_t_pws = s["t"]
        for r in s["rows"]:
            peak_roles[r["role"]] = max(peak_roles.get(r["role"], 0), r.get("private", 0))
    return {
        "totalPrivateMiB": round(peak_priv / MIB, 1),
        "atT": round(peak_t_priv, 1),
        "totalPwsMiB": round(peak_pws / MIB, 1),
        "pwsAtT": round(peak_t_pws, 1),
        "perRolePrivateMiB": {k: round(v / MIB, 1) for k, v in sorted(peak_roles.items())},
    }


def summarize(run, write=True):
    run = Path(run)
    samples = load(run / "processes.jsonl")
    timeline = json.loads((run / "timeline.json").read_text(encoding="utf-8"))
    marks = timeline.get("marks", {})
    probe_end_tick = None
    if "probeEnd" in marks and "desktopLaunched" in marks:
        # ticks in processes.jsonl are relative to sampler start ~= desktop launch
        probe_end_tick = marks["probeEnd"] - marks["desktopLaunched"]
    out = {
        "methodologyVersion": METHODOLOGY_VERSION,
        "label": timeline.get("label"),
        "probeExitCode": timeline.get("probeExitCode"),
        "desktopDiedEarly": "desktopDiedEarly" in timeline,
        "milestones": {},
        "peak": {},
        "pwsCaptured": None,
    }
    if not samples:
        out["error"] = "no samples"
        return out
    tmax = samples[-1]["t"]
    out["pwsCaptured"] = pws_captured(samples)

    if probe_end_tick is not None:
        for name, offset in MILESTONES:
            center = probe_end_tick + offset
            if center <= tmax + 5:
                ms = window_memory(samples, center)
                ms["cpuCores"] = window_cpu_cores(samples, center)
                out["milestones"][name] = ms
    else:
        out["error"] = "probeEnd mark missing"

    out["peak"] = peaks(samples)
    out["sampleCount"] = len(samples)
    out["durationS"] = round(tmax, 1)
    if "desktopLaunched" in marks and "probeEnd" in marks:
        out["startupToProbeEndS"] = round(marks["probeEnd"] - marks["desktopLaunched"], 1)
    if write:
        (run / "summary.json").write_text(json.dumps(out, indent=1), encoding="utf-8")
    return out


def main():
    for run in sys.argv[1:]:
        out = summarize(run)
        print(f"== {out.get('label')} ({os.path.basename(os.path.dirname((Path(run) / 'x').as_posix())) if False else run})")
        print(f"   probe rc={out.get('probeExitCode')} diedEarly={out.get('desktopDiedEarly')} samples={out.get('sampleCount')} pwsCaptured={out.get('pwsCaptured')}")
        peak = out.get("peak", {})
        print(f"   peak total private: {peak.get('totalPrivateMiB')} MiB at t={peak.get('atT')}s | pws {peak.get('totalPwsMiB')} MiB")
        for name, _ in MILESTONES:
            ms = out.get("milestones", {}).get(name)
            if ms:
                bun = ms.get("roles", {}).get("bun.exe", {})
                rend = ms.get("roles", {}).get("renderer", {})
                print(f"   +{name}: total {ms.get('totalPrivateMiB')} MiB priv / {ms.get('totalPwsMiB')} MiB pws"
                      f" | bun {bun.get('privateMiB', 0)} | renderer {rend.get('privateMiB', 0)}"
                      f" | cpu {ms.get('cpuCores')} cores | procs {ms.get('avgProcesses')}")


if __name__ == "__main__":
    main()
