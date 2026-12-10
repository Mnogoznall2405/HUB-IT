#!/usr/bin/env python3
"""Fetch the portal's save-artifact acknowledgement manifest onto the DS host.

The janitor's save-artifact mode consumes this file. It is written atomically and the
previous good copy is never destroyed by a failed fetch: a transport problem simply
leaves the stale manifest in place, which fails safe (older acknowledgements, never
false ones). Credentials come from /etc/onlyoffice/monitor.env - the same file the
monitoring probe uses - so no second secret needs to be provisioned.

Usage: oo_ack_manifest_fetch.py [--output /srv/onlyoffice/maintenance/artifact-acks.json]
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import tempfile
import urllib.request
from pathlib import Path

DEFAULT_OUTPUT = "/srv/onlyoffice/maintenance/artifact-acks.json"
ENV_FILE = Path("/etc/onlyoffice/monitor.env")
# The probe posts to <portal>/api/v1/onlyoffice-monitor/ingest; the manifest is a
# sibling route on the same router. Only the trailing segment may be replaced -
# splicing the full router path in again duplicates it and the fetch 404s forever.
ACKS_ROUTE_SUFFIX = "/artifact-acks"
INGEST_ROUTE_SUFFIX = "/ingest"


def load_credentials(env_file: Path = ENV_FILE) -> tuple[str, str]:
    url = ""
    token = ""
    try:
        for line in env_file.read_text(encoding="utf-8").splitlines():
            if line.startswith("OO_MONITOR_URL="):
                url = line.split("=", 1)[1].strip()
            elif line.startswith("OO_MONITOR_TOKEN="):
                token = line.split("=", 1)[1].strip()
    except OSError:
        pass
    if url.endswith(INGEST_ROUTE_SUFFIX):
        url = url[: -len(INGEST_ROUTE_SUFFIX)] + ACKS_ROUTE_SUFFIX
    return url, token


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", default=DEFAULT_OUTPUT)
    parser.add_argument("--timeout", type=float, default=75.0)
    args = parser.parse_args()

    url, token = load_credentials(ENV_FILE)
    if not url or not token:
        print("portal url/token missing in monitor.env; manifest untouched", file=sys.stderr)
        return 2

    request = urllib.request.Request(url, headers={"Authorization": f"Bearer {token}"})
    try:
        with urllib.request.urlopen(request, timeout=args.timeout) as response:
            body = response.read(16 * 1024 * 1024)
    except Exception as exc:
        # Fail safe: the stale manifest stays. Old acknowledgements can only delay
        # deletion, never enable a wrong one - the hash check is byte-exact.
        print(f"fetch failed: {str(exc)[:120]}; keeping previous manifest", file=sys.stderr)
        return 1

    try:
        payload = json.loads(body.decode("utf-8"))
        items = payload.get("items")
        if not isinstance(items, list):
            raise ValueError("manifest has no items list")
        # generated_at is what bounds the evidence lifetime at the janitor; a body
        # without it would fail closed downstream anyway, so refuse it here and keep
        # the previous good copy instead of replacing it with dead weight.
        from datetime import datetime
        stamp = payload.get("generated_at")
        if not isinstance(stamp, str) or not stamp:
            raise ValueError("manifest has no generated_at timestamp")
        datetime.fromisoformat(stamp)
    except (ValueError, UnicodeDecodeError) as exc:
        print(f"manifest malformed: {exc}; keeping previous manifest", file=sys.stderr)
        return 1

    output = Path(args.output)
    output.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(dir=str(output.parent), prefix=".acks-", suffix=".tmp")
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(body)
        os.replace(tmp_name, output)
    except OSError as exc:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        print(f"cannot write manifest: {exc}", file=sys.stderr)
        return 2
    print(f"manifest updated: {len(items)} acks")
    return 0


if __name__ == "__main__":
    sys.exit(main())
