"""Audit delivery independently of pacing; compare only like statistics windows."""
import hashlib
import json
import sys
from collections import Counter, defaultdict
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from p26_delivery import NOTIFICATIONS, SHORT_SHA
from p28_report import pct
from p31_queues import COMMON, GATE_BASE
from p31_report import samples_for

POLICY = "468cb4b95bc2b4614f0bbf3eb1dbb21e5fda5995e9e22e10b70d081ea536ba10"


def aggregate(cases, samples, label):
    result = {}
    for arm in "AB":
        valid = [c for c in cases if c["timed"] and c["arm"] == arm]
        values = defaultdict(list)
        for c in valid:
            for key, rows in samples[c["pair"], arm].items():
                values[key].extend(rows)
        result[arm] = {key: dict(n=len(v), **pct(v)) for key, v in values.items() if v}
        print(label, arm, "pairs", len(valid), "sql_calls/ms/policy_ms",
              sum(c["sql_calls"] for c in valid), round(sum(c["sql_exec_ms"] for c in valid), 2),
              round(sum(c["policy_ms"] for c in valid), 2),
              sum((Counter(c["lock_waits"]) for c in valid), Counter()))
    if result["A"]:
        for key in ("policy_read", "push", "total_until_ack", "ack", "text", "badge", "request_to_state",
                    "slots_combined", "claim_slot", "second_slot", "state", "send_queue"):
            print(label, key, [tuple(row[key][p] for p in ("n", "p50", "p95", "p99")) for row in result.values()])
    return result


def main():
    lab = Path(sys.argv[1]).resolve()
    assert __debug__ and lab.parent == (HERE.parent / ".codex_tmp").resolve()
    assert lab.name.startswith("group-ab-capacity-p33") and not (lab / "pgdata/postmaster.pid").exists()
    data = json.loads((lab / "p33.json").read_bytes())
    gate = data["gate"]
    assert data["stopped"] and data["sources"]["A"] == (GATE_BASE if gate else SHORT_SHA)
    assert data["fixed"] == (POLICY if gate else GATE_BASE)
    assert data["sources"]["B"] == hashlib.sha256((lab / (COMMON if gate else NOTIFICATIONS)).read_bytes()).hexdigest()
    assert gate or data["sources"]["B"] == POLICY
    cases = data["cases"]
    assert "".join(c["arm"] for c in cases) == "ABBABAAB"
    samples = {}
    for i, case in enumerate(cases):
        assert case["pair"] == i // 2 + 1 and case["known"] == (i >= 4)
        assert case["window"]["frames"]["chat.message.updated"] == 20000
        case["timed"] = case["ok"] and cases[i ^ 1]["ok"]
        values = samples_for(case, gate, arrays=True)
        lateral = gate or case["arm"] == "B"
        assert case["policy_calls"] == 20
        for job in case["timeline"]["jobs"]:
            policy = job["attempts"][0]["push"]["policy"]
            assert policy["lateral"] == lateral and policy["binds"] == (3 if lateral else 1005)
            values["policy_read"].append(policy["ms"])
        samples[case["pair"], case["arm"]] = values
        case["stages_ms"] = {key: dict(n=len(v), **pct(v)) for key, v in values.items() if v}
        print(case["pair"], case["arm"], case["timed"], case["schedule_lag_ms"], case["policy_ms"],
              [case["window"][k]["p95"] for k in ("tick20_ms", "queue_ms", "relay_ms")])
    data["pooled_ms"] = {name: aggregate(group, samples, name) for name, group in (
        ("new", cases[:4]), ("known", cases[4:]), ("all", cases))}
    print("push", sum(c["push"] for c in cases), "measured", sum(c["peers"] * c["offered"] for c in cases))
    text = json.dumps(data, separators=(",", ":"))
    assert not any(term in text.lower() for term in ("://", "authorization", "password", "cookie", "secret", "token"))
    with (HERE / ("p33_gate.json" if gate else "p33_policy.json")).open("x", encoding="utf8") as out:
        out.write(text + "\n")


if __name__ == "__main__":
    main()
