"""Deep per-role analysis of a memsoak run: full role breakdown at milestones,
per-role peaks, CPU attribution, process counts. Complements memsoak_analyze.py."""
import json
import sys
from pathlib import Path

MIB = 1048576.0


def load(path):
    rows = []
    with open(path, encoding="ascii") as fh:
        for line in fh:
            line = line.strip()
            if line:
                rows.append(json.loads(line))
    return rows


def main():
    run = Path(sys.argv[1])
    samples = load(run / "processes.jsonl")
    timeline = json.loads((run / "timeline.json").read_text(encoding="utf-8"))
    marks = timeline.get("marks", {})
    probe_end = marks.get("probeEnd")
    t0 = samples[0]["t"]
    # milestone times in sample-t coordinates (t is relative to sampler start)
    sampler_start_wall = marks.get("desktopLaunched")
    # t in samples is monotonic since sampler thread start ~= desktopLaunched
    base = probe_end - sampler_start_wall if (probe_end and sampler_start_wall) else None

    milestones = [30, 60, 300, 900]
    print(f"run: {run.name}")
    print(f"probe exit: {timeline.get('probeExitCode')}  diedEarly: {timeline.get('desktopDiedEarly') is not None}")

    # aggregate rows per tick
    def agg(sample):
        by_role = {}
        for r in sample["rows"]:
            role = by_role.setdefault(r["role"], {"private": 0, "rss": 0, "cpu": 0.0, "count": 0, "read": 0, "write": 0})
            role["private"] += r["private"]
            role["rss"] += r["rss"]
            role["cpu"] += r["cpu"]
            role["count"] += 1
            role["read"] += r["read"]
            role["write"] += r["write"]
        return by_role

    # find sample nearest to each milestone after probe end
    def nearest(target_t):
        best = None
        for s in samples:
            if best is None or abs(s["t"] - target_t) < abs(best["t"] - target_t):
                best = s
        return best

    if base is not None:
        for ms in milestones:
            target = base + ms
            s = nearest(target)
            roles = agg(s)
            total = sum(r["private"] for r in roles.values())
            print(f"\n+{ms}s (t={s['t']:.0f}) total private {total / MIB:.1f} MiB, rss {sum(r['rss'] for r in roles.values()) / MIB:.1f} MiB")
            for role, r in sorted(roles.items(), key=lambda kv: -kv[1]["private"]):
                print(f"  {role:24s} x{r['count']:<2d} private {r['private'] / MIB:7.1f}  rss {r['rss'] / MIB:7.1f}  cpu {r['cpu']:6.1f}s")

    # per-role peaks across whole run
    peaks = {}
    total_peak = 0.0
    total_peak_t = 0.0
    for s in samples:
        roles = agg(s)
        total = sum(r["private"] for r in roles.values())
        if total > total_peak:
            total_peak = total
            total_peak_t = s["t"]
        for role, r in roles.items():
            cur = peaks.get(role)
            if cur is None or r["private"] > cur[0]:
                peaks[role] = (r["private"], s["t"], r["count"])
    print(f"\npeaks: total {total_peak / MIB:.1f} MiB at t={total_peak_t:.0f}")
    for role, (priv, t, count) in sorted(peaks.items(), key=lambda kv: -kv[1][0]):
        print(f"  {role:24s} peak private {priv / MIB:7.1f} MiB at t={t:6.0f} x{count}")

    # final-tick cpu totals per role (cumulative cpu seconds at end)
    last = samples[-1]
    roles = agg(last)
    print(f"\nfinal tick t={last['t']:.0f} cumulative cpu seconds per role:")
    for role, r in sorted(roles.items(), key=lambda kv: -kv[1]["cpu"]):
        print(f"  {role:24s} cpu {r['cpu']:7.1f}s  io read {r['read'] / MIB:8.1f} MiB write {r['write'] / MIB:8.1f} MiB")


if __name__ == "__main__":
    main()
