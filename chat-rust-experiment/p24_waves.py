"""Validate stopped P24 captures and write p24_waves.json next to this script.

From the repository root (directories or their waves.json files):
python -B chat-rust-experiment/p24_waves.py .codex_tmp/group-ab-waves-5tl0zo9s .codex_tmp/group-ab-waves-5nlhj1me
"""
import argparse
import json
import math
import re
from pathlib import Path

from wave_report import load, pct


HERE = Path(__file__).resolve().parent
SOURCES = {"chat_presence_service.py", "chat_serialization.py", "chat_conversation_read_store.py"}
DRIVERS = {"wave_profile.py", "wave_trace.py", "wave_gc.py", "main_live.py", "lab_python.py", "badge_matrix.py"}
WARMUP = 4
PROCESS_METRICS = ("cpu_ms", "event_loop_lag_ms_p95", "event_loop_lag_ms_max", "relay_db_dispatch_lag_ms_p95")


def valid_number(value):
    return type(value) in (int, float) and math.isfinite(value) and value >= 0


def capture(path, order):
    if not __debug__:
        raise SystemExit("Validation requires Python without -O")
    lab = (path.parent if path.name == "waves.json" else path).resolve()
    assert lab.parent == (HERE.parent / ".codex_tmp").resolve()
    # Reuse the stopped-cluster, acceptance, sequence, stages and reader checks.
    data, _ = load(lab.name, order)
    assert data["cluster_stopped"] is True and data["stopped_early"] is False
    assert set(data["drivers"]) == DRIVERS
    assert all(re.fullmatch("[0-9a-f]{64}", v) for v in data["drivers"].values())
    assert [r["arm"] for r in data["runs"]] == list(order)
    for run in data["runs"]:
        assert set(run["sources"]) == SOURCES
        assert all(re.fullmatch("[0-9a-f]{64}", v) for v in run["sources"].values())
        c = run["case"]
        assert c["phase"] == "timed" and c["offered"] == 256 and c["peers"] == 200
        assert all(map(valid_number, c["start_ms"]))
        assert valid_number(c["schedule_lag_ms"]) and c["schedule_lag_ms"] <= 50
        assert all(type(c[k]) is int and c[k] > 0 for k in ("sql_calls", "wal_bytes"))
        assert valid_number(c["sql_exec_ms"]) and c["sql_exec_ms"] > 0
        writer, reader = c["timing"]
        assert not reader["waves"]
        assert all(g["threshold"] == [700, 10, 10] for g in (writer["gc"], reader["gc"], c["client_gc"]))
        assert all(valid_number(t[k]) for t in c["timing"] for k in PROCESS_METRICS)
        for key, (row,) in writer["waves"].items():
            assert row["key"] == key and "cpu_ms" not in row["state"]
    return data


def aggregate(cases):
    rows = [c["timing"][0]["waves"][key][0] for c in cases for key, seq in c["sequence"].items() if seq > WARMUP]
    leaders = [r for r in rows if "snapshot" in r]
    assert len(rows) == sum(c["offered"] for c in cases)
    # badge_matrix starts SQL/WAL counters and client samples after warmup,
    # but verifies the push queue for all messages (204 participants minus sender).
    stats = dict(messages=len(rows), deliveries=sum(c["offered"] * c["text_clients"] for c in cases),
                 snapshots=len(leaders), push_jobs=sum(c["push"]["rows"] - WARMUP * 203 for c in cases),
                 sql_calls=sum(c["sql_calls"] for c in cases), sql_exec_ms=round(sum(c["sql_exec_ms"] for c in cases), 2),
                 wal_bytes=sum(c["wal_bytes"] for c in cases))
    samples = {k: [v for c in cases for v in c[k]] for k in ("ack_ms", "last_ms", "badge_ms")}
    for stage in ("state", "push"):
        samples[stage] = [r[stage]["end"] - r[stage]["start"] for r in rows]
        samples[stage + "_sql"] = [r[stage]["sql_ms"] for r in rows]
    for stage in ("views", "counts"):
        samples[stage] = [r[stage]["end"] - r[stage]["start"] for r in leaders]
    samples["views_sql"] = [r["views"]["sql_ms"] for r in leaders]
    samples["relay_wall"] = [max(end for _, _, end in r["relay"]) - min(start for _, start, _ in r["relay"])
                             for r in leaders]
    for key, values in samples.items():
        assert all(map(valid_number, values))
        stats[key] = pct(values)
    return stats


def report(abba, baab):
    forward, reverse = capture(abba, "ABBA"), capture(baab, "BAAB")
    assert forward["drivers"] == reverse["drivers"]
    orders = {"ABBA": forward["runs"], "BAAB": reverse["runs"]}
    combined = orders["ABBA"] + orders["BAAB"]
    sources = {r["arm"]: r["sources"] for r in combined}
    assert sources["A"] != sources["B"] and all(r["sources"] == sources[r["arm"]] for r in combined)
    result = {"sources": sources, "drivers": forward["drivers"]}
    for order, runs in {**orders, "combined": combined}.items():
        result[order] = {arm: aggregate([r["case"] for r in runs if r["arm"] == arm]) for arm in "AB"}
    # Process counters include startup and warmup; there is no pre-wave baseline.
    result["per_run"] = {}
    for order, runs in orders.items():
        cases = [r["case"] for r in runs]
        metrics = result["per_run"][order] = {"schedule_lag_ms": [c["schedule_lag_ms"] for c in cases]}
        for i, role in enumerate(("writer_process", "reader_process")):
            metrics[role] = {k: [c["timing"][i][k] for c in cases] for k in PROCESS_METRICS}
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("abba", type=Path)
    parser.add_argument("baab", type=Path)
    args = parser.parse_args()
    try:
        output = json.dumps(report(args.abba, args.baab), indent=1, allow_nan=False)
    except (AssertionError, OSError, KeyError, TypeError, ValueError, IndexError, OverflowError, AttributeError):
        parser.error("Incomplete, invalid or mismatched P24 captures; no report written")
    (HERE / "p24_waves.json").write_text(output + "\n", encoding="ascii", newline="\n")
