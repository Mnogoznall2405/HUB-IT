"""Verify two stopped, counterbalanced PostgreSQL experiments and aggregate raw timings."""
import argparse
import hashlib
import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from wave_profile import P17_FILES, P19_FILES, analyze, pct, summarize


def load(name, order):
    assert name == Path(name).name and name.startswith("group-ab-waves-")
    lab = HERE.parent / ".codex_tmp" / name
    assert not (lab / "pgdata/postmaster.pid").exists()
    blob = (lab / "waves.json").read_bytes()
    data = json.loads(blob)
    assert data["cluster_stopped"] and not data["stopped_early"]
    assert "".join(r["arm"] for r in data["runs"]) == order
    for run in data["runs"]:
        c = run["case"]
        assert summarize(dict(cluster_stopped=True, cases=[c]))["postgres"]["accepted"]
        stages = analyze(c)
        if "relay_wall" not in run["stages"]:  # Pre-P24 captures only stored summed relay time.
            stages.pop("relay_wall")
        assert run["stages"] == stages
        assert c["schedule_ok"] and c["pinned_preserved"]
        assert len(c["start_ms"]) == c["offered"]
        assert set(c["sequence"].values()) == set(range(1, c["offered"] + 5))
        assert all(c["reader_setup"][when] == {"active": 200, "within_expiry": 200, "total": 200}
                   for when in ("before", "after"))
        for key, seq in c["sequence"].items():
            if seq > 4:
                # Reject unrelated clock origins before correlating GC across processes.
                assert c["start_ms"][seq - 5] <= c["timing"][0]["waves"][key][0]["start"]
        assert all(t["queue_full_count"] == t["publish_volatile_dropped"] == 0 for t in c["timing"])
        assert all(g["enabled"] for g in (c["client_gc"], *(t["gc"] for t in c["timing"])))
    return data, hashlib.sha256(blob).hexdigest()


def overlap(intervals, start, duration):
    return sum(max(0, min(start + duration, end) - max(start, begin)) for begin, end in intervals)


def aggregate(runs):
    cases = [r["case"] for r in runs]
    rows = [c["timing"][0]["waves"][k][0] for c in cases for k, seq in c["sequence"].items() if seq > 4]
    leaders = [r for r in rows if "snapshot" in r]
    assert len(rows) == sum(c["offered"] for c in cases)
    stats = dict(messages=len(rows), deliveries=len(rows) * 200, snapshots=len(leaders),
                 push_jobs=sum(c["push"]["rows"] for c in cases),
                 max_schedule_lag=max(c["schedule_lag_ms"] for c in cases))
    for key in ("sql_calls", "sql_exec_ms", "wal_bytes"):
        stats[key] = round(sum(c[key] for c in cases), 2)
    for stage in ("state", "push", "counts", "views"):
        sample = rows if stage in ("state", "push") else leaders
        stats[stage] = pct([r[stage]["end"] - r[stage]["start"] for r in sample])
        stats[stage + "_sql"] = pct([r[stage]["sql_ms"] for r in sample])
    stats["wait_previous"] = pct([r["snapshot"] - r["ready"] for r in leaders])
    stats["wait_previous_over_200"] = sum(r["snapshot"] - r["ready"] > 200 for r in leaders)
    stats["transport"] = pct([sum(b - a for _, a, b in r["relay"]) for r in leaders])
    for i, role in enumerate(("writer", "reader", "client")):
        pauses = []
        aligned = []
        for c in cases:
            gc = c["client_gc"] if role == "client" else c["timing"][i]["gc"]
            # Both server processes and the load generator use the same Windows QPC clock.
            first = min(c["start_ms"])
            last = max(a + b for a, b in zip(c["start_ms"], c["badge_ms"], strict=True))
            intervals = [(a, b) for gen, a, b in gc["intervals"] if gen == 2 and a < last and b > first]
            pauses.extend(b - a for a, b in intervals)
            aligned.append(intervals)
        node = stats[role] = dict(full_count=len(pauses), full_ms=pct(pauses) if pauses else {},
                                  full_total_ms=round(sum(pauses), 2))
        if role == "client":
            continue
        for key in ("cpu_ms", "rss_bytes", "queue_wait_ms_p95", "event_loop_lag_ms_p95", "event_loop_lag_ms_max",
                    "publish_queue_wait_ms_critical_p95", "relay_db_dispatch_lag_ms_p95"):
            node[key] = [c["timing"][i][key] for c in cases]
        if role != "writer":
            continue
        waits = [(r["ready"], r["snapshot"] - r["ready"], gc)
                 for c, gc in zip(cases, aligned, strict=True)
                 for entries in c["timing"][0]["waves"].values() for r in entries
                 if c["sequence"][r["key"]] > 4 and "snapshot" in r]
        stats["wait_over_200_with_full"] = sum(d > 200 and overlap(gc, t, d) > 0 for t, d, gc in waits)
        for field, limit in (("ack_ms", 400), ("last_ms", 500), ("badge_ms", 650)):
            pairs = [(d, overlap(gc, t, d)) for c, gc in zip(cases, aligned, strict=True)
                     for t, d in zip(c["start_ms"], c[field], strict=True)]
            slow = [ms for d, ms in pairs if d > limit]
            stats[field] = dict(**pct([d for d, _ in pairs]), over_limit=len(slow),
                                with_full=sum(ms > 0 for _, ms in pairs),
                                over_limit_with_full=sum(ms > 0 for ms in slow))
    return stats


def main():
    assert __debug__
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("forward")
    parser.add_argument("reverse")
    args = parser.parse_args()
    forward, sha1 = load(args.forward, "ABBA")
    reverse, sha2 = load(args.reverse, "BAAB")
    assert forward["drivers"] == reverse["drivers"]
    runs = forward["runs"] + reverse["runs"]
    assert len({r["case"]["offered"] for r in runs}) == 1
    output = dict(drivers=forward["drivers"], captures_sha256=[sha1, sha2],
                  per_run=[dict(arm=r["arm"], percentiles=r["case"]["percentiles"]) for r in runs])
    for arm in "AB":
        selected = [r for r in runs if r["arm"] == arm]
        src = selected[0]["sources"]
        threshold = selected[0]["case"]["timing"][0]["gc"]["threshold"]
        assert all(r["sources"] == src and r["case"]["timing"][0]["gc"]["threshold"] == threshold
                   and r["case"]["timing"][1]["gc"]["threshold"] == [700, 10, 10] for r in selected)
        output[arm] = dict(sources=src, threshold=threshold, forward=aggregate(selected[:2]),
                           reverse=aggregate(selected[2:]), combined=aggregate(selected))
    changed = {name for name, sha in output["A"]["sources"].items() if output["B"]["sources"][name] != sha}
    assert output["A"]["threshold"] == [700, 10, 10]
    if set(output["A"]["sources"]) == set(P19_FILES):
        assert changed and output["B"]["threshold"] == [700, 10, 10]
        assert runs[0]["case"]["offered"] in (32, 256)
        output["screen"] = runs[0]["case"]["offered"] == 32
    elif changed and changed.issubset(P17_FILES):
        assert runs[0]["case"]["offered"] == 256 and output["B"]["threshold"] == [700, 10, 10]
    elif changed == {"notification_dispatcher.py", "chat_notification_orchestrator.py"}:
        assert runs[0]["case"]["offered"] == 256 and output["B"]["threshold"] == [700, 10, 10]
    elif runs[0]["case"]["offered"] == 256:
        assert not changed and output["B"]["threshold"] == [700, 10, 50]
    else:
        assert changed == {"notification_dispatcher.py"} and output["B"]["threshold"] == [700, 10, 10]
    print(json.dumps(output, indent=2))


if __name__ == "__main__":
    main()
