"""Compare delivery transactions including reads, mentions and a partial first delivery."""
import argparse
import json
import os
import runpy
import secrets
import sys
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

import psycopg
from sqlalchemy import URL, create_engine, event, select
from sqlalchemy.orm import Session

sys.path.insert(0, str(Path(__file__).resolve().parent))
import group_ab as kit
from main_evidence import pct


def benchmark(engine, variants, size):
    from backend.chat.models import ChatConversation, ChatConversationUserState as State, ChatMessage

    now = datetime.now(timezone.utc)
    room, mid = str(uuid4()), str(uuid4())
    users = list(range(1, size + 2))
    with Session(engine) as db, db.begin():
        db.add(ChatConversation(id=room, title="p17", kind="group", created_by_user_id=1, last_message_seq=9))
        db.flush()
        db.add(ChatMessage(id=mid, conversation_id=room, conversation_seq=7, body="text", sender_user_id=1))
        db.add_all(State(conversation_id=room, user_id=u, last_read_seq=u % 10, is_muted=u == 5)
                   for u in users[:-1])
    statements = []

    def count(*args):
        statements.append(1)

    event.listen(engine, "before_cursor_execute", count)
    timings = {name: [] for name in variants}
    calls = {name: set() for name in variants}
    try:
        for name in [*variants, *reversed(variants)] * 2:
            for i in range(27):
                statements.clear()
                started = time.perf_counter()
                with Session(engine) as db, db.begin():
                    result = variants[name](
                        session=db, conversation_id=room, message_id=mid, sender_user_id=1,
                        conversation_seq=7, member_user_ids=[*users, 1, 2], seen_at=now,
                        mentioned_user_ids=[2, 8, 2, users[-1]],
                    )
                elapsed = (time.perf_counter() - started) * 1000
                assert result == {"recipients_updated": size, "tip_seq": 9}
                if i >= 2:
                    timings[name].append(elapsed)
                    calls[name].add(len(statements))
            with Session(engine) as db:
                rows = db.scalars(select(State).where(State.conversation_id == room)).all()
                assert sorted(r.user_id for r in rows) == users
                for r in rows:
                    u = r.user_id
                    seq = 7 if u == 1 else 0 if u == users[-1] else u % 10
                    assert r.last_read_seq == seq and r.unread_count == 9 - seq
                    assert r.unread_mention_count == int(u in (2, users[-1]))
                    assert r.is_muted == (u == 5)
    finally:
        event.remove(engine, "before_cursor_execute", count)
    return {k: dict(ms=pct(v), calls=sorted(calls[k]), n=len(v)) for k, v in timings.items()}


def main():
    assert __debug__
    parser = argparse.ArgumentParser()
    parser.add_argument("--control", type=Path)
    args = parser.parse_args()
    lab = Path(tempfile.mkdtemp(prefix="group-ab-state-", dir=kit.REPO / ".codex_tmp"))
    kit.copy_sources(lab)
    sys.path.insert(0, str(lab / "WEB-itinvent"))
    os.environ.update(PYTHON_DOTENV_DISABLED="1", APP_ENV="test")
    print("Fixture:", lab.name, flush=True)
    with kit.cluster(lab) as (url, pg):
        kit.setup_fixture(lab, url, secrets.token_hex(32))
        engine = create_engine(URL.create("postgresql+psycopg"), creator=lambda: psycopg.connect(**pg, dbname=kit.DB))
        try:
            with engine.connect() as c:
                assert Path(c.exec_driver_sql("SHOW data_directory").scalar_one()).resolve() == lab / "pgdata"
                assert c.exec_driver_sql("SELECT to_regclass('chat.chat_messages') IS NOT NULL").scalar_one()
            sources = {"current": lab / "WEB-itinvent/backend/chat/chat_delivery_state.py"}
            if args.control:
                sources = {"control": args.control, **sources}
            variants = {name: runpy.run_path(str(f))["apply_message_delivery_state_after_commit"]
                        for name, f in sources.items()}
            for size in (50, 203, 1000):
                print(size, json.dumps(benchmark(engine, variants, size)), flush=True)
        finally:
            engine.dispose()
    assert not (lab / "pgdata/postmaster.pid").exists()
    print("Stopped")


if __name__ == "__main__":
    main()
