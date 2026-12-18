"""Isolated PostgreSQL array comparison with outbox admission timing."""
import hashlib
import shutil
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from p30_enrichment import THREAD, compare

BASE = "69a9ea8c4d906c7d7d3fdb8182dfd661383eb38721d62855183f03bb20ed03a2"
COMMON = Path("WEB-itinvent/backend/api/v1/chat/_common.py")
GATE_BASE = "2af56f69b97e8b240923b30147b01eaeae52f60632455ce39758589b3a6c300d"


def one_slot(src):
    assert hashlib.sha256(src).hexdigest() == GATE_BASE
    newline = "\r\n" if b"\r\n" in src else "\n"
    text = src.decode("utf8").replace("\r\n", "\n").replace("from concurrent.futures import ThreadPoolExecutor",
                                      "from concurrent.futures import ThreadPoolExecutor\nfrom contextlib import AsyncExitStack")
    left = text.index("    async with _after_send_high_sem():", text.index("async def _apply_delivery_state_after_send"))
    right = text.index("\n\nasync def _schedule_coalesced_inbox_meta", left)
    body = """    async with AsyncExitStack() as slot:
        await slot.enter_async_context(_after_send_high_sem())
        job = await asyncio.to_thread(
            chat_event_outbox_service.claim_delivery_state_job_for_message,
            message_id=str(message_id or ""),
        )
        if job is None:
            return False
        # Transfer the held slot to the state step; release it before relay or push.
        return await chat_event_outbox_service.process_job(
            job, delivery_slots=slot.pop_all(),
        ) == EVENT_OUTBOX_STATUS_DELIVERED
"""
    return (text[:left] + body + text[right:]).replace("\n", newline).encode("utf8")


def candidate(src):
    assert hashlib.sha256(src).hexdigest() == BASE
    text = src.decode("utf8").replace(
        "from sqlalchemy import and_, func, or_, select",
        "from sqlalchemy import Integer, and_, any_, func, literal, or_, select\n"
        "from sqlalchemy.dialects.postgresql import ARRAY",
    )
    text = text.replace("def _parse_search_moment", """def _user_filter(session, column, ids):
    if session.get_bind().dialect.name == "postgresql":
        return column == any_(literal(ids, ARRAY(Integer)))
    return column.in_(ids)


def _parse_search_moment""")
    for name, values in (("ChatMember", "[int(uid) for uid in user_ids]"),
                         ("ChatConversationUserState", "valid_member_ids"),
                         ("ChatMessageRead", "valid_member_ids")):
        old = f"{name}.user_id.in_({values})"
        assert text.count(old) == 1
        text = text.replace(old, f"_user_filter(session, {name}.user_id, {values})")
    return text.encode("utf8")


def plans(db):
    room, mid = db.execute("SELECT conversation_id, id FROM chat.chat_messages ORDER BY created_at DESC LIMIT 1").fetchone()
    ids = [uid for uid, in db.execute(
        "SELECT user_id FROM chat.chat_members WHERE conversation_id=%s AND left_at IS NULL", (room,))]
    assert len(ids) == 1004
    queries = {
        "membership": ("SELECT user_id FROM chat.chat_members WHERE conversation_id=%s AND left_at IS NULL", (room,)),
        "cursor": ("SELECT user_id,last_read_seq,last_read_at FROM chat.chat_conversation_user_state "
                   "WHERE conversation_id=%s AND last_read_at IS NOT NULL", (room,)),
        "exact": ("SELECT id,conversation_id,user_id,message_id,read_at FROM chat.chat_message_reads "
                  "WHERE conversation_id=%s AND message_id=%s", (room, mid)),
    }
    output = {}
    for name, (query, args) in queries.items():
        output[name] = {}
        for arm, predicate, params in (
            ("A", " IN (" + ",".join(["%s"] * len(ids)) + ")", (*args, *ids)),
            ("B", " = ANY(%s::integer[])", (*args, ids)),
        ):
            sql = query + " AND user_id" + predicate
            plan = db.execute("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + sql, params).fetchone()[0][0]
            root = plan["Plan"]
            output[name][arm] = {k: root[k] for k in (
                "Node Type", "Actual Rows", "Shared Hit Blocks", "Shared Read Blocks")}
            output[name][arm].update(planning=plan["Planning Time"], execution=plan["Execution Time"])
            rows = sorted(db.execute(sql, params).fetchall())
            if arm == "A":
                expected = rows
            else:
                assert rows == expected
    return output


if __name__ == "__main__":
    assert __debug__ and shutil.disk_usage(HERE).free > 2.4 * 1024**3
    baseline = (HERE.parent / ".codex_tmp/p29-backend/p30green" / THREAD).read_bytes()
    assert hashlib.sha256(baseline).hexdigest() == BASE
    if sys.argv[1:] == ["--gate"]:
        control = (HERE.parent / COMMON).read_bytes()
        compare("p31gate", COMMON, {"A": control, "B": one_slot(control)}, {1000: "ABBABAAB"},
                thread_control=baseline)
    else:
        assert not sys.argv[1:]
        compare("p31", THREAD, {"A": baseline, "B": candidate(baseline)}, {1000: "ABBABAAB"}, inspect=plans)
