"""Read-only attachment checks. Never print DB rows, paths or filenames."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import stat
from collections import Counter, defaultdict
from pathlib import Path, PureWindowsPath

from dotenv import dotenv_values
from sqlalchemy import create_engine, text
from sqlalchemy.engine import make_url


AREAS = {
    "tasks": "hub_task_attachments",
    "reports": "hub_task_attachments",
    "feed": "hub_announcement_attachments",
    "comments": "hub_announcement_comment_attachments",
}
PERMANENT = sorted(set(AREAS.values()) | {
    "kb_attachments", "employee_photos", "user_avatars", "group_avatars",
    "company_structure_photos",
})
REFERENCES = """
    SELECT 'tasks', task_id, file_path, file_size, true FROM app.hub_task_attachments
    UNION ALL SELECT 'reports', task_id, file_path, file_size, coalesce(file_name, '') <> ''
        FROM app.hub_task_reports
    UNION ALL SELECT 'feed', announcement_id, file_path, file_size, true FROM app.hub_announcement_attachments
    UNION ALL SELECT 'comments', comment_id, file_path, file_size, true FROM app.hub_announcement_comment_attachments
"""


def snapshot(url: str):
    parsed = make_url(url)
    if parsed.get_backend_name() != "postgresql":
        raise ValueError("Expected PostgreSQL")
    engine = create_engine(
        parsed.set(drivername="postgresql+psycopg"),
        hide_parameters=True,
        connect_args={
            "application_name": "portal_attachment_audit", "connect_timeout": 5,
            "options": "-c default_transaction_read_only=on -c statement_timeout=15000 -c lock_timeout=750",
        },
    )
    try:
        with engine.connect() as conn:
            if conn.execute(text("SHOW transaction_read_only")).scalar_one() != "on":
                raise RuntimeError("Read-only transaction required")
            return conn.execute(text(REFERENCES)).all()
    finally:
        engine.dispose()


class UnsafeFile(ValueError):
    pass


def plain(path: Path, *, directory: bool):
    info = path.lstat()
    correct = stat.S_ISDIR if directory else stat.S_ISREG
    if not correct(info.st_mode) or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
        raise UnsafeFile()
    return info


def check_root(root: Path):
    if not root.is_absolute() or ".." in root.parts:
        raise UnsafeFile()
    for level in (*reversed(root.parents), root):
        plain(level, directory=True)


def under(root: Path, key: Path):
    for part in key.parts[:-1]:
        root = root / part
        plain(root, directory=True)
    return plain(root / key.name, directory=False)


def valid_part(part: str) -> bool:
    return bool(part and part.rstrip(" .") == part and ":" not in part
                and "\0" not in part and not PureWindowsPath(part).is_reserved())


def compare(root: Path, rows) -> dict:
    check_root(root)
    counts = defaultdict(Counter)
    missing = set()
    for area, parent, relative, size, named in rows:
        bucket = counts[area]
        if area == "reports" and not relative and not size and not named:
            bucket["without_file"] += 1
            continue
        parts = str(relative or "").replace("\\", "/").split("/")
        if (len(parts) != 3 or parts[:2] != [AREAS[area], str(parent)]
                or not all(valid_part(part) for part in parts)):
            bucket["invalid_path"] += 1
            continue
        key = Path(*parts)
        try:
            info = under(root, key)
        except FileNotFoundError:
            bucket["missing"] += 1
            missing.add(key)
        except UnsafeFile:
            bucket["invalid_file"] += 1
        else:
            bucket["ok" if info.st_size == size else "size_mismatch"] += 1
    return {"references": dict(counts), "missing_paths": len(missing)}


def digest(path: Path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").digest()


def compare_tree(source: Path, target: Path) -> Counter:
    """Compare only source files. Later uploads on the target are expected."""
    check_root(source)
    check_root(target)
    if source.samefile(target):
        raise ValueError("Identical roots")
    counts = Counter()
    pending = [source]
    while pending:
        folder = pending.pop()
        for path in folder.iterdir():
            if stat.S_ISDIR(path.lstat().st_mode):
                plain(path, directory=True)
                pending.append(path)
                continue
            original = plain(path, directory=False)
            key = path.relative_to(source)
            try:
                copy = under(target, key)
            except FileNotFoundError:
                counts["missing"] += 1
                continue
            if copy.st_size != original.st_size:
                counts["size_mismatch"] += 1
            elif digest(path) != digest(target / key):
                counts["digest_mismatch"] += 1
            else:
                counts["ok"] += 1
    return counts


def audit(env_file: Path, compare_local: bool) -> dict:
    config = dotenv_values(env_file)
    project = env_file.absolute().parent
    root = Path(config["HUB_DATA_DIR"])
    check_root(root)
    for name in set(AREAS.values()):
        plain(root / name, directory=True)
    report = compare(root, snapshot(config["APP_DATABASE_URL"]))
    if compare_local:
        report["copies"] = {
            name: compare_tree(project / "data" / name, root / name)
            for name in PERMANENT
        }
        report["copies"]["acts"] = compare_tree(
            project / "transfer_acts", Path(config["TRANSFER_ACTS_DIR"]),
        )
    return report


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--env-file", type=Path, required=True)
    parser.add_argument("--compare-local", action="store_true", help="Hash retained original files as well")
    args = parser.parse_args()
    try:
        report = audit(args.env_file, args.compare_local)
    except Exception as exc:
        print(json.dumps({"complete": False, "error": type(exc).__name__}))
        return 2
    print(json.dumps(report, sort_keys=True))
    return int(any(
        status not in {"ok", "without_file"} and count
        for group in ("references", "copies")
        for bucket in report.get(group, {}).values()
        for status, count in bucket.items()
    ))


if __name__ == "__main__":
    raise SystemExit(main())
