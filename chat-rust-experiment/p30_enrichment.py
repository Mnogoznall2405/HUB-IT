"""One local cluster for paired, independent-author message view comparisons."""
import asyncio
import hashlib
import secrets
import shutil
import sys
import tempfile
from pathlib import Path

import psycopg

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import p17_matrix as matrix
from p26_delivery import THREAD


BASELINE = "77096c09f6996defe6a1db7c0bb56ffdb54c0f61436093ce1c8fda4fbea9c720"
ORDERS = {50: "ABBA", 200: "BAAB", 1000: "ABBABAAB"}


def main():
    kit, a = matrix.kit, matrix.a
    tmp = (kit.REPO / ".codex_tmp").resolve()
    control = (Path(sys.argv[1]) / THREAD).resolve()
    assert __debug__ and control.is_relative_to(tmp) and shutil.disk_usage(tmp).free > 3 * 1024**3
    sources = {"A": control.read_bytes(), "B": (kit.REPO / THREAD).read_bytes()}
    hashes = {arm: hashlib.sha256(src).hexdigest() for arm, src in sources.items()}
    assert hashes["A"] == BASELINE and hashes["B"] != BASELINE
    compare("p30", THREAD, sources, ORDERS)


def compare(stage, module, sources, orders, *, inspect=None, thread_control=None):
    kit, a = matrix.kit, matrix.a
    tmp = (kit.REPO / ".codex_tmp").resolve()
    assert __debug__ and stage in ("p30", "p31", "p31gate")
    hashes = {arm: hashlib.sha256(src).hexdigest() for arm, src in sources.items()}
    lab = Path(tempfile.mkdtemp(prefix=f"group-ab-capacity-{stage}-", dir=tmp))
    print(lab.name, hashes, flush=True)
    kit.copy_sources(lab)
    if thread_control is not None:
        assert stage == "p31gate"
        (lab / THREAD).write_bytes(thread_control)
    matrix.b.f.push.local_preferences(lab)
    key = secrets.token_hex(32)
    cases = []
    with kit.cluster(lab, statement_stats=True) as (url, pg):
        env = kit.setup_fixture(lab, url, key)
        if stage != "p30":
            env["CHAT_LAB_P31"] = "1"
        with psycopg.connect(**pg, dbname=kit.DB, autocommit=True) as db:
            assert Path(db.execute("SHOW data_directory").fetchone()[0]).resolve() == lab / "pgdata"
            assert db.execute("SELECT to_regclass('chat.chat_conversations') IS NOT NULL").fetchone()[0]
            db.execute("CREATE EXTENSION pg_stat_statements")
            kit.seed(db, [a.uid()], [1004])
            for size, order in orders.items():
                for index, arm in enumerate(order):
                    if shutil.disk_usage(tmp).free < 2 * 1024**3:
                        print("Stopped at disk reserve", flush=True)
                        break
                    (lab / module).write_bytes(sources[arm])
                    db.execute("""UPDATE app.sessions SET device_label='Chrome on Windows',
                        user_agent='Mozilla/5.0 (Windows NT 10.0) Chrome/132.0',ip_address='192.0.2.1',
                        idle_expires_at=now()+interval '30 minutes' WHERE user_id BETWEEN %s AND %s""",
                               (kit.FIRST, kit.FIRST + size + 3))
                    case = asyncio.run(matrix.sample(
                        lab, env, db, kit.tokens(key, size + 4), size, 20, len(cases),
                        True, independent=True, reader_probe="window", writer_probe=True, pool_probe=True,
                    ))
                    case.update(arm=arm, pair=index // 2 + 1)
                    a.dump(lab / f"run-{len(cases)}.json", case)
                    cases.append(case)
                    print(size, arm, case.get("correct"), case.get("schedule_lag_ms"),
                          case.get("percentiles", case.get("phase")), flush=True)
                if len(cases) != sum(len(seq) for n, seq in orders.items() if n <= size):
                    break
            if inspect and cases and shutil.disk_usage(tmp).free > 2 * 1024**3:
                a.dump(lab / "plans.json", inspect(db))
    assert not (lab / "pgdata/postmaster.pid").exists()
    a.dump(lab / f"{stage}.json", dict(stopped=True, sources=hashes, cases=cases))
    if len(cases) != sum(map(len, orders.values())) or not all(c["ok"] for c in cases):
        raise SystemExit(1)


if __name__ == "__main__":
    main()
