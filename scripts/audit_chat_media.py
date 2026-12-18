"""Read-only PostgreSQL vs sealed chat share audit. Never print identifiers or paths."""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import stat
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path, PureWindowsPath

from dotenv import dotenv_values
from sqlalchemy import create_engine
from sqlalchemy.engine import make_url


def _plain(info: os.stat_result, *, directory: bool) -> bool:
    expected = stat.S_ISDIR if directory else stat.S_ISREG
    return expected(info.st_mode) and not (
        getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
    )


def _check_directory(path: Path) -> None:
    if not _plain(path.lstat(), directory=True):
        raise ValueError("Expected a plain media directory")


def _snapshot(url: str):
    parsed = make_url(url)
    if parsed.get_backend_name() != "postgresql":
        raise ValueError("PostgreSQL required")
    engine = create_engine(
        parsed.set(drivername="postgresql+psycopg"),
        isolation_level="REPEATABLE READ",
        hide_parameters=True,
        connect_args={
            "application_name": "chat_media_audit",
            "connect_timeout": 5,
            "options": "-c default_transaction_read_only=on -c statement_timeout=15000 -c lock_timeout=750",
        },
    )
    try:
        with engine.connect() as conn:
            if conn.exec_driver_sql("SHOW transaction_read_only").scalar_one() != "on":
                raise RuntimeError("Read-only connection required")
            # Match the service's schema preference, including legacy public installations.
            schema = conn.exec_driver_sql(
                "SELECT CASE WHEN to_regclass('chat.chat_conversations') IS NOT NULL THEN 'chat' "
                "WHEN to_regclass('public.chat_conversations') IS NOT NULL THEN 'public' END"
            ).scalar_one()
            if schema not in {"chat", "public"}:
                raise RuntimeError("Unknown chat schema")
            attachments = conn.exec_driver_sql(
                f"SELECT a.conversation_id, a.storage_name, a.file_size, a.created_at "
                f"FROM {schema}.chat_message_attachments a "
                f"JOIN {schema}.chat_messages m ON m.id = a.message_id WHERE NOT m.is_deleted"
            ).all()
            stickers = conn.exec_driver_sql(
                f"SELECT pack_id, storage_name, file_size, created_at FROM {schema}.chat_stickers"
            ).all()
            return {"attachments": attachments, "stickers": stickers}
    finally:
        engine.dispose()


def compare(area: Path, rows, sealed_at: datetime) -> dict:
    _check_directory(area)
    groups = defaultdict(list)
    counts = {"before": Counter(), "since": Counter()}
    for folder, name, size, created_at in rows:
        bucket = counts["since" if created_at >= sealed_at else "before"]
        if (not re.fullmatch(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}", folder)
                or not name or name in {".", ".."} or PureWindowsPath(name).name != name or ":" in name):
            bucket["invalid_key"] += 1
            continue
        groups[folder].append((name, size, bucket))

    # Enumerate once per conversation/pack rather than opening every file over SMB.
    for folder, expected in groups.items():
        path = area / folder
        try:
            _check_directory(path)
        except FileNotFoundError:
            for _, _, bucket in expected:
                bucket["missing"] += 1
            continue
        names = {name for name, _, _ in expected}
        actual = {}
        with os.scandir(path) as entries:
            for entry in entries:
                if entry.name in names:
                    info = entry.stat(follow_symlinks=False)
                    actual[entry.name] = info.st_size if _plain(info, directory=False) else None
        for name, size, bucket in expected:
            if name not in actual:
                bucket["missing"] += 1
            elif actual[name] is None:
                bucket["invalid_file"] += 1
            elif actual[name] != size or size <= 0:
                bucket["size_mismatch"] += 1
            else:
                bucket["ok"] += 1
    return counts


def audit(env_file: Path) -> dict:
    config = dotenv_values(env_file)
    if (config.get("CHAT_MEDIA_STORAGE") or "").strip().lower() != "smb":
        raise ValueError("SMB is not enabled")
    base = Path(config.get("HUBIT_STORAGE_UNC") or "")
    if (os.name != "nt" or not base.drive.startswith("\\\\") or ".." in base.parts
            or base.drive.startswith(("\\\\?\\", "\\\\.\\"))):
        raise ValueError("Expected a UNC share")
    root = base / "chat"
    users = Path(config.get("MY_FILES_STORAGE_DIR") or base / "users")
    if (not users.is_absolute() or ".." in users.parts
            or root.is_relative_to(users) or users.is_relative_to(root)):
        raise ValueError("Unexpected media root")
    _check_directory(root)
    _check_directory(root / "previews")
    marker = (root / ".chat-media-v1").lstat()
    if not _plain(marker, directory=False) or not marker.st_size:
        raise ValueError("Missing cutover marker")
    sealed_at = datetime.fromtimestamp(marker.st_mtime, tz=timezone.utc)
    rows = _snapshot(config.get("CHAT_DATABASE_URL") or config["APP_DATABASE_URL"])
    report = {key: compare(root / key, values, sealed_at) for key, values in rows.items()}
    return {"sealed_at": sealed_at.isoformat(), "free_bytes": shutil.disk_usage(root).free, **report}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--env-file", required=True, type=Path)
    parser.add_argument("--since-only", action="store_true", help="Only alert for rows created after cutover")
    args = parser.parse_args()
    try:
        result = audit(args.env_file)
    except Exception as exc:
        print(json.dumps({"error": type(exc).__name__, "complete": False}))
        return 2
    print(json.dumps(result, sort_keys=True))
    periods = ("since",) if args.since_only else ("before", "since")
    return int(any(
        key != "ok" and count > 0
        for area in ("attachments", "stickers")
        for period in periods
        for key, count in result[area][period].items()
    ))


if __name__ == "__main__":
    raise SystemExit(main())
