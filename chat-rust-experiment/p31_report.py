"""Separate after-ACK slot waits from executor dispatch; poller claims stay separate."""
import hashlib
import json
import sys
from collections import Counter, defaultdict
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from p28_report import pct
from p29_report import stages
from p31_queues import BASE, COMMON, GATE_BASE, THREAD


def samples_for(case, gate, *, arrays=False):
    samples = stages(case, short=True)
    single = gate and case["arm"] == "B"
    binds = 10 if arrays or (not gate and case["arm"] == "B") else 3019
    first = {}
    for view in sorted(case["timeline"]["enrichment"], key=lambda v: v["start"]):
        first.setdefault(view["key"], view)
    for item in case["timeline"]["jobs"]:
        job, = item["attempts"]
        view = first[job["key"]]
        assert view["card_calls"] == 1 and view["serialize_message_calls"] == 2
        queries = view["queries"]
        assert len(queries) == 6 and sum(q["binds"] for q in queries) == binds
        samples["cursor"].append(sum(q["end"] - q["start"] for q in queries))
        samples["job_to_state"].append(job["state"]["start"] - job["start"])
        q = job.get("admission")
        if q is None:
            continue
        assert ("state_slot" not in q) == single
        samples["claim_slot"].append(q["claim_slot"] - q["claim_wait"])
        samples["claim_dispatch"].append(q["thread"] - q["claim_slot"])
        samples["claim_work"].append(q["claimed"] - q["thread"])
        samples["claim_return"].append(job["start"] - q["claimed"])
        samples["second_slot"].append(0 if single else q["state_slot"] - q["state_wait"])
        samples["state_dispatch"].append(job["state"]["start"] - q.get("state_slot", job["start"]))
        samples["slots_combined"].append(samples["claim_slot"][-1] + samples["second_slot"][-1])
        samples["request_to_state"].append(job["state"]["start"] - q["request"])
    return samples


def main():
    lab = Path(sys.argv[1]).resolve()
    gate = lab.name.startswith("group-ab-capacity-p31gate-")
    name = "p31gate" if gate else "p31"
    assert __debug__ and lab.parent == (HERE.parent / ".codex_tmp").resolve()
    assert lab.name.startswith(f"group-ab-capacity-{name}-") and not (lab / "pgdata/postmaster.pid").exists()
    data = json.loads((lab / f"{name}.json").read_bytes())
    control, module = (GATE_BASE, COMMON) if gate else (BASE, THREAD)
    source = (lab / module).read_bytes()
    assert data["stopped"] and data["sources"]["A"] == control
    assert data["sources"]["B"] == hashlib.sha256(source).hexdigest()
    if not gate:
        data["plans"] = json.loads((lab / "plans.json").read_bytes())
    cases = data["cases"]
    assert "".join(c["arm"] for c in cases) == "ABBABAAB"
    grouped = {arm: defaultdict(list) for arm in "AB"}
    for i, c in enumerate(cases):
        other = cases[i ^ 1]
        assert c["pair"] == other["pair"] and c["arm"] != other["arm"]
        c["timed"] = c["ok"] and other["ok"]
        values = samples_for(c, gate)
        c["stages_ms"] = {k: dict(n=len(v), **pct(v)) for k, v in values.items() if v}
        print(c["pair"], c["arm"], c["timed"], c["schedule_lag_ms"],
              [c["stages_ms"][k]["p95"] for k in ("enrich", "ack", "text", "badge", "slots_combined")],
              [c["window"][k]["p95"] for k in ("tick20_ms", "queue_ms", "relay_ms")])
        if c["timed"]:
            for k, v in values.items():
                grouped[c["arm"]][k].extend(v)
    assert len(grouped["A"]["text"]) == len(grouped["B"]["text"]) >= 40
    pooled = data["pooled_ms"] = {
        arm: {k: dict(n=len(v), **pct(v)) for k, v in group.items() if v}
        for arm, group in grouped.items()
    }
    for key in ("claim_slot", "claim_dispatch", "claim_work", "claim_return", "second_slot",
                "state_dispatch", "slots_combined", "request_to_state", "job_to_state", "state",
                "cursor", "enrich_cpu", "enrich", "views_read_hold", "send_queue", "total_until_ack",
                "ack", "text", "badge"):
        a, b = [pooled[arm][key] for arm in "AB"]
        print(key, a, b, round(100 * (b["p95"] / a["p95"] - 1), 1) if a["p95"] else "-")
    for arm in "AB":
        accepted = [c for c in cases if c["timed"] and c["arm"] == arm]
        print(arm, "SQL calls/ms", sum(c["sql_calls"] for c in accepted),
              round(sum(c["sql_exec_ms"] for c in accepted), 2),
              sum((Counter(c["lock_waits"]) for c in accepted), Counter()))
    print("push", sum(c["push"] for c in cases), "updated",
          sum(c["window"]["frames"]["chat.message.updated"] for c in cases))
    text = json.dumps(data, separators=(",", ":"))
    assert not any(term in text.lower() for term in ("://", "authorization", "password", "cookie", "secret", "token"))
    with (HERE / f"{name}_samples.json").open("x", encoding="utf8") as out:
        out.write(text + "\n")


if __name__ == "__main__":
    main()
