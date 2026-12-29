"""Resume only independently confirmed dependencies on the shared server.

The durable record is a lease for inspection. Only the history position and
unique input reservation admit a POST. Once reserved, even a lost ACK permits
only reads. Unconfirmed cards and ambiguous outcomes never execute here.
"""
import asyncio
import logging
import os
import re
import time

from sqlalchemy import select, update
from sqlalchemy.exc import IntegrityError

from . import background_turn, grants, handoff_store, history, work_control, work_state
from .work_channel import Channel

logger = logging.getLogger(__name__)
T = history.T
_FAILED_TURN = object()


def enabled():
    return (os.getenv("HUB_SHARED_OPENCODE_BACKGROUND") == "1"
            and os.getenv("HUB_SHARED_OPENCODE_ACTIONS") == "1")


def admit(uid, session, key, scoped_grant):
    # Only the trusted relay admits a shared prompt. History POSTs, desktop
    # local history, and receipts alone cannot request a server execution.
    try:
        claims = grants.verify_assistant_grant(scoped_grant)
        if not enabled() or not claims.shared_actions or claims.user_id != uid:
            return
        with history.app_session() as db:
            db.execute(update(T).where(*history._active_turn(uid, session, key, history._now_ms()),
                                       T.server_binding_json.is_(None))
                       .values(server_status="running", **handoff_store.binding_values(claims, session, key))
                       .execution_options(synchronize_session=False))
    except Exception as exc:
        logger.warning("assistant_handoff_not_armed reason=%s", type(exc).__name__)


def _authorize(claims):
    from .router import _load_user_for_grant
    if not enabled() or not claims.shared_actions or claims.expires_at <= time.time():
        raise grants.AssistantGrantError("background unavailable")
    return _load_user_for_grant(claims, touch=False)


def _read(uid, sid, key):
    with history.app_session() as db:
        return db.scalar(select(T).where(*history._criteria(uid, sid), T.input_id == key,
                                         T.server_binding_json.is_not(None)))


def _next(user, sid, key):
    turns = work_state.visible_turns(user, sid, None)
    if turns and turns[-1]["input_id"] == key and turns[-1]["completed_ms"] is not None:
        return turns[-1].get("resume")


def _renew(owner, claims):
    # A live observer keeps the reservation past the ordinary 15-minute
    # recovery window. A crash or revoked grant stops the short heartbeat.
    now = history._now_ms()
    until = min(claims.expires_at * 1000, now + 40_000)
    with history.app_session() as db:
        db.execute(update(T).where(
            *history._criteria(*owner[:2]), T.input_id == owner[2], T.completed_ms.is_(None),
            T.server_binding_json.is_not(None),
        ).values(next_check_ms=until, observed_until_ms=until))


def _reserve(row, claims, card, retry_archive):
    # Recheck the latest card AND reserve against exactly its original
    # position. No transaction spans live ACL checks or broker calls.
    user = _authorize(claims)
    if _next(user, row.session_id, row.input_id) != card:
        return None
    text = ("Задача создана." if card["action_type"] == "office.task.create" else "Письмо отправлено.")
    text += " HUB подтвердил успех. Продолжи только следующий запрошенный шаг исходного поручения. Не повторяй выполненное действие."
    key = "msg_hub" + card["id"].replace("-", "")
    item = history.HistoryWrite(session_id=row.session_id, input_id=key, text=text, expected_position=row.position)
    try:
        with history.app_session() as db:
            release = ({"resume_card_id": "blocked"} if retry_archive
                       else {"server_binding_json": None, "next_check_ms": None})
            changed = db.execute(update(T).where(
                *history._criteria(row.user_id, row.session_id), T.input_id == row.input_id,
                T.resume_card_id == row.resume_card_id, T.server_binding_json.is_not(None),
            ).values(**release))
            if changed.rowcount != 1:
                return None
            history._reserve(db, row.user_id, item, history._now_ms())
            db.execute(update(T).where(*history._criteria(row.user_id, row.session_id), T.input_id == key)
                       .values(server_status="running", **handoff_store.binding_values(claims, row.session_id, key)))
    except (history.HistoryConflict, IntegrityError):
        return None
    return {"id": key, "text": text, "metadata": {"displayText": text}}


def _single_creation(receipts, rows, prompt):
    # A requested output name is not an instruction to keep its intermediate
    # bytes. Require a single verified create -> edit chain in this turn.
    text = prompt.lower().replace("ё", "е")
    if len(receipts) < 2 or not re.match(
        r"^\s*(?:пожалуйста[, ]+)?(?:создай(?:те)?|сделай(?:те)?|сформируй(?:те)?|подготовь(?:те)?|create)\s+", text
    ):
        return False
    text = re.sub(r"(?:^|\s)без промежуточных (?:версий|копий|файлов)(?=$|[,.;!\s])", " ", text)
    if re.search(r"(?:^|[^\w])(?:исходни|исходн(?:ый|ую|ое)|оригинал|чернов|промежуточн|начальн(?:ый|ую|ое)|"
                 r"перв(?:ый|ую|ое) (?:файл|верси|вариант|копи)|обе|оба|(?:дв[ае]|2)\s+(?:файл|книг|документ|верс|вариант|копи)|"
                 r"несколько|отдельн|сохрани также|сохрани и |не удал|оставь|редактир|отредактир|измени|исправ|доработ|"
                 r"передел|во вложен|прикреплен|из вложен|из шаблон|на основе|input/|attached file:|original|draft|both|edit)", text):
        return False
    names = [file.name for _, _, file, _ in receipts]
    ext = names[0].rsplit(".", 1)[-1]
    if ext not in {"xlsx", "docx", "pptx"} or len({n.lower() for n in names}) != len(names):
        return False
    user = rows[-1]
    if (user.get("type") != "user" or (user.get("metadata") or {}).get("attachments")
            or user.get("attachments") or user.get("files") or "Attached file:" in str(user.get("text", ""))):
        return False
    tools = {(row.get("id"), part.get("id")): part for row in rows if row.get("type") == "assistant"
             for part in row.get("content", []) if part.get("type") == "tool" and isinstance(part.get("id"), str)}
    for i, (message, tool, file, source) in enumerate(receipts):
        part = tools.get((message, tool), {})
        args = part.get("state", {}).get("input") or {}
        if (part.get("name") != ("docs_edit_" if i else "docs_create_") + ext
                or not file.name.endswith("." + ext) or (i and source != names[i - 1])
                or (not i and (not isinstance(args, dict) or args.get("templatePath")))):
            return False
    return True


def _final_receipts(receipts, prompt, reply, rows=()):
    """Keep independent files. Suppress only proven parents of committed edits."""
    pattern = r"(?<![A-Za-z0-9_-])[A-Za-z0-9][A-Za-z0-9_-]{0,94}(?: \([1-9][0-9]?\))?\.[a-z]{3,4}(?![A-Za-z0-9_-])"
    requested = set(re.findall(pattern, prompt.lower()))
    mentioned = set(re.findall(pattern, reply.lower()))
    if not (rows and receipts and requested == {receipts[0][2].name.lower()}
            and _single_creation(receipts, rows, prompt)):
        mentioned.update(requested)
    seen, ambiguous, superseded = {}, set(), set()
    for _, _, file, source in receipts:
        if file.name in seen and seen[file.name] != file:
            ambiguous.add(file.name)
        if (source in seen and source != file.name and source.lower() not in mentioned
                and source.rsplit(".", 1)[-1] == file.name.rsplit(".", 1)[-1]):
            superseded.add(source)
        seen[file.name] = file

    unique = {}
    for message, tool, file, _ in receipts:
        if file.name in superseded and file.name not in ambiguous:
            continue
        unique.setdefault((file.sha256, file.size, file.name.rsplit(".", 1)[-1]), (message, tool, file))
    return list(unique.values())[:8]


def _verify(rows, row, latest):
    receipts = []
    result = background_turn._snapshot(rows, row.input_id, row.prompt, receipts)
    if not result or not result[0] or result[0] != row.reply_id:
        return None
    # A missing receipt may be transient. Only the matching terminal idle,
    # after checking the original input and prompt, ends observation for good.
    if any(item.get("id") == row.reply_id and item.get("type") == "idle"
           and item.get("outcome") in ("failed", "cancelled") for item in rows):
        return _FAILED_TURN
    if latest and (rows[0].get("type") != "idle" or rows[0].get("outcome") != "succeeded"):
        return None
    turn = rows[:next(i for i, item in enumerate(rows) if item.get("id") == row.input_id) + 1]
    return _final_receipts(receipts, row.prompt, result[1], turn)


async def _archive(channel, row, claims, receipts):
    from .work_files import save_result
    for message, tool, file in receipts:
        await asyncio.to_thread(_authorize, claims)
        data = await channel.export(row.session_id, message, tool, file)
        user = await asyncio.to_thread(_authorize, claims)
        if not await asyncio.to_thread(save_result, user, file.name, data, file.sha256):
            return False
    return True


def _waiting(row):
    return bool(row.resume_card_id and row.resume_card_id != "blocked")


def _archive_needed(row):
    work = history._load_work(row.work_state_json)
    return (work and work.files and not row.server_binding_json.startswith("archived:")
            and os.getenv("HUB_SHARED_OPENCODE_FILE_DAYS") in {"1", "3", "7", "10", "30"})


async def _run(layout, entry):
    uid, sid, key, claims = entry
    owner = uid, sid, key
    row = await asyncio.to_thread(_read, *owner)
    if not row:
        return
    if row.completed_ms is not None and not _waiting(row) and not _archive_needed(row):
        return await asyncio.to_thread(handoff_store.finish, *owner)

    user = await asyncio.to_thread(_authorize, claims)

    heartbeat = 0

    async def authorized():
        await asyncio.to_thread(_authorize, claims)
        return True

    async def observed():
        nonlocal heartbeat
        if history._now_ms() >= heartbeat:
            await asyncio.to_thread(_renew, owner, claims)
            heartbeat = history._now_ms() + 15_000
        await work_control.interrupt_if_requested(channel, owner)

    if row.completed_ms is not None and not _archive_needed(row) and not await asyncio.to_thread(_next, user, sid, key):
        return
    async with Channel(layout, user, claims) as channel:
        # Keep the actual helper alive until the prompt settles. A restart
        # only re-attaches to the accepted id. It never submits that prompt.
        while True:
            if row.completed_ms is None:
                await channel.wait(sid, key, authorized, observed)
                row = await asyncio.to_thread(_read, *owner)
                if not row or row.completed_ms is None:
                    return
            card = await asyncio.to_thread(_next, user, sid, key) if _waiting(row) else None
            archive = _archive_needed(row)
            if not archive and not card:
                if not _waiting(row):
                    await asyncio.to_thread(handoff_store.finish, *owner)
                return
            rows = await channel.rows(sid, key)
            receipts = await asyncio.to_thread(_verify, rows, row, bool(card))
            if receipts is _FAILED_TURN:
                return await asyncio.to_thread(handoff_store.finish, *owner)
            if receipts is None:
                return
            retry_archive = False
            if archive:
                try:
                    retry_archive = not receipts or not await _archive(channel, row, claims, receipts)
                except (grants.AssistantGrantError, EOFError):
                    raise
                except Exception:
                    retry_archive = True
                if retry_archive:
                    # Keep only the export eligible for a later poll. Its
                    # lifetime cannot exceed the original signed grant.
                    logger.warning("assistant_archive_unavailable")
                else:
                    await asyncio.to_thread(handoff_store.mark_archived, *owner)
            if not card:
                if not _waiting(row) and not retry_archive:
                    await asyncio.to_thread(handoff_store.finish, *owner)
                return
            if retry_archive:
                # A dead channel must not consume the single continuation.
                # An optional storage failure on a live channel is independent.
                fresh = await channel.rows(sid, key)
                verified = await asyncio.to_thread(_verify, fresh, row, True)
                if verified is _FAILED_TURN:
                    return await asyncio.to_thread(handoff_store.finish, *owner)
                if verified is None:
                    return
            body = await asyncio.to_thread(_reserve, row, claims, card, retry_archive)
            if body is None:
                return
            await asyncio.to_thread(_authorize, claims)
            try:
                await channel.prompt(sid, body)
            except (TimeoutError, EOFError, ValueError):
                # The worker may already be running. Preserve its last
                # channel and switch to GET-only observation of the same id.
                logger.warning("assistant_handoff_ack_unknown")
            heartbeat = 0
            key = body["id"]
            owner = uid, sid, key
            row = await asyncio.to_thread(_read, *owner)
            if not row:
                return


async def process(layout, entry):
    try:
        await asyncio.wait_for(_run(layout, entry), max(0, entry[3].expires_at - time.time()))
    except grants.AssistantGrantError:
        await asyncio.to_thread(handoff_store.finish, *entry[:3])
    except Exception as exc:
        logger.warning("assistant_handoff_interrupted reason=%s", type(exc).__name__)


async def run():
    from .shared_runtime import load_shared_config
    running = {}
    try:
        while enabled():
            try:
                layout = await asyncio.to_thread(load_shared_config)
                for key, task in list(running.items()):
                    if task.done():
                        del running[key]
                        task.result()
                if layout and len(running) < 4:
                    for entry in await asyncio.to_thread(handoff_store.due, 4 - len(running)):
                        key = entry[:2]
                        if key not in running:
                            running[key] = asyncio.create_task(process(layout, entry))
            except Exception as exc:
                logger.warning("assistant_handoff_poll_failed reason=%s", type(exc).__name__)
            await asyncio.sleep(3)
    finally:
        for task in running.values():
            task.cancel()
        await asyncio.gather(*running.values(), return_exceptions=True)
