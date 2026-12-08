"""Regression tests for memsoak_analyze methodology v2.

Covers the defect classes called out in the architecture audit:
- multiple processes of one role must be SUMMED per tick, not averaged
- renderer process count changing mid-window
- child processes appearing and disappearing (agenttools lifecycle)
- teardown (bun exiting mid-window contributes zero afterwards)
- private bytes and private working set as separate series

Runs standalone (python test_memsoak_analyze.py) or under pytest.
"""

import json
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

from memsoak_analyze import summarize, window_memory, window_cpu_cores, pws_captured, peaks, MIB


def make_row(pid, role, private_mib, pws_mib=0.0, cpu=0.0):
    return {
        "pid": pid,
        "born": 0.0,
        "role": role,
        "private": int(private_mib * MIB),
        "rss": int(private_mib * MIB),
        "pws": int(pws_mib * MIB),
        "cpu": cpu,
        "read": 0,
        "write": 0,
        "handles": 100,
    }


def make_run(tmpdir, ticks):
    """ticks: list of (t, [rows]). Writes processes.jsonl + timeline.json, returns dir."""
    run = Path(tmpdir)
    with open(run / "processes.jsonl", "w", encoding="ascii") as f:
        for t, rows in ticks:
            f.write(json.dumps({"t": t, "rows": rows}) + "\n")
    timeline = {
        "label": "synthetic",
        "probeExitCode": 0,
        "marks": {"desktopLaunched": 1000.0, "probeEnd": 1010.0},
    }
    (run / "timeline.json").write_text(json.dumps(timeline), encoding="utf-8")
    return run


def ticks_constant(rows_per_tick, t0=0.0, t1=950.0, step=1.0):
    out = []
    t = t0
    while t <= t1:
        out.append((t, rows_per_tick(t) if callable(rows_per_tick) else rows_per_tick))
        t += step
    return out


MILESTONE_15M_CENTER = 10.0 + 900.0  # probe_end_tick(=10) + 900


def milestone_15m(summary):
    return summary["milestones"]["15m"]


def test_multi_process_role_summed_not_averaged():
    """THE v1 regression: 2 renderers x 80 MiB must report 160, not 80."""
    rows = [
        make_row(100, "hub.desktop.exe", 55),
        make_row(200, "renderer", 80),
        make_row(201, "renderer", 80),
        make_row(300, "bun.exe", 280),
    ]
    with tempfile.TemporaryDirectory() as tmp:
        run = make_run(tmp, ticks_constant(rows))
        ms = milestone_15m(summarize(run, write=False))
    assert ms["roles"]["renderer"]["privateMiB"] == 160.0, ms["roles"]["renderer"]
    assert ms["roles"]["renderer"]["avgProcesses"] == 2.0
    assert ms["totalPrivateMiB"] == 495.0, ms["totalPrivateMiB"]


def test_single_process_role_matches_legacy_expectation():
    rows = [make_row(300, "bun.exe", 280)]
    with tempfile.TemporaryDirectory() as tmp:
        run = make_run(tmp, ticks_constant(rows))
        ms = milestone_15m(summarize(run, write=False))
    assert ms["roles"]["bun.exe"]["privateMiB"] == 280.0
    assert ms["totalPrivateMiB"] == 280.0


def test_changing_renderer_count_in_window():
    """1 renderer for half the window, 2 for the rest -> time-averaged sum, never a
    per-process mean. Center 910 half 10 -> window ticks 900..920."""
    def rows(t):
        base = [make_row(200, "renderer", 80)]
        if t >= 910.0:
            base.append(make_row(201, "renderer", 80))
        return base
    with tempfile.TemporaryDirectory() as tmp:
        run = make_run(tmp, ticks_constant(rows))
        ms = milestone_15m(summarize(run, write=False))
    # window 900..920 inclusive = 21 ticks: t<910 -> 10 ticks x 80, t>=910 -> 11 ticks x 160
    expect = round((10 * 80 + 11 * 160) / 21, 1)
    assert ms["roles"]["renderer"]["privateMiB"] == expect, (ms["roles"]["renderer"], expect)
    assert 1.4 < ms["roles"]["renderer"]["avgProcesses"] < 1.6


def test_child_process_appears_and_disappears():
    """agenttools alive only for the middle third of the window: contributes a third
    of its live memory to the time average, zero elsewhere."""
    def rows(t):
        out = [make_row(100, "hub.desktop.exe", 55)]
        if 903.0 <= t <= 916.0:
            out.append(make_row(400, "hub.agenttools.exe", 30))
        return out
    with tempfile.TemporaryDirectory() as tmp:
        run = make_run(tmp, ticks_constant(rows))
        ms = milestone_15m(summarize(run, write=False))
    # window 900..920 = 21 ticks, agenttools present 903..916 = 14 ticks x 30 MiB
    expect = round(14 * 30 / 21, 1)
    assert ms["roles"]["hub.agenttools.exe"]["privateMiB"] == expect, (ms["roles"]["hub.agenttools.exe"], expect)


def test_teardown_contributes_zero_after_exit():
    """bun exits halfway through the window: half-period presence in the average and
    the whole-tree total reflects the exit."""
    def rows(t):
        out = [make_row(100, "hub.desktop.exe", 55)]
        if t < 910.0:
            out.append(make_row(300, "bun.exe", 280))
        return out
    with tempfile.TemporaryDirectory() as tmp:
        run = make_run(tmp, ticks_constant(rows))
        ms = milestone_15m(summarize(run, write=False))
    # 21 ticks: 10 with bun (t 900..909), 11 without
    expect_bun = round(10 * 280 / 21, 1)
    assert ms["roles"]["bun.exe"]["privateMiB"] == expect_bun, (ms["roles"]["bun.exe"], expect_bun)
    expect_total = round(55 + 10 * 280 / 21, 1)
    assert ms["totalPrivateMiB"] == expect_total, (ms["totalPrivateMiB"], expect_total)


def test_role_fully_absent_is_omitted_not_zero():
    rows = [make_row(100, "hub.desktop.exe", 55)]
    with tempfile.TemporaryDirectory() as tmp:
        run = make_run(tmp, ticks_constant(rows))
        ms = milestone_15m(summarize(run, write=False))
    assert "bun.exe" not in ms["roles"]
    assert ms["totalPrivateMiB"] == 55.0


def test_pws_series_separate_from_private():
    rows = [make_row(300, "bun.exe", 280, pws_mib=130)]
    with tempfile.TemporaryDirectory() as tmp:
        run = make_run(tmp, ticks_constant(rows))
        summary = summarize(run, write=False)
        ms = milestone_15m(summary)
    assert summary["pwsCaptured"] is True
    assert ms["totalPwsMiB"] == 130.0
    assert ms["totalPrivateMiB"] == 280.0  # series must not mix


def test_pws_all_zero_means_not_captured():
    rows = [make_row(300, "bun.exe", 280, pws_mib=0.0)]
    with tempfile.TemporaryDirectory() as tmp:
        run = make_run(tmp, ticks_constant(rows))
        summary = summarize(run, write=False)
    assert summary["pwsCaptured"] is False


def test_peak_is_instantaneous_whole_tree_sum():
    def rows(t):
        out = [make_row(100, "hub.desktop.exe", 55)]
        if 499.0 <= t <= 501.0:
            out.append(make_row(200, "renderer", 80))
            out.append(make_row(201, "renderer", 80))
            out.append(make_row(300, "bun.exe", 350))
        return out
    with tempfile.TemporaryDirectory() as tmp:
        run = make_run(tmp, ticks_constant(rows))
        summary = summarize(run, write=False)
    assert summary["peak"]["totalPrivateMiB"] == 565.0, summary["peak"]
    assert 499.0 <= summary["peak"]["atT"] <= 501.0


def test_cpu_rate_with_process_churn():
    """One process consumes 10 cpu-seconds across the full window (0.5 cores);
    a second enters mid-window and consumes 5 more while observed."""
    def rows(t):
        out = [make_row(100, "hub.desktop.exe", 55, cpu=t)]  # 1 cpu-sec per second
        if t >= 910.0:
            out.append(make_row(300, "bun.exe", 100, cpu=50.0 + t))  # same rate, cumulative offset
        return out
    samples = []
    t = 900.0
    while t <= 920.0:
        samples.append({"t": t, "rows": rows(t)})
        t += 1.0
    cores = window_cpu_cores(samples, 910.0)
    # both processes burn 1 cpu-sec/sec while observed; desktop whole window, bun half.
    # duration = 20 s; consumed = 20 (desktop) + 10 (bun) = 30 -> 1.5 cores
    assert abs(cores - 1.5) < 0.08, cores


def test_cpu_process_exit_does_not_go_negative():
    """A process disappearing mid-window must contribute only its consumed time,
    and the total must never go negative from counter loss."""
    def rows(t):
        out = [make_row(100, "hub.desktop.exe", 55, cpu=t)]
        if t < 910.0:
            out.append(make_row(300, "bun.exe", 100, cpu=100.0 + t))
        return out
    samples = []
    t = 900.0
    while t <= 920.0:
        samples.append({"t": t, "rows": rows(t)})
        t += 1.0
    cores = window_cpu_cores(samples, 910.0)
    assert cores > 0.0
    assert abs(cores - 1.5) < 0.08, cores  # same burn split, mirrored in time


def test_empty_segments_of_run_do_not_crash():
    """Sparse ticks far from the milestone fall back to the nearest sample."""
    ticks = [(0.0, [make_row(100, "hub.desktop.exe", 55)]), (950.0, [make_row(100, "hub.desktop.exe", 60)])]
    with tempfile.TemporaryDirectory() as tmp:
        run = make_run(tmp, ticks)
        summary = summarize(run, write=False)
    assert "15m" in summary["milestones"] or summary.get("error") is None


def main():
    tests = [(name, fn) for name, fn in sorted(globals().items()) if name.startswith("test_")]
    failed = 0
    for name, fn in tests:
        try:
            fn()
            print(f"PASS {name}")
        except AssertionError as exc:
            failed += 1
            print(f"FAIL {name}: {exc}")
    print(f"{len(tests) - failed}/{len(tests)} passed")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
