"""Keep raw, stopped lab captures separate from the historical hybrid matrix."""
import argparse
import hashlib
import json
from pathlib import Path

from route_evidence import pct


HERE = Path(__file__).resolve().parent
DEST = HERE / "main-evidence"


def summarize(data):
    assert data["cluster_stopped"]
    cases = data["cases"]
    if isinstance(cases, dict):
        assert set(cases) == {"after_ack", "poller"}
        for case in cases.values():
            assert case["states"] == [[1, 0, 0]] + [[0, 1, 1]] * 3
            if case["ok"]:
                assert not case["before_commit"] and case["text_frames"] == 1
                assert case["sidebar"][-1] == case["api"] == [1, 1] and case["summary"][-1] == [1, 1, 1]
        return cases
    if "arm" in cases[0]:
        assert [r["arm"] for r in cases] == [0, 1, 1, 0]
        arms = {}
        for i, name in enumerate(("control", "candidate")):
            pairs = [r for r in cases if r["arm"] == i]
            arms[name] = {"slot_timeouts": [r.get("slot_timeouts") for r in pairs]}
            for shape in ("hot", "separate"):
                runs = [r[shape] for r in pairs]
                for r in runs:
                    assert r["all_correct"] and r["jobs"] == {"delivered": 200}
                    assert r["statuses"] == {"200": 200} and len(r["samples"]) == r["commits"] == 200
                    assert r["sequences_contiguous"] and r["committed_payloads_match_acks"]
                    assert r["wrong_unread"] == r["missing_push"] == r["extra_push"] == 0
                arms[name][shape] = dict(
                    ack_ms=pct([s["ack_ms"] for r in runs for s in r["samples"]]),
                    sql_calls=sum(r["sql_calls"] for r in runs),
                    sql_ms=round(sum(r["sql_ms"] for r in runs), 2),
                    cpu_ms=round(sum(r["cpu_ms"] for r in runs), 2),
                )
        return arms
    result = {}
    for case in cases:
        accepted = case["ok"] and case.get("publish_errors") == 0
        if accepted:
            assert case["correct"] and case["retry_no_extra"] and case["settled_without_resend"]
            assert case["text_clients"] == case["final_badges_and_sidebars"] == 200
            measured = case.get("offered", 32)
            assert measured in (32, 256)
            total = measured + 4
            assert case["jobs"] == {"delivered": total} and case["push"]["rows"] == total * 203
            assert not case["regressing_badges"] and all(not r["slow_consumer_disconnects"] for r in case["timing"])
            if case["transport"] == "postgres":
                assert case["local_copies"] == [total, total] and case.get("pinned_preserved", True)
            for k, field in (("ack", "ack_ms"), ("text", "last_ms"), ("badge", "badge_ms")):
                assert len(case[field]) == measured and pct(case[field]) == case["percentiles"][k]
        result[case["transport"]] = dict(accepted=accepted, phase=case["phase"], http=case.get("http"),
                                         percentiles=case.get("percentiles") if accepted else None)
    return result


def main():
    assert __debug__
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("labs", nargs="*")
    args = parser.parse_args()
    DEST.mkdir(exist_ok=True)
    for name in args.labs:
        assert name == Path(name).name and name.startswith("group-ab-")
        lab = HERE.parent / ".codex_tmp" / name
        assert not (lab / "pgdata/postmaster.pid").exists()
        file, = [lab / p for p in ("inbox.json", "delivery-ab.json", "live.json") if (lab / p).is_file()]
        blob = file.read_bytes()
        assert not any(s in blob.lower() for s in (b"bearer ", b"postgresql://", b"cookie=", b"password="))
        summarize(json.loads(blob))
        target = DEST / (name.removeprefix("group-ab-") + ".json")
        if target.exists():
            assert target.read_bytes() == blob
        else:
            target.write_bytes(blob)
    report = {}
    for path in sorted(DEST.glob("*.json")):
        if path.name != "summary.json":
            blob = path.read_bytes()
            report[path.name] = dict(sha256=hashlib.sha256(blob).hexdigest(), result=summarize(json.loads(blob)))
    (DEST / "summary.json").write_text(json.dumps(report, indent=2) + "\n", encoding="ascii")
    print("Verified", len(report), "main artifacts")


if __name__ == "__main__":
    main()
