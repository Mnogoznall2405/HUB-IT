"""Copy chat media between local data and HUBIT_STORAGE_UNC/chat without deleting files."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import stat
import sys
from collections import Counter
from pathlib import Path
from uuid import uuid4

from dotenv import load_dotenv

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "WEB-itinvent"))

from backend.chat.media_storage import smb_chat_root
from backend.services import hubit_storage

AREAS = {
    "attachments": "chat_message_attachments",
    "stickers": "chat_sticker_packs",
    "previews": "chat_attachment_previews",
}
MARKER = ".chat-media-v1"


def check_path(path: Path) -> None:
    info = path.lstat()
    if (stat.S_ISLNK(info.st_mode)
            or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT):
        raise ValueError("Unexpected link or reparse point")


def inventory(roots: dict[str, Path]) -> dict[Path, tuple[int, int]]:
    files = {}
    for area, root in roots.items():
        try:
            check_path(root)
        except FileNotFoundError:
            if area == "previews":
                continue
            raise
        if not root.is_dir():
            raise ValueError("Expected a media directory")
        for current, folders, names in os.walk(root, onerror=raise_walk_error):
            directory = Path(current)
            for name in folders:
                check_path(directory / name)
                if name.startswith(".") and name != ".variants":
                    raise ValueError("Unexpected or in-flight directory; stop writers before sealing")
            for name in names:
                file = directory / name
                check_path(file)
                rel = file.relative_to(root)
                if len(rel.parts) != 2 and not (
                    area == "attachments" and len(rel.parts) == 3 and rel.parts[1] == ".variants"
                ):
                    raise ValueError("Unexpected media layout")
                info = file.stat()
                if not stat.S_ISREG(info.st_mode) or not info.st_size or name.endswith((".tmp", ".repair", ".part")):
                    raise ValueError("Incomplete or invalid media object")
                files[Path(area) / rel] = (info.st_size, info.st_mtime_ns)
    return files


def raise_walk_error(error: OSError) -> None:
    raise error


def digest(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def publish_new(temp: Path, target: Path) -> None:
    # Windows rename fails on collision. POSIX rename would replace the destination.
    if os.name == "nt":
        temp.rename(target)
    else:
        os.link(temp, target)


def verify_or_copy(source: Path, target: Path, expected: str, apply: bool) -> bool:
    try:
        check_path(target)
    except FileNotFoundError:
        if not apply:
            raise
    else:
        if digest(target) != expected:
            raise ValueError("Conflicting destination SHA-256; no existing file was replaced")
        return False
    temp = target.with_name(f".{uuid4().hex}.tmp")
    writer = temp.open("xb")
    try:
        with writer, source.open("rb") as reader:
            for chunk in iter(lambda: reader.read(1024 * 1024), b""):
                writer.write(chunk)
            writer.flush()
            os.fsync(writer.fileno())
        if digest(temp) != expected:
            raise ValueError("Copy failed SHA-256 verification")
        publish_new(temp, target)
    finally:
        temp.unlink(missing_ok=True)
    return True


def migrate(data: Path, remote: Path, *, apply: bool, seal: bool, reverse: bool) -> dict:
    local = {area: data / folder for area, folder in AREAS.items()}
    network = {area: remote / area for area in AREAS}
    source, target = (network, local) if reverse else (local, network)
    marker = remote / MARKER
    if seal and (reverse or not apply):
        raise ValueError("Only a verified forward copy can be sealed")
    check_path(data)
    files = inventory(source)
    if not files:
        raise ValueError("Empty source; refusing to mark storage ready")
    if apply and not reverse:
        remote.mkdir(exist_ok=True)
    check_path(remote)
    if reverse:
        check_path(marker)
    if apply and not reverse and marker.exists():
        raise ValueError("Storage already sealed; use --verify, not --apply")
    counts = Counter()
    manifest = hashlib.sha256()
    parents = set()
    for area_root in target.values():
        if apply:
            area_root.mkdir(exist_ok=True)
        check_path(area_root)
    for key in sorted(files):
        area, *parts = key.parts
        original = source[area].joinpath(*parts)
        dest = target[area]
        for part in parts[:-1]:
            dest /= part
            if dest not in parents:
                if apply:
                    dest.mkdir(exist_ok=True)
                check_path(dest)
                parents.add(dest)
        sha = digest(original)
        manifest.update(f"{sha}  {key.as_posix()}\n".encode())
        copied = verify_or_copy(original, dest / parts[-1], sha, apply)
        counts["copied" if copied else "matched"] += 1
        counts[area] += 1
        counts["bytes"] += files[key][0]
    if inventory(source) != files:
        raise ValueError("Source changed during copy; rerun with writers stopped")
    summary = {**counts, "manifest_sha256": manifest.hexdigest()}
    if seal:
        if inventory(target).keys() != files.keys():
            raise ValueError("Extra destination files; inspect before switching")
        temp = remote / f".{uuid4().hex}.tmp"
        stream = temp.open("x", encoding="ascii")
        try:
            with stream:
                json.dump(summary, stream, sort_keys=True)
                stream.flush()
                os.fsync(stream.fileno())
            publish_new(temp, marker)
        finally:
            temp.unlink(missing_ok=True)
    return summary


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", type=Path, required=True)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--apply", action="store_true", help="Copy missing files, never overwrite")
    mode.add_argument("--verify", action="store_true", help="Compare every source SHA-256 to its destination")
    parser.add_argument("--seal", action="store_true", help="Mark verified storage ready; requires quiesced writers")
    parser.add_argument("--reverse", action="store_true", help="Copy from sealed network storage for rollback")
    args = parser.parse_args()
    if args.seal and (args.reverse or not args.apply):
        parser.error("--seal requires forward --apply with writers stopped")
    if not args.data_dir.is_absolute() or args.data_dir.drive.startswith("\\\\"):
        parser.error("Supply an absolute local data directory")
    data = args.data_dir
    check_path(data)
    if not args.apply and not args.verify:
        if args.reverse:
            parser.error("--reverse requires --apply or --verify")
        files = inventory({area: data / folder for area, folder in AREAS.items()})
        print(json.dumps({"dry_run": True, "bytes": sum(s for s, _ in files.values()),
                          **Counter(k.parts[0] for k in files)}))
        return
    load_dotenv(ROOT / ".env")
    remote = smb_chat_root()
    if args.apply and not args.reverse:
        files = inventory({area: data / folder for area, folder in AREAS.items()})
        hubit_storage.ensure_free_space(sum(s for s, _ in files.values()), path=remote.parent)
    print(json.dumps(migrate(data, remote, apply=args.apply, seal=args.seal, reverse=args.reverse)))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError) as error:
        # Paths may contain user-provided filenames. Never log them.
        print(str(error) if type(error) is ValueError else type(error).__name__, file=sys.stderr)
        sys.exit(1)
