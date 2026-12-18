"""Verify completed read-store profiles and export only timings, plan nodes and hashes."""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from read_profile import HERE, LIST_STORE, STORE, kit, pct, sha


def verify(lab, data):
    assert not any(s in data.lower() for s in (
        b"://", b"session_id", b"password", b"cookie", b"token", b"bearer ",
    ))
    report = json.loads(data)
    assert report["driver"] == sha((HERE / "read_profile.py").read_bytes())
    assert report["launcher"] == sha((HERE / "lab_python.py").read_bytes())
    assert report["control"] == sha((lab / STORE).read_bytes())
    assert report["candidate"] == sha((kit.REPO / STORE).read_bytes())
    runs = report["runs"]
    assert "".join(row["arm"] for row in runs) == "ABBA"
    cases = runs[0]["cases"]
    assert len(cases) == 15
    for row in runs:
        root = lab if row["arm"] == "A" else kit.REPO
        assert row["list_store"] == sha((root / LIST_STORE).read_bytes())
        assert row["cases"].keys() == cases.keys()
        for name, sample in row["cases"].items():
            assert sample["response"] == cases[name]["response"]
            assert len(sample["ms"]) == len(sample["sql_ms"]) == len(sample["counts"]) == 40
            assert min(sample["ms"]) > 0
    metrics = {}
    for arm in "AB":
        rows = [row["cases"] for row in runs if row["arm"] == arm]
        stats = {}
        for name in cases:
            values = [row[name] for row in rows]
            stats[name] = {
                "ms": pct([v for c in values for v in c["ms"]]),
                "sql_ms": pct([v for c in values for v in c["sql_ms"]]),
                "queries_rows": sorted(set(tuple(pair) for c in values for pair in c["counts"])),
                "gc2": sum(len(c["gc2"]) for c in values),
            }
        metrics[arm] = dict(cases=stats, mix=pct([v for row in rows for c in row.values() for v in c["ms"]]))
    flags = {
        name: [k for k in ("p95", "p99")
               if metrics["B"]["cases"][name]["ms"][k] > 1.05 * metrics["A"]["cases"][name]["ms"][k]]
        for name in cases
    }
    return dict(sha256=sha(data), metrics=metrics, review={k: v for k, v in flags.items() if v})


def main():
    assert __debug__ and len(sys.argv) >= 3
    lab = Path(sys.argv[1]).resolve()
    assert lab.parent == (kit.REPO / ".codex_tmp").resolve() and lab.name.startswith("group-ab-reads-")
    assert not (lab / "pgdata/postmaster.pid").exists()
    results = {}
    for arg in sys.argv[2:]:
        name = f"compare-{int(arg)}.json"
        assert name not in results
        data = (lab / name).read_bytes()
        results[name] = verify(lab, data)
        print(name, [arm["mix"] for arm in results[name]["metrics"].values()], results[name]["review"])
    dest = HERE / "read-evidence"
    dest.mkdir(exist_ok=True)
    for name, stats in results.items():
        data = (lab / name).read_bytes()
        assert sha(data) == stats["sha256"]
        with (dest / name).open("xb") as f:
            f.write(data)
    with (dest / "summary.json").open("x", encoding="ascii") as f:
        json.dump(dict(stopped=True, patch=sha((HERE / "read-control.patch").read_bytes()),
                       samples_per_arm_case=80, profiles=results), f, indent=2)


if __name__ == "__main__":
    main()
