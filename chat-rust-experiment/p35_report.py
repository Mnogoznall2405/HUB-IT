"""Account for individual ACK gaps without adding unrelated percentiles."""
import hashlib
import json
import sys
from collections import Counter, defaultdict
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from p28_report import pct
from p29_report import stages
from p31_queues import GATE_BASE
from p35_mentions import MENTIONS, NOTIFICATIONS, POLICY, REALTIME_SHA, USERS, sources


def elapsed(c):
    samples = stages(c, short=True)
    intervals = c["timeline"]["writer_gc"]["intervals"]
    for job in c["timeline"]["jobs"]:
        cmd = job["command"]
        path = cmd["path"]
        checkpoints = ["submitted", "worker", "persist", "commit", "persist_end", "mentions",
                       "directory", "directory_end", "mentions_end", "returned", "resumed",
                       "wait", "ready", "enqueued", "ack_at"]
        stamps = dict(path, ack_at=cmd["ack_at"])
        for left, right in zip(checkpoints, checkpoints[1:]):
            dt = stamps[right] - stamps[left]
            assert dt >= 0, (left, right, dt)
            samples[left + "_to_" + right].append(dt)
        gap = cmd["total_until_ack"] - cmd["send_received_to_db_commit"] - cmd["db_commit_to_sender_ack"]
        # The command clock starts before audit setup and executor submission.
        # Include that interval, which can itself span a full collection.
        start = cmd["ack_at"] - cmd["total_until_ack"]
        before_submit = path["submitted"] - start
        assert before_submit >= -1 and abs(cmd["ack_at"] - path["wait"] - cmd["db_commit_to_sender_ack"]) < 1
        samples["before_submit"].append(before_submit)
        samples["pre_submit_gc2_overlap"].append(sum(
            max(0, min(path["submitted"], end) - max(start, begin))
            for g, begin, end in intervals if g == 2
        ))
        samples["gap"].append(gap)
        samples["mention_total"].append(path["mentions_end"] - path["mentions"])
        samples["post_commit"].append(path["wait"] - path["commit"])
        samples["post_commit_gc2_overlap"].append(sum(
            max(0, min(path["wait"], end) - max(path["commit"], begin))
            for g, begin, end in intervals if g == 2
        ))
    return samples


def main():
    assert __debug__
    lab = Path(sys.argv[1]).resolve()
    assert lab.parent == (HERE.parent / ".codex_tmp").resolve()
    assert lab.name.startswith("group-ab-capacity-p35-") and not (lab / "pgdata/postmaster.pid").exists()
    raw = json.loads((lab / "p35.json").read_bytes())
    assert raw["stopped"] and raw["fixed"] == GATE_BASE
    for module, digest in ((NOTIFICATIONS, POLICY), (MENTIONS.with_name("realtime.py"), REALTIME_SHA)):
        assert hashlib.sha256((lab / module).read_bytes()).hexdigest() == digest
    for module, data, hashes in zip((MENTIONS, USERS), sources(), (raw["sources"], raw["sources"]["companion"])):
        assert (lab / module).read_bytes() == data["B"]
        assert all(hashlib.sha256(data[k]).hexdigest() == hashes[k] for k in "AB")
    cases = raw["cases"]
    assert "".join(c["arm"] for c in cases) == "ABBABAAB"
    grouped = {arm: defaultdict(list) for arm in "AB"}
    for i, case in enumerate(cases):
        assert case["pair"] == i // 2 + 1 and case["known"] == (i >= 4)
        assert case["window"]["frames"]["chat.message.updated"] == 20000
        case["timed"] = case["ok"] and cases[i ^ 1]["ok"]
        values = elapsed(case)
        print(case["pair"], case["arm"], case["timed"], case["schedule_lag_ms"],
              [pct(values[k])["p95"] for k in ("directory_to_directory_end", "mention_total", "gap",
                                               "total_until_ack", "ack", "text", "badge")],
              [case["window"][k]["p95"] for k in ("tick20_ms", "queue_ms", "relay_ms")])
        if case["timed"]:
            for key, series in values.items():
                grouped[case["arm"]][key].extend(series)
    assert len(grouped["A"]["text"]) == len(grouped["B"]["text"]) >= 40
    raw["pooled_ms"] = {arm: {k: dict(n=len(v), **pct(v)) for k, v in group.items() if v}
                        for arm, group in grouped.items()}
    for key in ("before_submit", "pre_submit_gc2_overlap", "submitted_to_worker", "persist_to_commit", "commit_to_persist_end",
                "directory_to_directory_end", "mention_total", "mentions_end_to_returned",
                "returned_to_resumed", "resumed_to_wait", "wait_to_ready", "ready_to_enqueued",
                "enqueued_to_ack_at", "post_commit_gc2_overlap", "post_commit", "gap", "send_queue",
                "total_until_ack", "ack", "text", "badge"):
        print(key, [raw["pooled_ms"][arm][key] for arm in "AB"])
    for arm in "AB":
        accepted = [c for c in cases if c["timed"] and c["arm"] == arm]
        print(arm, "SQL", sum(c["sql_calls"] for c in accepted), round(sum(c["sql_exec_ms"] for c in accepted), 2),
              sum((Counter(c["lock_waits"]) for c in accepted), Counter()))
    print("push", sum(c["push"] for c in cases), "measured", sum(c["peers"] * c["offered"] for c in cases))
    text = json.dumps(raw, separators=(",", ":"))
    assert not any(term in text.lower() for term in ("://", "authorization", "password", "cookie", "secret", "token"))
    with (HERE / "p35_samples.json").open("x", encoding="utf8") as out:
        out.write(text + "\n")


if __name__ == "__main__":
    main()
