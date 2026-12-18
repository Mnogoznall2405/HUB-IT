"""Profile the history cursor predicates on an indexed, session-local table."""
import json
import secrets
import shutil
import sys
import tempfile
from pathlib import Path

import psycopg
from psycopg import sql

sys.path.insert(0, str(Path(__file__).resolve().parent))
import group_ab as kit
from main_evidence import pct


def history(conn, total):
    columns = [sql.Identifier(row[0]) for row in conn.execute(
        "SELECT column_name FROM information_schema.columns WHERE table_schema=%s "
        "AND table_name=%s ORDER BY ordinal_position", ("chat", "chat_messages"))]
    assert columns
    stats = {}
    for name, condition, order in [
        ("latest", "", "DESC"), ("before", "AND conversation_seq < %s", "DESC"),
        ("after", "AND conversation_seq > %s", "ASC"),
    ]:
        projection = sql.SQL(",").join(columns)
        query = sql.SQL("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT {} FROM pg_temp.p17_messages "
                        "WHERE conversation_id = %s {} ORDER BY conversation_seq {dir}, created_at {dir}, "
                        "id {dir} LIMIT %s").format(projection, sql.SQL(condition), dir=sql.SQL(order))
        params = ["r-0", *([total // 20] if condition else []), 51]
        times = []
        for _ in range(51):
            plan, = conn.execute(query, params).fetchone()[0]
            node = plan["Plan"]
            assert node["Actual Rows"] == 51
            times.append(plan["Execution Time"])
        stages = []
        while node:
            stages.append([node["Node Type"], node.get("Index Name"), node["Actual Rows"]])
            node = next(iter(node.get("Plans", [])), None)
        stats[name] = dict(ms=pct(times[1:]), stages=stages,
                           buffers={k: v for k, v in plan["Plan"].items() if k.startswith("Local ")})
    return stats


def main():
    assert __debug__
    lab = Path(tempfile.mkdtemp(prefix="group-ab-history-", dir=kit.REPO / ".codex_tmp"))
    kit.copy_sources(lab)
    report = {}
    print("Fixture:", lab.name, flush=True)
    with kit.cluster(lab) as (url, pg):
        kit.setup_fixture(lab, url, secrets.token_hex(32))
        with psycopg.connect(**pg, dbname=kit.DB, autocommit=True) as conn:
            assert Path(conn.execute("SHOW data_directory").fetchone()[0]).resolve() == lab / "pgdata"
            assert conn.execute("SELECT to_regclass('chat.chat_messages') IS NOT NULL").fetchone()[0]
            conn.execute("CREATE TEMP TABLE p17_messages (LIKE chat.chat_messages INCLUDING ALL)")
            report["indexes"] = conn.execute("SELECT count(*) FROM pg_index WHERE "
                                             "indrelid='pg_temp.p17_messages'::regclass").fetchone()[0]
            for start in range(0, 1_000_000, 25_000):
                if shutil.disk_usage(lab).free < 840 * 1024**2:
                    print("Stopped at disk reserve", start)
                    break
                conn.execute("""
                    INSERT INTO pg_temp.p17_messages
                        (id, conversation_id, sender_user_id, kind, body_format, body,
                         conversation_seq, client_message_id, created_at, is_deleted)
                    SELECT i::text, 'r-' || (i %% 10), 1 + (i %% 37), 'text', 'plain', repeat('abcd', 20),
                           (i / 10) + 1, i::text, now() + i * interval '1 millisecond', false
                    FROM generate_series(%s::integer, %s::integer) AS i
                """, (start, start + 24_999))
                n = start + 25_000
                if n not in (100_000, 1_000_000):
                    continue
                conn.execute("ANALYZE pg_temp.p17_messages")
                size, count = conn.execute("SELECT pg_total_relation_size('pg_temp.p17_messages'), "
                                           "count(*) FROM pg_temp.p17_messages").fetchone()
                assert count == n
                report[n] = dict(bytes=size, queries=history(conn, n))
                print(n, size, {k: v["ms"] for k, v in report[n]["queries"].items()}, flush=True)
    report["stopped"] = not (lab / "pgdata/postmaster.pid").exists()
    with (lab / "history.json").open("x") as out:
        json.dump(report, out, indent=2)
    print("Stopped", report["stopped"])


if __name__ == "__main__":
    main()
