"""Compare only recipient persistence on two fresh Python source copies, no Rust patches."""
import argparse
import secrets
import subprocess
import sys
import tempfile
from pathlib import Path

import psycopg

sys.path.insert(0, str(Path(__file__).resolve().parent))
import fast_matrix as f

RELATIVE = Path("WEB-itinvent/backend/chat/chat_delivery_state.py")


def candidate(source):
    # The same candidate can be evaluated before adoption or against the frozen control later.
    start = source.index("    existing_user_ids = set(", source.index("def apply_message_delivery_state_after_commit("))
    end = source.index("\n\ndef find_existing_client_message(", start)
    source = source[:start] + '''    state = ChatConversationUserState.__table__
    unread = int(tip_seq) - func.coalesce(state.c.last_read_seq, 0)
    counters = {"unread_count": case((unread > 0, unread), else_=0), "updated_at": seen_at}
    # UPDATE also identifies new members, without a separate read of every state row.
    targets = state.c.user_id == any_(literal(recipient_user_ids, ARRAY(Integer))) if postgres else state.c.user_id.in_(recipient_user_ids)
    existing = set(session.execute(
        update(state)
        .where(state.c.conversation_id == normalized_conversation_id, targets)
        .values(**counters)
        .returning(state.c.user_id)
    ).scalars())
    missing = [uid for uid in recipient_user_ids if uid not in existing]
    if missing:
        # A concurrent mark-read may have inserted a cursor since UPDATE. Preserve it.
        insert = insert_fn(state)
        if postgres:
            insert = insert.from_select(
                ["conversation_id", "user_id", "unread_count", "updated_at"],
                select(literal(normalized_conversation_id), func.unnest(literal(missing, ARRAY(Integer))),
                       literal(max(0, tip_seq)), literal(seen_at)),
            )
        else:
            insert = insert.values([
                dict(conversation_id=normalized_conversation_id, user_id=uid,
                     unread_count=max(0, tip_seq), updated_at=seen_at)
                for uid in missing
            ])
        session.execute(insert.on_conflict_do_update(
            index_elements=["conversation_id", "user_id"], set_=counters,
        ))
    if mentioned_user_id_set:
        session.execute(
            update(ChatConversationUserState)
            .where(
                ChatConversationUserState.conversation_id == normalized_conversation_id,
                ChatConversationUserState.user_id.in_(mentioned_user_id_set),
            )
            .values(unread_mention_count=_unread_mention_count_subquery(conversation_id=normalized_conversation_id))
        )
    return {"recipients_updated": len(recipient_user_ids), "tip_seq": tip_seq}

''' + source[end:]
    return source.replace("from sqlalchemy import and_, case, func, or_, select, update",
        "from sqlalchemy import Integer, and_, any_, case, func, literal, or_, select, update").replace(
        "from sqlalchemy.dialects.postgresql import insert", "from sqlalchemy.dialects.postgresql import ARRAY, insert")


def main():
    a, kit = f.a, f.kit
    assert __debug__
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--fanout", action="store_true")
    args = parser.parse_args()
    labs = [Path(tempfile.mkdtemp(prefix="group-ab-main-write-", dir=a.TMP)) for _ in range(2)]
    for lab in labs:
        kit.copy_sources(lab)
        f.push.local_preferences(lab)
    source = (labs[0] / RELATIVE).read_text(encoding="utf8")
    assert source == (labs[1] / RELATIVE).read_text(encoding="utf8")
    patch = kit.HERE / "local-delivery.patch"
    common = Path("WEB-itinvent/backend/api/v1/chat/_common.py")
    if "live_delivery_targets" in (labs[0] / common).read_text("utf8"):
        for lab in labs[:1 if args.fanout else 2]:
            subprocess.run([f.GIT, "apply", "--reverse", "--whitespace=nowarn", patch],
                           cwd=lab, check=True, env=dict(kit.system_env(), GIT_CEILING_DIRECTORIES=str(lab.parent)))
    elif args.fanout:
        f.patch_fixture(labs[1], patch)
    if not args.fanout:
        (labs[1] / RELATIVE).write_text(candidate(source), encoding="utf8", newline="\n")
    key = secrets.token_hex(32)
    report = dict(cases=[], driver=f.sha(Path(__file__)), harness=f.sha(Path(f.__file__)),
                  patch=f.sha(patch) if args.fanout else None, common=[f.sha(lab / common) for lab in labs],
                  sources=[f.sha(lab / RELATIVE) for lab in labs])
    print("Fixture:", labs[0], flush=True)
    with kit.cluster(labs[0], statement_stats=True) as (url, pg):
        env = kit.setup_fixture(labs[0], url, key)
        env["CHAT_LAB_RECOVER_EVENTS"] = "1"
        with psycopg.connect(**pg, dbname=kit.DB, autocommit=True) as db:
            db.execute("CREATE EXTENSION pg_stat_statements")
            kit.seed(db, [a.uid()], [204])
            creds = kit.tokens(key, 204)
            for number, arm in enumerate((0, 1, 1, 0)):
                row = {"arm": arm}
                with kit.server(labs[arm], env, "python", number) as (base, proc):
                    assert f.write_case(base, proc, None, db, creds, 8, False)["all_correct"]
                    for split in (False, True):
                        name = "separate" if split else "hot"
                        before = f.scale.sql_stats(db)
                        data = f.write_case(base, proc, None, db, creds, 200, split)
                        after = f.scale.sql_stats(db)
                        assert before[2] == after[2] and data["all_correct"]
                        data.update(sql_calls=after[0]-before[0], sql_ms=round(after[1]-before[1], 2))
                        row[name] = data
                        print(number, name, data["ack"], data["sql_calls"], data["cpu_ms"], flush=True)
                log = (labs[arm] / f"server-{number}.log").read_text("utf8", errors="replace")
                row["slot_timeouts"] = log.count("chat event outbox skipped: aux write DB slot timeout")
                row["tracebacks"] = log.count("Traceback (most recent call last)")
                report["cases"].append(row)
    assert not (labs[0] / "pgdata/postmaster.pid").exists()
    report["cluster_stopped"] = True
    a.dump(labs[0] / "delivery-ab.json", report)


if __name__ == "__main__":
    main()
