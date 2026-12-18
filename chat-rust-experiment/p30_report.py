"""Audit P30 per-call samples and pool use. Never pool different audience sizes."""
import hashlib
import json
import sys
from collections import defaultdict
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from p28_report import pct
from p29_report import stages
from p30_enrichment import BASELINE, ORDERS, THREAD


def measure(case):
    peers = case["peers"]
    samples = stages(case, short=True, peers=peers)
    timeline = case["timeline"]
    first = {}
    for view in sorted(timeline["enrichment"], key=lambda row: row["start"]):
        first.setdefault(view["key"], view)
    for job in timeline["jobs"]:
        view = first[job["attempts"][0]["key"]]
        assert view["card_calls"] == (2 if case["arm"] == "A" else 1)
        assert view["serialize_message_calls"] == 2
        assert view["get_presence_map_calls"] == view["get_users_map_calls"] == 1
        for key in ("card", "get_presence_map", "get_users_map"):
            samples[key].append(view[key])
        queries = view["queries"]
        assert len(queries) == 6
        assert sum(q["binds"] for q in queries) == 3 * (peers + 4) + 7
        samples["cursor"].append(sum(q["end"] - q["start"] for q in queries))
    return samples


def main():
    lab = Path(sys.argv[1]).resolve()
    assert __debug__ and lab.parent == (HERE.parent / ".codex_tmp").resolve()
    assert lab.name.startswith("group-ab-capacity-p30-") and not (lab / "pgdata/postmaster.pid").exists()
    data = json.loads((lab / "p30.json").read_bytes())
    assert data["stopped"] and data["sources"]["A"] == BASELINE
    assert data["sources"]["B"] == hashlib.sha256((HERE.parent / THREAD).read_bytes()).hexdigest()
    assert len(data["cases"]) == sum(map(len, ORDERS.values()))
    data["pooled_ms"] = {}
    for peers, order in ORDERS.items():
        cases = [c for c in data["cases"] if c["peers"] == peers]
        assert "".join(c["arm"] for c in cases) == order
        grouped = {arm: defaultdict(list) for arm in "AB"}
        for index, case in enumerate(cases):
            arm = case["arm"]
            paired = cases[index ^ 1]
            assert paired["pair"] == case["pair"] and paired["arm"] != arm
            case["timed"] = case["ok"] and paired["ok"]
            samples = measure(case)
            case["stages_ms"] = {key: pct(values) for key, values in samples.items()}
            if case["timed"]:
                for key, values in samples.items():
                    grouped[arm][key].extend(values)
            print(peers, case["pair"], arm, case["timed"], "wire", case["wire_ack_ms"]["p95"],
                  "enrichment, hold", [case["stages_ms"][key]["p95"] for key in ("enrich", "views_read_hold")],
                  "loop, queue, relay", [case["window"][key]["p95"] for key in ("tick20_ms", "queue_ms", "relay_ms")])
        assert len(grouped["A"]["text"]) == len(grouped["B"]["text"])
        result = data["pooled_ms"][peers] = {
            arm: {key: dict(n=len(values), **pct(values)) for key, values in stats.items() if values}
            for arm, stats in grouped.items()
        }
        if not result["A"]:
            print("No paced pair for", peers)
            continue
        for key in ("enrich", "views_read_hold", "views_read_queue", "card", "cursor", "total_until_ack",
                    "ack", "text", "badge", "send_queue"):
            a, b = [result[arm][key] for arm in "AB"]
            print(key, a, b, round(100 * (b["p95"] / a["p95"] - 1), 1) if a["p95"] else "-")
    text = json.dumps(data, separators=(",", ":"))
    assert not any(term in text.lower() for term in ("://", "authorization", "password", "cookie", "secret", "token"))
    with (HERE / "p30_views.json").open("x", encoding="utf8") as out:
        out.write(text + "\n")


if __name__ == "__main__":
    main()
