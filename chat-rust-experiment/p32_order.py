"""Compare WS publication order in a disposable single-writer PostgreSQL fixture."""
import asyncio
import hashlib
import json
import secrets
import shutil
import sys
import tempfile
from pathlib import Path

import psycopg

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import p17_matrix as matrix
from p28_report import pct, validate

CHAT = Path("WEB-itinvent/backend/chat")
CONTROL = {
    "ws_commands.py": "db064c6f7a36bf3e4507c39b818e462e75e1a15e7e166f2b5e0e8107a08a4f8b",
    "service.py": "9f883596c442dac2da77aa19d2e18ef786edd74e130a735501b9bc2aa6e4dd3a",
    "message_persistence.py": "dab49ebf83c721fd708731f757ba68c22ef40ae4928d52013ba6a7228dbbdf3d",
}


def check(case):
    size = case["peers"]
    assert not case.get("log_error")
    assert case["order"]["db"] == list(range(1, 25))
    assert case["order"]["same_as_unique_relay"] == size
    assert case["jobs"] == {"delivered": 24} and case["push"] == 24 * (size + 3)
    assert case["final_badges_and_sidebars"] == size and case["regressing_badges"] == 0
    for role in ("writer", "reader"):
        assert case[role]["slow_consumer_disconnects"] == case[role]["queue_full_count"] == 0
    if case["arm"] == "A" and (case["forced_overtake"] or not case["correct"]):
        assert not case["correct"]
        for phase in ("before_retry", "after_retry"):
            assert case["delivery_mismatches"][phase] == dict(
                missing=0, duplicate=0, unexpected=0, changed=0, reordered=size,
            )
        if case["forced_overtake"]:
            assert case["order"]["reader"].index(6) < case["order"]["reader"].index(5)
        else:
            assert not case["ok"] and case["order"]["reader"] != case["order"]["db"]
    else:
        validate(case, size)


def main():
    kit, a = matrix.kit, matrix.a
    tmp = (kit.REPO / ".codex_tmp").resolve()
    assert __debug__
    if len(sys.argv) == 3 and sys.argv[1] == "--report-load":
        lab = Path(sys.argv[2]).resolve()
        assert lab.parent == tmp and lab.name.startswith("group-ab-capacity-p32-")
        assert not (lab / "pgdata/postmaster.pid").exists()
        return export(json.loads((lab / "p32.json").read_bytes()), True)
    baseline = tmp / "p29-backend/p31array" / CHAT
    assert sys.argv[1:] in ([], ["--load"])
    load = bool(sys.argv[1:])
    assert shutil.disk_usage(tmp).free > (2400 if load else 1050) * 1024**2
    src = {"A": {f: (baseline / f).read_bytes() for f in CONTROL},
           "B": {f: (kit.REPO / CHAT / f).read_bytes() for f in (*CONTROL, "ws_publication.py")}}
    hashes = {arm: {f: hashlib.sha256(v).hexdigest() for f, v in files.items()} for arm, files in src.items()}
    assert hashes["A"] == CONTROL and all(hashes["B"][f] != CONTROL[f] for f in CONTROL)
    lab = Path(tempfile.mkdtemp(prefix="group-ab-capacity-p32-", dir=tmp))
    print(lab.name, flush=True)
    kit.copy_sources(lab)
    matrix.b.f.push.local_preferences(lab)
    key = secrets.token_hex(32)
    cases = []
    size, order = (1000, "ABBABAAB") if load else (50, "ABBA")
    with kit.cluster(lab, statement_stats=True) as (url, pg):
        env = kit.setup_fixture(lab, url, key)
        with psycopg.connect(**pg, dbname=kit.DB, autocommit=True) as db:
            assert Path(db.execute("SHOW data_directory").fetchone()[0]).resolve() == lab / "pgdata"
            assert db.execute("SELECT to_regclass('chat.chat_conversations') IS NOT NULL").fetchone()[0]
            db.execute("CREATE EXTENSION pg_stat_statements")
            kit.seed(db, [a.uid()], [size + 4])
            for index, arm in enumerate(order):
                if shutil.disk_usage(tmp).free < (2048 if load else 800) * 1024**2:
                    print("Disk reserve reached", flush=True)
                    break
                for f, content in src[arm].items():
                    (lab / CHAT / f).write_bytes(content)
                db.execute("""UPDATE app.sessions SET device_label='Chrome on Windows',
                    user_agent='Mozilla/5.0 (Windows NT 10.0) Chrome/132.0',ip_address='192.0.2.1',
                    idle_expires_at=now()+interval '30 minutes' WHERE user_id BETWEEN %s AND %s""",
                           (kit.FIRST, kit.FIRST + size + 3))
                case = asyncio.run(matrix.sample(
                    lab, env, db, kit.tokens(key, size + 4), size, 20, index, True,
                    independent=True, overtake=not load, reader_probe="window", writer_probe=True,
                ))
                case.update(arm=arm, pair=index // 2 + 1)
                cases.append(case)
                a.dump(lab / f"run-{index}.json", case)
                print(arm, case.get("correct"), case.get("schedule_lag_ms"),
                      case.get("order", {}).get("reader"), case.get("delivery_mismatches"), flush=True)
    assert not (lab / "pgdata/postmaster.pid").exists()
    result = dict(stopped=True, cases=cases, hashes=hashes)
    a.dump(lab / "p32.json", result)
    export(result, load)


def export(result, load):
    cases = result["cases"]
    size, order = (1000, "ABBABAAB") if load else (50, "ABBA")
    assert result["stopped"] and result["hashes"]["A"] == CONTROL
    assert "".join(c["arm"] for c in cases) == order
    for f, digest in result["hashes"]["B"].items():
        assert f in (*CONTROL, "ws_publication.py")
        assert hashlib.sha256((HERE.parent / CHAT / f).read_bytes()).hexdigest() == digest
    for case in cases:
        assert case["peers"] == size and case["forced_overtake"] == (not load)
        check(case)
    if load:
        for i, case in enumerate(cases):
            assert case["pair"] == cases[i ^ 1]["pair"] and case["arm"] != cases[i ^ 1]["arm"]
            case["timed"] = case["ok"] and cases[i ^ 1]["ok"]
        pooled = {}
        for arm in "AB":
            timed = [validate(c, size) for c in cases if c["timed"] and c["arm"] == arm]
            assert len(timed) >= 2
            pooled[arm] = {k: pct([v for values in timed for v in values[k]])
                           for k in ("ack", "total_until_ack", "text", "badge", "conversation_lock_hold")}
        result["pooled_ms"] = pooled
        print(pooled)
    text = json.dumps(result, separators=(",", ":"))
    assert not any(term in text.lower() for term in ("://", "authorization", "password", "cookie", "secret", "token"))
    label = "load" if load else "order"
    with (HERE / f"p32_{label}.json").open("x", encoding="utf8") as dest:
        dest.write(text + "\n")
    if load and not all(c["ok"] for c in cases):
        raise SystemExit("Strict load gate failed; retained failed controls and excluded incomplete pairs.")


if __name__ == "__main__":
    main()
