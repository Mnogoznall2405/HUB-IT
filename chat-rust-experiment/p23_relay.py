"""Rejoin a synthetic PostgreSQL relay from a saved cursor without a new NOTIFY."""
import asyncio
import importlib.util
import json
import os
import secrets
import sys
import tempfile
import time
from pathlib import Path

import psycopg

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import group_ab as kit


def load(path, label):
    spec = importlib.util.spec_from_file_location("relay_" + label, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module.ChatRealtimePostgresBus


async def replay(bus_type, url, count):
    arrivals, waits, reads = [], [], []

    class Receiver:
        async def handle_distributed_event(self, event):
            seq = event["seq"]
            assert seq == len(arrivals) + 1
            assert event["_realtime_event_id"] == f"postgres:{seq}"
            arrivals.append(time.perf_counter())
            if seq == count:
                bus._stop_event.set()

    bus = bus_type(Receiver(), node_id="reader", database_url=url)
    bus._cursor = 0
    bus._publisher_lock = asyncio.Lock()
    bus._stop_event = asyncio.Event()
    assert bus._batch_size == 200 and bus._poll_sec == 0.5
    wait, fetch = bus._wait_for_notification, bus._fetch_relay_rows_sync

    async def observe_wait():
        waits.append(bus.relay_cursor)
        await wait()

    def observe_fetch(conn, cursor):
        start = time.perf_counter()
        rows = fetch(conn, cursor)
        reads.append((time.perf_counter() - start) * 1000)
        return rows

    bus._wait_for_notification = observe_wait
    bus._fetch_relay_rows_sync = observe_fetch
    start = time.perf_counter()
    try:
        await asyncio.wait_for(bus._run_listener(), timeout=12)
        assert bus.relay_cursor == len(arrivals) == count and bus.relay_caught_up
        assert bus._relay_skipped_poison_total == 0
    finally:
        await bus._close_clients()
    return dict(events=count, waits=waits, reads=len(reads), fetch_ms=round(sum(reads), 2),
                first_ms=round((arrivals[0] - start) * 1000, 2),
                last_ms=round((arrivals[-1] - start) * 1000, 2),
                gaps_ms=[round((arrivals[i] - arrivals[i-1]) * 1000, 2) for i in range(2000, count, 2000)])


def main():
    assert __debug__ and sys.flags.isolated and sys.dont_write_bytecode
    env = kit.system_env()
    os.environ.clear()
    os.environ.update(env, PYTHON_DOTENV_DISABLED="1", APP_ENV="test")
    lab = Path(tempfile.mkdtemp(prefix="group-ab-p23relay-", dir=kit.REPO / ".codex_tmp"))
    print(lab.name, flush=True)
    kit.copy_sources(lab)
    variants = {"A": load(lab.parent / "p23-control/postgres_realtime.py", "a"),
                "B": load(lab / "WEB-itinvent/backend/chat/postgres_realtime.py", "b")}
    report = dict(lab=lab.name, runs=[])
    with kit.cluster(lab) as (url, pg):
        assert pg["host"] == "127.0.0.1" and pg["port"] >= 49152
        kit.setup_fixture(lab, url, secrets.token_hex(32))
        with psycopg.connect(**pg, dbname=kit.DB, autocommit=True) as db:
            assert Path(db.execute("SHOW data_directory").fetchone()[0]).resolve() == lab / "pgdata"
            assert db.execute("SELECT count(*) FROM chat.chat_realtime_events").fetchone()[0] == 0
            previous = 0
            for count, order in [(199, "ABBA"), (4001, "ABBABAAB")]:
                db.execute("""INSERT INTO chat.chat_realtime_events(origin_node_id, payload_json, expires_at)
                    SELECT 'writer', json_build_object('conversation_id','one','seq',i,
                        'event_type','chat.message.created','body',repeat('x',256))::text,
                        now()+interval '1 hour' FROM generate_series(%s::integer,%s::integer) AS i ORDER BY i""",
                           (previous + 1, count))
                previous = count
                db.execute("ANALYZE chat.chat_realtime_events")
                if count > 2000:
                    report["plan"] = db.execute("""EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
                        SELECT id, origin_node_id, payload_json, created_at FROM chat.chat_realtime_events
                        WHERE id > %s ORDER BY id ASC LIMIT %s""", (2000, 200)).fetchone()[0][0]
                for label in order:
                    result = asyncio.run(replay(variants[label], url, count))
                    expected = [2000, 4000] if label == "A" and count > 2000 else []
                    assert result["waits"] == expected and result["reads"] == (count + 199) // 200
                    report["runs"].append(dict(label=label, **result))
                    print(label, result, flush=True)
    assert not (lab / "pgdata/postmaster.pid").exists()
    report["stopped"] = True
    (HERE / "p23_relay.json").write_text(json.dumps(report, indent=2) + "\n", encoding="ascii")


if __name__ == "__main__":
    main()
