"""Compare push policy reads for new vs analyzed rooms, only in a fresh fixture."""
import json
import secrets
import shutil
import sys
import tempfile
from pathlib import Path
from time import perf_counter

import psycopg

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from p17_matrix import a, kit
from p28_report import pct

MEMBERS = "chat.chat_members"
STATES = "chat.chat_conversation_user_state"
JOIN = f"""SELECT m.user_id, s.is_muted, s.muted_until, s.is_archived FROM {MEMBERS} m
    LEFT JOIN {STATES} s ON s.conversation_id=m.conversation_id AND s.user_id=m.user_id
    WHERE m.conversation_id=%s AND m.left_at IS NULL AND m.user_id """
LOOKUP = f"""SELECT m.user_id, s.is_muted, s.muted_until, s.is_archived FROM {MEMBERS} m
    LEFT JOIN LATERAL (SELECT is_muted, muted_until, is_archived FROM {STATES} s
    WHERE s.conversation_id=m.conversation_id AND s.user_id=m.user_id LIMIT 1) s ON true
    WHERE m.conversation_id=%s AND m.left_at IS NULL AND m.user_id """
UNION = f"""SELECT user_id, true AS active, NULL AS is_muted, NULL AS muted_until, NULL AS is_archived
    FROM {MEMBERS} WHERE conversation_id=%s AND left_at IS NULL AND user_id = ANY(%s::integer[])
    UNION ALL SELECT user_id, false, is_muted, muted_until, is_archived
    FROM {STATES} WHERE conversation_id=%s AND user_id = ANY(%s::integer[])"""


def analyze(db):
    db.execute("ANALYZE chat.chat_members")
    db.execute("ANALYZE chat.chat_conversation_user_state")


def fill(db, rooms):
    for room in rooms:
        db.execute(f"""INSERT INTO {STATES}
            (conversation_id,user_id,last_read_seq,unread_count,unread_mention_count,
             is_pinned,is_muted,muted_until,is_archived,updated_at)
            SELECT %s,%s+i,0,1,0,false,i=1,CASE WHEN i=1 THEN now()+interval '1 hour' END,i=2,now()
            FROM generate_series(0,1002) i""", (room, a.FIRST))


def tree(node):
    keys = ("Node Type", "Plan Rows", "Actual Rows", "Actual Loops", "Rows Removed by Join Filter",
            "Index Name", "Shared Hit Blocks", "Shared Read Blocks")
    return [{k: node[k] for k in keys if k in node}] + [
        row for child in node.get("Plans", []) for row in tree(child)]


def measure(db, room, ids, label):
    any_ids = "= ANY(%s::integer[])"
    variants = {
        "A": (JOIN + "IN (" + ",".join(["%s"] * len(ids)) + ")", (room, *ids)),
        "B": (JOIN + any_ids, (room, ids)),
        "C": (LOOKUP + any_ids, (room, ids)),
        "D": (UNION, (room, ids, room, ids)),
    }
    rows = {}
    for arm, (sql, params) in variants.items():
        plan = db.execute("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + sql, params,
                          prepare=False).fetchone()[0][0]
        rows[arm] = dict(nodes=tree(plan["Plan"]), planning=plan["Planning Time"],
                         execution=plan["Execution Time"], samples=[])
    for arm in "ABCDDCBA" * 4:
        sql, params = variants[arm]
        start = perf_counter()
        data = db.execute(sql, params, prepare=False).fetchall()
        if arm == "D":
            policy = {uid: (mute, until, archive) for uid, active, mute, until, archive in data if not active}
            result = {uid: policy.get(uid, (None, None, None)) for uid, active, *_ in data if active}
        else:
            result = {uid: (mute, until, archive) for uid, mute, until, archive in data}
        rows[arm]["samples"].append(round((perf_counter() - start) * 1000, 3))
        if arm == "A":
            expected = result
        assert result == expected
        assert len(result) == len(ids) - 2 and a.FIRST + 3 not in result
        assert result[a.FIRST + 1][0] and result[a.FIRST + 2][2]
        assert result[a.FIRST + 1003] == (None, None, None)
    for arm, row in rows.items():
        row["ms"] = pct(row["samples"])
        print(label, arm, row["ms"], row["execution"], [(v["Node Type"], v["Plan Rows"], v["Actual Rows"],
              v["Actual Loops"], v.get("Rows Removed by Join Filter")) for v in row["nodes"]], flush=True)
    return rows


def main():
    tmp = kit.REPO / ".codex_tmp"
    assert __debug__ and shutil.disk_usage(tmp).free > 3 * 1024**3
    lab = Path(tempfile.mkdtemp(prefix="group-ab-capacity-p33plan-", dir=tmp))
    print(lab.name, flush=True)
    kit.copy_sources(lab)
    output = {}
    with kit.cluster(lab, statement_stats=True) as (url, pg):
        kit.setup_fixture(lab, url, secrets.token_hex(32))
        with psycopg.connect(**pg, dbname=kit.DB, autocommit=True) as db:
            assert Path(db.execute("SHOW data_directory").fetchone()[0]).resolve() == lab / "pgdata"
            assert db.execute("SELECT to_regclass('chat.chat_members'),to_regclass('chat.chat_conversation_user_state')").fetchone() == (MEMBERS, STATES)
            kit.seed(db, [a.uid()], [1004])
            fill(db, a.make_rooms(db, [1004] * 2))
            analyze(db)
            room, = a.make_rooms(db, [1004])
            fill(db, [room])
            db.execute(f"UPDATE {MEMBERS} SET left_at=now() WHERE conversation_id=%s AND user_id=%s",
                       (room, a.FIRST + 3))
            ids = list(range(a.FIRST, a.FIRST + 1005))
            output["new"] = measure(db, room, ids, "new")
            analyze(db)
            output["known"] = measure(db, room, ids, "known")
    assert not (lab / "pgdata/postmaster.pid").exists()
    with (HERE / "p33_plans.json").open("x", encoding="utf8") as dest:
        json.dump(output, dest, indent=2)


if __name__ == "__main__":
    main()
