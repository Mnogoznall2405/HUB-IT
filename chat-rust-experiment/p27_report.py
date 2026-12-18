"""Validate and export the stopped P27 split-reader comparison. No DB access."""
import json
import sys
from pathlib import Path


HERE = Path(__file__).resolve().parent


def main():
    lab = Path(sys.argv[1]).resolve()
    assert __debug__ and lab.parent == (HERE.parent / ".codex_tmp").resolve()
    assert lab.name.startswith("group-ab-capacity-p27-") and not (lab / "pgdata/postmaster.pid").exists()
    data = json.loads((lab / "p27.json").read_bytes())
    assert data["stopped"] and data["sources"]["A"] == data["sources"]["B"]
    cases = data["cases"]
    assert [c["arm"] for c in cases] == list("ABBA")
    for c in cases:
        n = c["reader_nodes"]
        assert n == (1 if c["arm"] == "A" else 2)
        assert c["ok"] and c["correct"] and c["schedule_ok"] and not c.get("log_error")
        assert c["author_gates"] == 4 and c["rate"] == c["offered"] == 20
        assert c["peers"] == c["text_clients"] == c["final_badges_and_sidebars"] == 1000
        assert c["settled_without_resend"] and c["retry_no_extra"] and c["regressing_badges"] == 0
        assert c["jobs"] == {"delivered": 24} and c["push"] == 1003 * 24
        assert c["order"]["db"] == c["order"]["reader"] == list(range(1, 25))
        assert c["order"]["same_as_unique_relay"] == 1000 and not c.get("delivery_mismatches")
        nodes = [c["reader"]] + ([c["reader2"]] if n == 2 else [])
        windows = [c["window"]] + ([c["window2"]] if n == 2 else [])
        assert all(v["queue_full_count"] == v["slow_consumer_disconnects"] == 0 for v in [c["writer"], *nodes])
        for w in windows:
            assert w["connections"] == w["end_connections"] == 1000 // n
            assert w["frames"]["chat.message.created"] == 20000 // n
            assert w["queue_ms"]["n"] == w["send_ms"]["n"] and w["relay_ms"]["n"] > 0
        c["reader_total_cpu_ms"] = round(sum(w["cpu_ms"] for w in windows), 2)
        c["reader_total_rss_mib_at_teardown"] = round(sum(v["rss_bytes"] for v in nodes) / 2**20, 1)
        c["reader_max_node_p95_ms"] = {
            key: max(w[key]["p95"] for w in windows)
            for key in ("relay_ms", "queue_ms", "tick20_ms", "send_ms")
        }
        print(c["arm"], c["wire_ack_ms"], c["percentiles"], c["reader_max_node_p95_ms"],
              c["reader_total_cpu_ms"], c["reader_total_rss_mib_at_teardown"], c["sql_calls"],
              c["sql_exec_ms"], c["wal_bytes"], c["lock_waits"], [w["frames"] for w in windows])
    for a, b in ((cases[0], cases[1]), (cases[3], cases[2])):
        print("paired % change", {key: round(100 * (b["percentiles"][key]["p95"] /
                                                   a["percentiles"][key]["p95"] - 1), 1)
                                    for key in ("ack", "text", "badge")})
    data["reader_metric"] = "Maximum per-node p95, not a pooled percentile. CPU and teardown RSS summed across reader nodes."
    text = json.dumps(data, indent=2)
    assert not any(term in text.lower() for term in ("://", "authorization", "password", "cookie", "secret", "token"))
    with (HERE / "p27_readers.json").open("x", encoding="utf8") as file:
        file.write(text + "\n")


if __name__ == "__main__":
    main()
