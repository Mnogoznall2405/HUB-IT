"""Read existing task threads, without creating a chat, acknowledging it or caching file text."""
from __future__ import annotations

import json
from pathlib import Path

from sqlalchemy import select

from backend.ai_chat.tools.chat import _message_for_ai, _text_revision
from backend.ai_chat.tools.task_documents import document_page
from backend.chat.db import chat_session
from backend.chat.models import ChatMessage


def _snapshot(service, user_id, conversation_id, args):
    # Read live messages and their attachment links together. The latest-thread
    # cache can predate deletion, edits, or changes to the task participants.
    with chat_session() as session:
        chat = service._require_membership(session=session, conversation_id=conversation_id, current_user_id=user_id)
        if chat.kind != "task" or chat.task_id != args.task_id:
            raise PermissionError
        query = select(ChatMessage).where(
            ChatMessage.conversation_id == chat.id, ChatMessage.is_deleted.is_(False),
        )
        anchor_id = args.before_message_id or args.chat_message_id
        head = []
        if anchor_id:
            anchor = session.get(ChatMessage, anchor_id)
            if not anchor or anchor.conversation_id != chat.id:
                raise LookupError
            if args.chat_message_id:
                if anchor.is_deleted:
                    raise LookupError
                head.append(anchor)
            query = query.where(service._message_before_anchor_condition(anchor=anchor))
        rows = head + list(session.scalars(query.order_by(*service._message_order_desc()).limit(args.limit + 1)))
        older = len(rows) > args.limit
        messages = list(reversed(rows[:args.limit]))
        page = service._serialize_thread_messages_payload(
            session=session, conversation=chat, current_user_id=user_id, messages=messages,
            has_older=older, has_newer=bool(anchor_id),
        )
        attachments = service._list_attachments_by_message(session=session, message_ids=[m.id for m in messages])
        storage = {(mid, file.id): file.storage_name for mid, files in attachments.items() for file in files}
        return page["items"], older, storage


def discussion_page(service, user_id, conversation_id, args, vision_context=None):
    rows, older, storage = _snapshot(service, user_id, conversation_id, args)
    scope = {"task_id": args.task_id, "with_files": True, "limit": args.limit}
    if vision_context is not None:
        scope["with_images"] = True
    items = []
    # MCP wraps the tool JSON in another JSON string. Stay under 20 KiB
    # before its lossy fallback can trim items without adjusting our cursor.
    remaining = 14_000
    following = None
    # Walk back from the newest message. A single continuation covers long
    # bodies, PDF pages, other files in that message and then older messages.
    for index, row in enumerate(reversed(rows)):
        mid = row["id"]
        if row.get("is_deleted") or row["conversation_id"] != conversation_id:
            raise LookupError
        current = {**scope, "chat_message_id": mid}
        resume = mid == args.chat_message_id
        start = args.start_file_id if resume else None
        offset = args.text_offset if resume else 0
        body = row.get("body") or ""
        if offset and not start and (offset >= len(body) or args.text_revision != _text_revision(body)):
            raise LookupError
        item = _message_for_ai(row, text_offset=len(body) if start else offset)
        item["files"] = []
        encoded = json.dumps(item, ensure_ascii=False)
        cost = len(json.dumps(encoded, ensure_ascii=False).encode("utf-8"))
        if items and cost > remaining:
            following = {**scope, "before_message_id": items[-1]["id"]}
            break
        remaining -= cost
        items.append(item)
        if item["body_truncated"]:
            following = {**current, "text_offset": item["next_text_offset"], "text_revision": item["text_revision"]}
            break
        if row.get("attachments") or start:
            if not start and remaining < 11_000:
                following = {**current, "start_file_id": row["attachments"][0]["id"]}
                break

            def resolve(file):
                name = storage.get((mid, file["id"]))
                if not name or Path(name).name != name:
                    raise LookupError
                path = service._resolve_attachment_path(conversation_id=conversation_id, storage_name=name)
                if path.parent != service._attachments_root.resolve() / conversation_id or path.name != name:
                    raise LookupError
                if not path.is_file():
                    raise LookupError
                return path

            documents = document_page(row.get("attachments") or [], resolve, current, start,
                                      offset if start else 0, args.file_page if start else 1, vision_context)
            if documents is None:
                raise LookupError
            item["files"] = documents["files"]
            following = documents["next"]
            if not following and (older or index + 1 < len(rows)):
                following = {**scope, "before_message_id": mid}
            break
    else:
        if older and items:
            following = {**scope, "before_message_id": items[-1]["id"]}
    return {"items": list(reversed(items)), "count": len(items), "next": following}
