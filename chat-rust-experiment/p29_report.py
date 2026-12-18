"""Pool attribution for stopped P29 local runs; compare only complete paced pairs."""
import json
import runpy
import sys
from collections import defaultdict
from pathlib import Path


HERE = Path(__file__).resolve().parent
BASE = runpy.run_path(str(HERE / "p28_report.py"))
SETUP = runpy.run_path(str(HERE / "p26_delivery.py"))


def stages(case, short, peers=1000):
    samples = BASE["validate"](case, peers)
    timeline = case["timeline"]
    stats = timeline["hub_stats"]
    assert len(stats) == 24
    for result in stats:
        assert result["create_hub"] == 1 and result["enqueue_push"] == result["push_count"] == 0
        assert result["member_count"] == peers + 4 and result["recipient_count"] == peers + 3
        assert result["hub_count"] == result["important_hub_rows_created"] == 1
        assert result["ordinary_hub_rows_skipped"] == peers + 2
    begin = min(timeline["start_ms"])
    end = max(job["attempts"][0]["end"] for job in timeline["jobs"])
    # Compare 20 requests, not the warmup or idempotent HTTP retry.
    for row in timeline["pool_records"]:
        if not begin <= row["start"] <= end:
            continue
        op = row["op"].split("/")[0]
        prefix = {"persist_text_message": "send", "_require_membership": "hub",
                  "get_messages_for_users": "views_read"}.get(op)
        if not prefix:
            continue
        if prefix == "hub":
            assert "_create_chat_notifications" in row["op"]
        use_write = prefix == "send" or (prefix == "hub" and (case["arm"] == "A" or short))
        assert row["pool"] == ("write" if use_write else "read")
        samples[prefix + "_acquire"].append(row["given"] - row["start"])
        samples[prefix + "_queue"].append(row["queue"])
        samples[prefix + "_ping"].append(row["ping"])
        samples[prefix + "_hold"].append(row["end"] - row["given"])
    assert all(len(samples[key + "_queue"]) == 20 for key in ("send", "hub", "views_read"))
    assert abs(sum(samples["send_acquire"]) - sum(samples["db_checkout_wait"])) < 25
    return samples


def main():
    assert __debug__ and len(sys.argv) in (2, 3)
    output = {"stopped": True, "cases": [], "plans": []}
    grouped = {arm: defaultdict(list) for arm in "AB"}
    for path, order in zip(sys.argv[1:], ("ABBA", "BAAB")):
        lab = Path(path).resolve()
        assert lab.parent == (HERE.parent / ".codex_tmp").resolve()
        assert lab.name.startswith("group-ab-capacity-p29-") and not (lab / "pgdata/postmaster.pid").exists()
        raw = json.loads((lab / "p29.json").read_bytes())
        assert raw["stopped"] and raw["sources"] == output.setdefault("sources", raw["sources"])
        assert raw["sources"]["A"] == SETUP["NOTIFICATIONS_SHA"]
        short = raw["sources"]["B"] == SETUP["SHORT_SHA"]
        assert short or raw["sources"]["B"] == SETUP["READ_SHA"]
        if (lab / "policy_plans.json").exists():
            output["plans"].append(json.loads((lab / "policy_plans.json").read_bytes()))
        cases = raw["cases"]
        assert "".join(c["arm"] for c in cases) == order
        for i, case in enumerate(cases):
            arm = case["arm"]
            case["pair"] = order + str(1 + i // 2)
            case["timed"] = case["schedule_ok"] and cases[i ^ 1]["schedule_ok"]
            samples = stages(case, short)
            if case["timed"]:
                for key, values in samples.items():
                    grouped[arm][key].extend(values)
            case["stages_ms"] = {key: BASE["pct"](v) for key, v in samples.items()}
            print(case["pair"], arm, case["timed"], case["schedule_lag_ms"], "wire", case["wire_ack_ms"],
                  "reader", [case["window"][k]["p95"] for k in ("tick20_ms", "queue_ms", "relay_ms")],
                  "sql", case["sql_calls"], case["sql_exec_ms"], case["lock_waits"])
            output["cases"].append(case)
    assert len(grouped["A"]["text"]) == len(grouped["B"]["text"]) >= 40
    output["pooled_ms"] = {arm: {key: dict(n=len(v), **BASE["pct"](v)) for key, v in group.items()}
                           for arm, group in grouped.items()}
    for key in grouped["A"]:
        a, b = [output["pooled_ms"][arm][key] for arm in "AB"]
        print(key, a, b, round((b["p95"] / a["p95"] - 1) * 100, 1) if a["p95"] else "-")
    text = json.dumps(output, separators=(",", ":"))
    assert not any(term in text.lower() for term in ("://", "authorization", "password", "cookie", "secret", "token"))
    with (HERE / ("p29_short.json" if short else "p29_pool.json")).open("x", encoding="utf8") as file:
        file.write(text + "\n")


if __name__ == "__main__":
    main()
