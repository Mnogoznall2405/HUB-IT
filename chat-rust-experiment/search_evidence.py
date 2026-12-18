"""Verify finished search comparisons before exporting aggregate data and plan nodes."""
import json
import math
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from search_profile import HERE, STORE, sha


def percentiles(values):
    values = sorted(values)
    return [round(values[math.ceil(len(values) * p / 100) - 1], 3) for p in (50, 95, 99)]


def summary(lab):
    assert lab.name.startswith("group-ab-search-") and lab.parent == (HERE.parent / ".codex_tmp").resolve()
    blob = (lab / "search.json").read_bytes()
    assert not any(x in blob.lower() for x in (
        b"postgresql", b"cookie", b"password", b"token", b"session_id", b"bearer ", b"://",
    ))
    report = json.loads(blob)
    assert report["cluster_stopped"] and not (lab / "pgdata/postmaster.pid").exists()
    assert report["driver"] == sha((HERE / "search_profile.py").read_bytes())
    assert report["launcher"] == sha((HERE / "lab_python.py").read_bytes())
    assert report["store"] == sha((HERE.parent / STORE).read_bytes()) == sha((lab / STORE).read_bytes())
    assert report["control"] == sha((lab / "control.py").read_bytes())
    runs = report["runs"]
    assert "".join(row["arm"] for row in runs) == "ABBA"
    cases = runs[0]["cases"]
    assert len(cases) == 16 and all(run["cases"].keys() == cases.keys() for run in runs)
    metrics = {}
    for name in cases:
        rows = [run["cases"][name] for run in runs]
        assert len({row["response"] for row in rows}) == 1
        assert all(row["nodes"] and len(row["ms"]) == 34 and min(row["ms"]) > 0 for row in rows)
        metrics[name] = {arm: percentiles([v for run in runs if run["arm"] == arm
                                          for v in run["cases"][name]["ms"]]) for arm in "AB"}
    mix = {arm: percentiles([v for run in runs if run["arm"] == arm
                             for case in run["cases"].values() for v in case["ms"]]) for arm in "AB"}
    flags = {name: [p for i, p in enumerate((50, 95, 99)) if pair["B"][i] > 1.05 * pair["A"][i]]
             for name, pair in metrics.items()}
    result = dict(sha256=sha(blob), control=report["control"], store=report["store"],
                  mix=mix, cases=metrics, review={k: v for k, v in flags.items() if v})
    print(report["rooms"], mix, result["review"])
    return report["rooms"], result, blob


def main():
    assert __debug__
    values = [summary(Path(arg).resolve()) for arg in sys.argv[1:]]
    assert {n for n, _, _ in values} == {50, 500, 2000}
    assert len({s["sha256"] for _, s, _ in values}) == len(values)
    assert len({s["control"] for _, s, _ in values}) == 1
    dest = HERE / "search-evidence"
    dest.mkdir(exist_ok=True)
    profiles = {}
    for n, stats, data in values:
        series = profiles.setdefault(n, [])
        target = dest / f"{n}-{len(series) + 1}.json"
        series.append(dict(file=target.name, **stats))
        if target.exists():
            assert target.read_bytes() == data
        else:
            with target.open("xb") as f:
                f.write(data)
    index = dict(percentiles=[50, 95, 99], unit="ms", samples_per_series_arm_case=68,
                 patch=sha((HERE / "search-control.patch").read_bytes()),
                 profiles=profiles)
    with (dest / "summary.json").open("x", encoding="ascii") as f:
        json.dump(index, f, indent=2)


if __name__ == "__main__":
    main()
