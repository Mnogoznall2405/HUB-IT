"""Finish observing an already forwarded prompt after a lost web transport.

No POST, grant renewal, consent or tool execution originates here. The broker
channel remains the original login's and cannot be adopted by another login.
"""
from __future__ import annotations

import asyncio
import base64
import json
import re
import secrets
from urllib.parse import quote

from . import history

_PROMPT = re.compile(r"/api/session/(ses_[A-Za-z0-9]{26})/prompt(?:\?.*)?")
_MAX_BYTES = 4 * 1024 * 1024


def forwarded_turn(message):
    if message.get("method") != "POST" or not (match := _PROMPT.fullmatch(message.get("path", ""))):
        return None
    try:
        body = json.loads(base64.b64decode(message["bodyBase64"], validate=True))
    except (ValueError, KeyError, TypeError, RecursionError):
        return None
    input_id = body.get("id") if isinstance(body, dict) else None
    if isinstance(input_id, str) and re.fullmatch(history.INPUT_ID_PATTERN, input_id):
        return match[1], input_id
    return None


async def _page(send, queue, instance_id, path):
    request = "bg" + secrets.token_hex(16)
    await send({"version": 1, "type": "opencode.apiRequest", "instanceId": instance_id,
                "requestId": request, "method": "GET", "path": path})
    data = bytearray()
    started = False
    while True:
        item = await queue.get()
        if not isinstance(item, dict):
            raise EOFError
        if item.get("requestId") != request:
            continue  # drain outstanding UI frames, including the original POST
        kind = item.get("type")
        if kind == "opencode.responseStart" and not started and item.get("status") == 200:
            started = True
        elif kind == "opencode.responseData" and started:
            data.extend(base64.b64decode(item["dataBase64"], validate=True))
            if len(data) > _MAX_BYTES:
                raise ValueError
        elif kind == "opencode.responseEnd" and started and not item.get("error"):
            return await asyncio.to_thread(json.loads, data), len(data)
        else:
            raise ValueError


async def _rows(send, queue, instance_id, session_id, input_id):
    rows, seen = [], set()
    budget = _MAX_BYTES
    tail = "order=desc"
    for _ in range(12):
        page, size = await _page(send, queue, instance_id, f"/api/session/{session_id}/message?limit=64&{tail}")
        budget -= size
        batch = page["data"]
        if budget < 0 or not isinstance(batch, list) or len(batch) > 64:
            raise ValueError
        rows.extend(batch)
        if not batch or any(row.get("id") == input_id for row in batch):
            break
        cursor = (page.get("cursor") or {}).get("next")
        if not isinstance(cursor, str) or not cursor or len(cursor) > 1024 or cursor in seen:
            break
        seen.add(cursor)
        tail = "cursor=" + quote(cursor, safe="")
    return rows


def _visible(row):
    if row.get("error") or _hidden(row):
        return []
    return [p["text"] for p in row.get("content", []) if p.get("type") == "text"
            and isinstance(p.get("text"), str) and p["text"] and "\x00" not in p["text"] and not _hidden(p)]


def _hidden(item):
    return any(obj.get(key) for obj in (item, item.get("metadata") or {})
               for key in ("hidden", "ignored", "synthetic", "automation"))


_DOC = re.compile(r"docs_(?:(?:create|edit)_(?:xlsx|docx|pptx|pdf)|fill_template|convert_document)")
_RECEIPT = re.compile(r"<<UNTRUSTED_tool_result nonce=([a-f0-9]{8}) source=hub_mcp>>\n([^\n]+)\n<<END_UNTRUSTED_tool_result nonce=\1>>")


_FILE = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,94}(?: \([1-9][0-9]?\))?\.(?:docx|xlsx|pptx|pdf|txt|csv|tsv)")
_DRAFT_TYPES = {
    "office.action.mail_send_draft": ("office.mail.send",),
    "office.action.mail_reply_draft": ("office.mail.reply",),
    "office.action.mail_forward_draft": ("office.mail.forward",),
    "office.action.task_create_draft": ("office.task.create",),
    "helpdesk.request_draft": ("helpdesk.request.create", "office.mail.send"),
}


def _tool_progress(row, part, steps, files, cards, receipts=None):
    # This evidence is descriptive only. No raw arguments, paths or tool
    # bodies survive. Server-side card linking is independent of this data.
    state = part.get("state")
    name = part.get("name")
    if (part.get("type") != "tool" or part.get("executed") is not False or not isinstance(state, dict)
            or state.get("status") != "completed" or not isinstance(name, str) or name == "subagent"
            or not re.fullmatch(r"[a-zA-Z0-9_.-]{1,96}", name) or _hidden(part) or _hidden(state)):
        return
    if len(steps) < 24:
        steps.append(name)
    content = state.get("content")
    if not isinstance(content, list) or len(content) != 1 or not isinstance(content[0], dict):
        return
    raw = content[0].get("text")
    if content[0].get("type") != "text" or _hidden(content[0]) or not isinstance(raw, str):
        return
    try:
        if _DOC.fullmatch(name) and (len(files) < 8 or receipts is not None):
            if (not re.fullmatch(r"msg_[A-Za-z0-9]{1,76}", row.get("id", ""))
                    or not re.fullmatch(r"[a-zA-Z0-9_.:-]{1,128}", part.get("id", ""))
                    or len(raw) > (65536 if name == "docs_edit_xlsx" else 8192)):
                return
            payload = json.loads(raw)
            artifact = payload.get("artifact", payload)
            download = artifact["download"]
            if (payload.get("valid") is True and ("artifact" not in payload or payload.get("committed") is True)
                    and artifact.get("valid") is True and artifact.get("reopenedOk") is True
                    and download.get("type") == "file" and artifact["path"] == "output/" + download["name"]):
                file = history.WorkFile(name=download["name"], size=artifact["sizeBytes"], sha256=artifact["sha256"].lower())
                if _FILE.fullmatch(file.name) and file.size <= 8 * 1024 * 1024:
                    if len(files) < 8 and file not in files:
                        files.append(file)
                    if receipts is not None:
                        # Keep the public progress cap independent of the archive:
                        # a long edit chain may reach the final copy after step 8.
                        source = None
                        args = state.get("input")
                        if (name in {"docs_edit_xlsx", "docs_edit_docx", "docs_edit_pptx", "docs_fill_template"}
                                and "artifact" in payload and isinstance(args, dict)
                                and args.get("outputPath") == artifact["path"]
                                and isinstance(args.get("path"), str) and args["path"].startswith("output/")):
                            source = args["path"][7:]
                        receipts.append((row["id"], part["id"], file, source))
        elif name.endswith("_draft") and len(cards) < 8 and len(raw) <= 65536 and (match := _RECEIPT.fullmatch(raw)):
            result = json.loads(match[2])
            tool = "hub_" + result["tool_id"].replace(".", "_")
            card = result["data"]["action_card"]
            key = card["pending_action_id"]
            if (name in (tool, "hub_" + tool) and result["ok"] is True and result["mcp_trust"]["nonce"] == match[1]
                    and card["action_type"] in _DRAFT_TYPES.get(result["tool_id"], ())
                    and card["status"] == "pending" and card["confirm_required"] is True and not card.get("dedupe_replayed")
                    and re.fullmatch(r"[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}", key) and key not in cards):
                cards.append(key)
    except (ValueError, KeyError, TypeError, AttributeError, RecursionError):
        return


def _snapshot(rows, input_id, prompt, receipts=None):
    # Same turn boundary as opencodeHistory.matchTurn. A subagent launch
    # can emit a successful idle before the parent's actual final answer.
    items = iter(reversed(rows))
    user = next((r for r in items if r.get("id") == input_id), None)
    if user is None:
        return None
    meta = user.get("metadata") or {}
    shown = meta.get("displayText", user.get("text"))
    if (user.get("type") != "user" or meta.get("automation") or not isinstance(shown, str)
            or (shown if shown.strip() else "[Вложение]") != prompt):
        raise ValueError
    pending, visible = set(), []
    steps, files, cards = [], [], []

    def work():
        return history.WorkState(steps=steps, files=files, cards=cards) if steps or files or cards else None

    boundary = False
    last = None
    for row in items:
        kind, meta = row.get("type"), row.get("metadata") or {}
        result = kind == "synthetic" and meta.get("source") == "subagent"
        if kind == "user" or meta.get("automation") or (boundary and not result):
            raise ValueError
        boundary = False
        if result:
            child = meta.get("childID")
            if child not in pending:
                raise ValueError
            if meta.get("state") in ("completed", "failed", "cancelled"):
                pending.remove(child)
        elif kind == "assistant":
            last = row
            visible.extend(_visible(row))
            for part in row.get("content", []):
                if not row.get("error") and not _hidden(row):
                    _tool_progress(row, part, steps, files, cards, receipts)
                state = part.get("state") or {}
                info = state.get("metadata") or {}
                if (part.get("type") == "tool" and part.get("name") == "subagent"
                        and part.get("executed") is False and state.get("status") == "completed"
                        and info.get("status") == "running"):
                    pending.add(info["sessionID"])
        elif kind == "idle":
            if pending and row.get("outcome") == "succeeded":
                boundary, last = True, None
                continue
            if receipts is not None and row.get("outcome") != "succeeded":
                receipts.clear()
            text = "\n".join(_visible(last)) if last and row.get("outcome") == "succeeded" else ""
            return (last if text.strip() else row)["id"], text[:history.MAX_REPLY_CHARS] if text.strip() else "", work()
    return None, "\n".join(visible)[:4096], work()


async def observe(user_id, turns, instance_id, queue, send, authorized, observed=None):
    # One outstanding read at a time, even with multiple active dialogs on a
    # single connection. A single failure never relaxes the channel's grant.
    previous, missing = {}, {}
    delay = 1
    while turns:
        for session_id, input_id in list(turns.items()):
            if not await authorized():
                return
            prompt = await asyncio.to_thread(
                history.pending_prompt, user_id, session_id, input_id, **({"server_probe": True} if observed else {}))
            if prompt is None:
                del turns[session_id]
                continue
            try:
                rows = await asyncio.wait_for(_rows(send, queue, instance_id, session_id, input_id), 8)
                snapshot = await asyncio.to_thread(_snapshot, rows, input_id, prompt)
            except (ValueError, KeyError, TypeError, AttributeError, RecursionError, asyncio.TimeoutError):
                # One unavailable or mismatched transcript must not prevent
                # independent dialogs from settling. EOF/auth/DB errors still
                # end the channel. The next GET has a fresh response filter.
                del turns[session_id]
                continue
            if snapshot is None:
                missing[session_id] = missing.get(session_id, 0) + 1
                if missing[session_id] >= 3:
                    del turns[session_id]
                continue
            reply_id, text, work = snapshot
            if observed and not reply_id:
                await observed()
            if reply_id or ((text.strip() or work) and (text, work) != previous.get(session_id)):
                if not await authorized():
                    return
                try:
                    item = history.HistoryWrite(session_id=session_id, input_id=input_id, text=text if text.strip() else "", work=work,
                                                **({"reply_id": reply_id} if reply_id else {"progress": True}))
                except ValueError:
                    del turns[session_id]
                    continue
                try:
                    await asyncio.to_thread(history.store_turn, user_id, item)
                except history.HistoryConflict:
                    # A foreground checkpoint can be newer. A final conflict
                    # means another reader already closed the reservation.
                    pass
                if reply_id:
                    del turns[session_id]
                previous[session_id] = (text, work)
        if turns:
            await asyncio.sleep(delay)
            delay = min(delay * 2, 4)
