"""Validate stopped writer captures; compare actual per-message samples, not averaged percentiles."""
import hashlib
import json
import math
import sys
from collections import defaultdict
from pathlib import Path


HERE = Path(__file__).resolve().parent
STORE = Path("WEB-itinvent/backend/chat/chat_thread_read_store.py")


def pct(values):
    ordered = sorted(values)
    assert ordered and all(math.isfinite(v) and v >= 0 for v in ordered)
    return {f"p{p}": round(ordered[math.ceil(p * len(ordered) / 100) - 1], 2) for p in (50, 95, 99)}


def validate(case, peers=1000):
    assert case["correct"] and not case.get("log_error")
    assert case["ok"] == case["schedule_ok"]
    assert case["schedule_lag_ms"] <= 50 if case["schedule_ok"] else case["schedule_lag_ms"] >= 50
    assert case["author_gates"] == 4 and case["offered"] == case["rate"] == 20
    assert case["peers"] == case["text_clients"] == case["final_badges_and_sidebars"] == peers
    assert case["settled_without_resend"] and case["retry_no_extra"] and not case.get("delivery_mismatches")
    assert case["regressing_badges"] == 0 and case["jobs"] == {"delivered": 24} and case["push"] == (peers + 3) * 24
    assert case["order"]["db"] == case["order"]["reader"] == list(range(1, 25))
    assert case["order"]["same_as_unique_relay"] == peers
    for role in ("writer", "reader"):
        assert case[role]["queue_full_count"] == case[role]["slow_consumer_disconnects"] == 0
    window = case["window"]
    assert window["connections"] == window["end_connections"] == peers
    assert window["frames"]["chat.message.created"] == 20 * peers
    t = case["timeline"]
    assert len(t["jobs"]) == len(t["start_ms"]) == 20
    samples = defaultdict(list)
    for key, metric in (("ack_ms", "ack"), ("last_ms", "text"), ("badge_ms", "badge")):
        assert len(t[key]) == 20 and pct(t[key]) == case["percentiles"][metric]
        samples[metric].extend(t[key])
    # A retry can enrich the same message again after delivery; use its first call.
    first = {}
    for view in sorted(t["enrichment"], key=lambda v: v["start"]):
        assert "objects" not in view
        first.setdefault(view["key"], view)
    keys = set()
    for item in t["jobs"]:
        job, = item["attempts"]
        keys.add(job["key"])
        view = first[job["key"]]
        samples["enrich"].append(view["end"] - view["start"])
        samples["enrich_cpu"].append(view["cpu_ms"])
        command = item["command"]
        for field in ("db_checkout_wait", "membership", "conversation_lock_hold", "commit",
                      "send_received_to_db_commit", "db_commit_to_sender_ack", "total_until_ack"):
            samples[field].append(command[field])
        samples["state"].append(job["state"]["end"] - job["state"]["start"])
        samples["push"].append(job["push"]["end"] - job["push"]["start"])
        samples["push_cpu"].append(job["push"]["cpu_ms"])
        samples["refresh_wait"].append(job["relayed"] - job["ready"])
        if "snapshot" in job:
            samples["views"].append(job["views"]["end"] - job["views"]["start"])
            samples["snapshot"].append(job["published"] - job["snapshot"])
            samples["relay_sum"].append(sum(end - start for _, start, end in job["relay"]))
    assert len(keys) == 20
    return samples


def capture(path, order):
    lab = Path(path).resolve()
    assert __debug__ and lab.parent == (HERE.parent / ".codex_tmp").resolve()
    assert lab.name.startswith("group-ab-capacity-p28-") and not (lab / "pgdata/postmaster.pid").exists()
    data = json.loads((lab / "p28.json").read_bytes())
    assert data["stopped"] and data["sources"]["A"] != data["sources"]["B"]
    assert data["sources"]["B"] == hashlib.sha256((HERE.parent / STORE).read_bytes()).hexdigest()
    cases = data["cases"]
    assert [case["arm"] for case in cases] == list(order)
    for i in (0, 2):
        # Preserve both runs for audit; discard the whole pair if either missed pacing.
        pair = cases[i:i+2]
        for case in pair:
            case["pair"] = order + str(1 + i // 2)
            case["timed"] = all(c["schedule_ok"] for c in pair)
    return data


def main():
    series = [capture(path, order) for path, order in zip(sys.argv[1:], ("ABBA", "BAAB"), strict=True)]
    assert series[0]["sources"] == series[1]["sources"]
    cases = [case for run in series for case in run["cases"]]
    data = dict(stopped=True, sources=series[0]["sources"], cases=cases)
    grouped = {arm: defaultdict(list) for arm in "AB"}
    for case in cases:
        arm = case["arm"]
        samples = validate(case)
        if case["timed"]:
            for name, values in samples.items():
                grouped[arm][name].extend(values)
        case["stages_ms"] = {name: pct(series) for name, series in samples.items()}
        print(case["pair"], arm, case["timed"], case["schedule_lag_ms"], "wire", case["wire_ack_ms"],
              "reader", [case["window"][k]["p95"] for k in ("tick20_ms", "queue_ms", "relay_ms")],
              "sql", case["sql_calls"], case["sql_exec_ms"], case["lock_waits"], "snapshots", len(samples["views"]))
    assert len(grouped["A"]["text"]) == len(grouped["B"]["text"]) >= 40
    data["pooled_ms"] = {arm: {name: dict(n=len(series), **pct(series)) for name, series in group.items()}
                         for arm, group in grouped.items()}
    for metric in grouped["A"]:
        a, b = [data["pooled_ms"][arm][metric] for arm in "AB"]
        print(metric, a, b, round((b["p95"] / a["p95"] - 1) * 100, 1) if a["p95"] else "-")
    text = json.dumps(data, indent=1)
    assert not any(term in text.lower() for term in ("://", "authorization", "password", "cookie", "secret", "token"))
    with (HERE / "p28_writer.json").open("x", encoding="utf8") as dest:
        dest.write(text + "\n")


if __name__ == "__main__":
    main()
