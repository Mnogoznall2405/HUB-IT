"""Version retention policy for My Files: library-wide extended history and per-file pins.

Settings live in ``json_documents`` rows inside the caller's existing transaction — never in
global settings, whose bulk saves lose keys they do not know about. Keys are namespaced per
library / per immutable file id so purges can drop exactly what they own.
"""
from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone

from backend.appdb.models import AppJsonDocument


def library_key(library_id) -> str:
    return f"my_files.extended.{library_id}.json"


def pins_key(file_id) -> str:
    return f"my_files.pins.{file_id}.json"


def extended(session, library_id) -> bool:
    return bool(library_id and session.get(AppJsonDocument, library_key(library_id)) is not None)


def pins(session, file_id) -> set:
    doc = session.get(AppJsonDocument, pins_key(file_id))
    if doc is None:
        return set()
    ids = json.loads(doc.payload_json)["ids"]
    if not isinstance(ids, list) or not all(isinstance(key, str) for key in ids):
        raise ValueError("Invalid version pins")
    return set(ids)


def save_option(session, key, payload) -> None:
    doc = session.get(AppJsonDocument, key)
    if payload is None:
        if doc is not None:
            session.delete(doc)
        return
    if doc is None:
        doc = AppJsonDocument(file_name=key, kind="dict")
        session.add(doc)
    doc.payload_json = json.dumps(payload)
    doc.updated_at = datetime.now(timezone.utc)


def retained_ids(versions, *, keep, pinned, expanded, now) -> set:
    """Version ids to keep: the standard ``keep`` tail (ONLYOFFICE_MAX_VERSIONS), every pin,
    and — for extended-history libraries — one representative per hour within the last day
    and per day within the last 30 days."""
    selected = {v.id for v in versions[-max(1, keep):]} | pinned
    if expanded:
        hours, days = set(), set()
        for v in reversed(versions):
            at = v.created_at.replace(tzinfo=timezone.utc) if v.created_at.tzinfo is None else v.created_at.astimezone(timezone.utc)
            age = now - at
            hour = at.replace(minute=0, second=0, microsecond=0)
            if age < timedelta(days=1) and hour not in hours:
                hours.add(hour)
                selected.add(v.id)
            if age < timedelta(days=30) and at.date() not in days:
                days.add(at.date())
                selected.add(v.id)
    return selected
