"""Strict P34 delivery checks and paired, active-window reader diagnostics."""
import hashlib
import json
import sys
from collections import Counter, defaultdict
from pathlib import Path
from statistics import median

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from p28_report import pct
from p29_report import stages
from p31_queues import GATE_BASE
from p33_report import POLICY
from p34_reader import BASE, MODULE, NOTIFICATIONS


def reader(window):
    assert not window["timeouts"]
    assert window["frames"]["chat.message.updated"] == 20000
    assert len(window["ticks_ms"]) == window["tick20_ms"]["n"]
    return {
        "tick": window["tick20_ms"]["p95"],
        "no_full_gc": pct(window["ticks_without_full_gc_ms"])["p95"],
        "queue": window["queue_ms"]["p95"],
        "send": window["send_ms"]["p95"],
        "relay": window["relay_ms"]["p95"],
        "cpu": window["cpu_ms"],
        "fanout_max": window["fanout_per_turn"]["maximum"],
        "gc2": window["gc_ms"].get("2", {}).get("total", 0),
        "late100": sum(t > 100 for t in window["ticks_ms"]),
        "late100_no_gc": sum(t > 100 for t in window["ticks_without_full_gc_ms"]),
        "lag_ms_per_sec": round(window["tick20_ms"]["total"] * 1000 / window["wall_ms"], 1),
    }


def main():
    lab = Path(sys.argv[1]).resolve()
    assert __debug__ and lab.parent == (HERE.parent / ".codex_tmp").resolve()
    assert lab.name.startswith("group-ab-capacity-p34") and not (lab / "pgdata/postmaster.pid").exists()
    data = json.loads((lab / "p34.json").read_bytes())
    assert data["stopped"] and data["sources"]["A"] == BASE and data["fixed"] == GATE_BASE
    assert hashlib.sha256((lab / MODULE).read_bytes()).hexdigest() == data["sources"]["B"]
    assert hashlib.sha256((lab / NOTIFICATIONS).read_bytes()).hexdigest() == POLICY
    cases = data["cases"]
    assert "".join(c["arm"] for c in cases) == "ABBABAAB"
    grouped = {arm: defaultdict(list) for arm in "AB"}
    for i, c in enumerate(cases):
        assert c["pair"] == i // 2 + 1 and c["known"] == (i >= 4)
        values = stages(c, short=True)
        c["timed"] = c["ok"] and cases[i ^ 1]["ok"]
        c["receiver"] = reader(c["window"])
        print(c["pair"], c["arm"], c["timed"], c["schedule_lag_ms"], c["receiver"],
              [pct(values[k])["p95"] for k in ("ack", "text", "badge")])
        if c["timed"]:
            for key, series in values.items():
                grouped[c["arm"]][key].extend(series)
    assert len(grouped["A"]["text"]) == len(grouped["B"]["text"]) >= 40
    data["pooled_ms"] = {arm: {key: dict(n=len(v), **pct(v)) for key, v in group.items() if v}
                         for arm, group in grouped.items()}
    data["reader_medians"] = {}
    for arm in "AB":
        accepted = [c for c in cases if c["timed"] and c["arm"] == arm]
        stats = {k: round(median(c["receiver"][k] for c in accepted), 3) for k in accepted[0]["receiver"]}
        data["reader_medians"][arm] = stats
        print(arm, "medians", stats)
        print(arm, "sql", sum(c["sql_calls"] for c in accepted), round(sum(c["sql_exec_ms"] for c in accepted), 2),
              sum((Counter(c["lock_waits"]) for c in accepted), Counter()))
    for key in ("total_until_ack", "ack", "text", "badge", "send_queue", "push"):
        print(key, [data["pooled_ms"][arm][key] for arm in "AB"])
    print("verified", sum(c["peers"] * c["offered"] for c in cases), sum(c["push"] for c in cases))
    text = json.dumps(data, separators=(",", ":"))
    assert not any(term in text.lower() for term in ("://", "authorization", "password", "cookie", "secret", "token"))
    stage = lab.name.split("-")[3]
    with (HERE / f"{stage}_samples.json").open("x", encoding="utf8") as out:
        out.write(text + "\n")


if __name__ == "__main__":
    main()
