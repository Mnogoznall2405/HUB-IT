"""Compare already exported Bitrix and HUB JSONL locally. No SSH, DB or media access.

Usage: python scripts/bitrix_news_plan.py source.jsonl hub.jsonl --origin https://example.org
Source fields: integer id, title, date (ISO day), optional files. HUB fields: id,
title, published_at (ISO), author_username, status, audience_scope, has_files (bool).
Use the original site origin for stable UUIDs and the same calendar timezone in both
exports. Output contains source IDs only. Review ambiguous matches manually.
"""
import argparse
from collections import Counter, defaultdict
from datetime import date
import html
import json
from pathlib import Path
from urllib.parse import urlsplit
import uuid


def articles(path):
    with path.open(encoding="utf-8-sig") as stream:
        for line in stream:
            if line.strip():
                yield json.loads(line)


def identity(title, day):
    normalized = " ".join(html.unescape(title).casefold().split())
    if not normalized:
        raise ValueError
    return normalized, date.fromisoformat(day[:10])


def plan(source, existing, origin):
    legacy = defaultdict(list)
    known = set()
    for row in existing:
        if not row["id"] or row["id"] in known:
            raise ValueError
        known.add(row["id"])
        if (row["author_username"], row["status"], row["audience_scope"]) == ("admin", "published", "all"):
            if not isinstance(row["has_files"], bool):
                raise ValueError
            legacy[identity(row["title"], row["published_at"])].append(row["has_files"])

    items = {}
    counts = Counter()
    for row in source:
        number = row["id"]
        if type(number) is not int or number <= 0 or number in items:
            raise ValueError
        key = identity(row["title"], row["date"])
        counts[key] += 1
        items[number] = key, bool(row.get("files"))

    result = dict(new=[], check_files=[], known=[], ambiguous=[])
    for number, (key, files) in items.items():
        pid = str(uuid.uuid5(uuid.NAMESPACE_URL, f"{origin}/news/id/{number}"))
        if pid in known:
            action = "known"
        elif counts[key] > 1 or len(legacy[key]) > 1:
            action = "ambiguous"
        elif not legacy[key]:
            action = "new"
        elif files and not legacy[key][0]:
            action = "check_files"
        else:
            action = "known"
        result[action].append(number)
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("hub", type=Path)
    parser.add_argument("--origin", required=True)
    args = parser.parse_args()
    try:
        site = urlsplit(args.origin)
        if (site.scheme not in ("http", "https") or not site.hostname or site.username is not None
                or site.query or site.fragment or site.path not in ("", "/")):
            raise ValueError
        print(json.dumps(plan(articles(args.source), articles(args.hub), args.origin.rstrip("/"))))
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        parser.error("Invalid origin, unreadable export or invalid article metadata")
