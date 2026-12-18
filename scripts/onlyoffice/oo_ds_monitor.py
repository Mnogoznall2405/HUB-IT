#!/usr/bin/env python3
"""ONLYOFFICE Document Server monitoring probe.

Runs on the DS host (cron, every 10 minutes). Collects the metrics the 2026-12-09
incident proved necessary, evaluates warning/critical thresholds with per-metric
state, and pushes one payload to the HUB-IT portal intake endpoint. The portal owns
alert delivery (e-mail/in-app) and silence detection — this probe stays a dumb,
resilient collector so a monitoring failure can never affect the Document Server.

Metrics:
- disk usage + inode usage of the cache filesystem;
- cache total bytes + growth rate (bytes/hour, from the previous persisted reading);
- cache entry composition counts (conversion / save-artifact / editor base / other);
- forgotten files count + bytes (never deleted — only observed);
- conversion errors in the converter log since the previous probe;
- callback delivery errors in the docservice log since the previous probe;
- janitor health: last-run age, deletions, errors, duration (from janitor-status.json).

Thresholds are evaluated here so the payload already carries alert transitions;
the portal may re-evaluate. State is kept in a small JSON file — restarts simply
re-evaluate from scratch (fail-visible: unknown state is reported, never hidden).
"""

from __future__ import annotations

import json
import os
import re
import sys
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

DEFAULTS = {
    "cache_data_dir": "/srv/onlyoffice/lib/documentserver/App_Data/cache/files/data",
    "forgotten_dir": "/srv/onlyoffice/lib/documentserver/App_Data/cache/files/forgotten",
    "converter_log": "/srv/onlyoffice/log/documentserver/converter/out.log",
    "docservice_log": "/srv/onlyoffice/log/documentserver/docservice/out.log",
    "janitor_status": "/srv/onlyoffice/maintenance/janitor-status.json",
    "state_file": "/srv/onlyoffice/maintenance/monitor-state.json",
    "filesystem_path": "/srv/onlyoffice",
    # Portal intake: shared-secret POST. Configured in monitor.env / config json.
    "portal_ingest_url": "",
    "monitor_token": "",
    "post_timeout_sec": 15,
    # Thresholds — warning, critical.
    "disk_warn_pct": 70.0,
    "disk_crit_pct": 85.0,
    "inode_warn_pct": 70.0,
    "inode_crit_pct": 85.0,
    "cache_growth_warn_mb_per_h": 1500.0,
    "cache_growth_crit_mb_per_h": 4000.0,
    "cache_total_warn_mb": 20000.0,
    "cache_total_crit_mb": 30000.0,
    "forgotten_warn_count": 20,
    "forgotten_crit_count": 100,
    "conversion_errors_warn_per_probe": 5,
    "conversion_errors_crit_per_probe": 50,
    "callback_errors_warn_per_probe": 10,
    "callback_errors_crit_per_probe": 100,
    "janitor_stale_warn_hours": 30.0,
    "janitor_errors_warn": 1,
}

# In memory-runtime mode the converter is embedded in DocService, so conversion
# errors land in the DOCSERVICE log (stand-verified 2026-12-09); the converter log
# only has them when workers are forked. Scan both, keyed per file.
CONV_ERROR_RE = re.compile(r"error code=|ExitCode [1-9]|uncaughtException|convert.*error", re.IGNORECASE)
CALLBACK_ERROR_RE = re.compile(r"sendServerRequest.*error|callback.*error", re.IGNORECASE)


def load_config(path: str | None) -> dict:
    cfg = dict(DEFAULTS)
    for src in ("/etc/onlyoffice/monitor.json", path):
        if src:
            try:
                with open(src, encoding="utf-8") as handle:
                    cfg.update(json.load(handle))
            except (OSError, json.JSONDecodeError):
                pass
    env_file = Path("/etc/onlyoffice/monitor.env")
    if env_file.is_file():
        for line in env_file.read_text(encoding="utf-8").splitlines():
            if line.startswith("OO_MONITOR_URL="):
                cfg["portal_ingest_url"] = line.split("=", 1)[1].strip()
            elif line.startswith("OO_MONITOR_TOKEN="):
                cfg["monitor_token"] = line.split("=", 1)[1].strip()
    return cfg


def dir_stats(path: Path) -> tuple[int, int]:
    """(entries, total bytes) one level deep — cheap composition counters."""
    entries = 0
    total = 0
    try:
        for child in path.iterdir():
            if child.is_dir():
                entries += 1
                for root, _dirs, files in os.walk(child):
                    for name in files:
                        try:
                            total += (Path(root) / name).stat().st_size
                        except OSError:
                            pass
    except OSError:
        pass
    return entries, total


def composition(data_dir: Path) -> dict:
    counts = {"conversion": 0, "save_artifact": 0, "editor_base": 0, "readonly_view": 0, "other": 0}
    try:
        for name in os.listdir(data_dir):
            if name.startswith("conv_"):
                counts["conversion"] += 1
            elif "_" in name:
                base, _, suffix = name.rpartition("_")
                if suffix.isdigit() and len(base) == 40:
                    counts["save_artifact"] += 1
                else:
                    counts["other"] += 1
            elif name.startswith(("view-", "hub-preview-")):
                counts["readonly_view"] += 1
            elif len(name) == 40 and all(c in "0123456789abcdef" for c in name):
                counts["editor_base"] += 1
            else:
                counts["other"] += 1
    except OSError:
        pass
    return counts


def count_new_errors(log_path: Path, pattern: re.Pattern, state: dict, key: str) -> int:
    """Count pattern matches in the log tail appended since the previous probe."""
    try:
        size = log_path.stat().st_size
    except OSError:
        return 0
    offset_key = f"{key}_offset"
    prev = int(state.get(offset_key, -1))
    if prev < 0 or prev > size:  # first probe or rotated log — scan tail only
        prev = max(0, size - (1 << 20))
    count = 0
    try:
        with log_path.open("rb") as handle:
            handle.seek(prev)
            chunk = handle.read(size - prev)
        count = sum(1 for line in chunk.decode("utf-8", errors="replace").splitlines() if pattern.search(line))
    except OSError:
        pass
    state[offset_key] = size
    return count


def evaluate(metrics: dict, cfg: dict) -> list[dict]:
    """Produce alert transitions: [{metric, level, value, message}]."""
    alerts = []

    def check(name: str, value: float, warn: float, crit: float, unit: str, higher_bad=True):
        level = "ok"
        if higher_bad:
            if value >= crit:
                level = "critical"
            elif value >= warn:
                level = "warning"
        if level != "ok":
            alerts.append({"metric": name, "level": level, "value": round(value, 2),
                           "message": f"{name}={round(value, 2)}{unit} (warn>{warn}{unit}, crit>{crit}{unit})"})

    check("disk_usage_pct", metrics["disk"]["used_pct"], cfg["disk_warn_pct"], cfg["disk_crit_pct"], "%")
    check("inode_usage_pct", metrics["disk"]["inode_used_pct"], cfg["inode_warn_pct"], cfg["inode_crit_pct"], "%")
    check("cache_growth_mb_per_h", metrics["cache"]["growth_mb_per_h"],
          cfg["cache_growth_warn_mb_per_h"], cfg["cache_growth_crit_mb_per_h"], "MB/h")
    check("cache_total_mb", metrics["cache"]["total_mb"], cfg["cache_total_warn_mb"], cfg["cache_total_crit_mb"], "MB")
    check("forgotten_count", metrics["forgotten"]["entries"], cfg["forgotten_warn_count"], cfg["forgotten_crit_count"], "")
    check("conversion_errors", metrics["errors"]["conversion"], cfg["conversion_errors_warn_per_probe"],
          cfg["conversion_errors_crit_per_probe"], "/probe")
    check("callback_errors", metrics["errors"]["callback"], cfg["callback_errors_warn_per_probe"],
          cfg["callback_errors_crit_per_probe"], "/probe")
    janitor = metrics["janitor"]
    if not janitor.get("status_present"):
        # No status at all: the janitor either never ran or cannot write its status -
        # both mean the cache has no working cleanup. Distinct from stale.
        alerts.append({"metric": "janitor_missing", "level": "warning", "value": 0,
                       "message": "janitor status file absent - cleanup may not be running at all"})
    if janitor.get("status_present"):
        if janitor["age_hours"] > cfg["janitor_stale_warn_hours"]:
            alerts.append({"metric": "janitor_stale", "level": "warning", "value": round(janitor["age_hours"], 1),
                           "message": f"janitor last run {round(janitor['age_hours'], 1)}h ago"})
        if janitor.get("errors", 0) >= cfg["janitor_errors_warn"]:
            alerts.append({"metric": "janitor_errors", "level": "warning", "value": janitor["errors"],
                           "message": f"janitor reported {janitor['errors']} delete errors"})
    return alerts


def collect(cfg: dict, state: dict) -> dict:
    now = time.time()
    data_dir = Path(cfg["cache_data_dir"])
    forgotten_dir = Path(cfg["forgotten_dir"])

    stat = os.statvfs(cfg["filesystem_path"])
    total = stat.f_frsize * stat.f_blocks
    free = stat.f_frsize * stat.f_bavail
    inode_total = stat.f_files
    inode_free = stat.f_favail

    entries, total_bytes = dir_stats(data_dir)
    prev_bytes = float(state.get("cache_bytes", 0))
    prev_ts = float(state.get("cache_ts", 0))
    growth_mb_per_h = 0.0
    if prev_ts and now > prev_ts:
        growth_mb_per_h = max(0.0, (total_bytes - prev_bytes) / 1e6 / ((now - prev_ts) / 3600))
    state["cache_bytes"] = total_bytes
    state["cache_ts"] = now

    forgotten_entries, forgotten_bytes = dir_stats(forgotten_dir)

    # Conversion errors appear in the converter log (forked workers) or the
    # docservice log (embedded converter — the memory-runtime default). Scan both;
    # the keys are independent so scanning one file twice is safe.
    conv_errors = count_new_errors(Path(cfg["converter_log"]), CONV_ERROR_RE, state, "conv")
    conv_errors += count_new_errors(Path(cfg["docservice_log"]), CONV_ERROR_RE, state, "convds")
    callback_errors = count_new_errors(Path(cfg["docservice_log"]), CALLBACK_ERROR_RE, state, "cb")

    janitor = {"status_present": False, "age_hours": -1.0, "errors": 0, "deleted": 0, "duration_sec": 0}
    try:
        payload = json.loads(Path(cfg["janitor_status"]).read_text(encoding="utf-8"))
        finished = payload.get("finished")
        if finished:
            age = now - datetime.fromisoformat(finished).timestamp()
            janitor = {"status_present": True, "age_hours": age / 3600, "errors": int(payload.get("errors", 0)),
                       "deleted": int(payload.get("deleted", 0)), "duration_sec": float(payload.get("duration_sec", 0))}
    except (OSError, json.JSONDecodeError, ValueError):
        pass

    return {
        "probe_ts": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "host": os.uname().nodename,
        "disk": {
            "used_pct": round((total - free) / total * 100, 2) if total else 0.0,
            "free_gb": round(free / 1e9, 2),
            "inode_used_pct": round((inode_total - inode_free) / inode_total * 100, 2) if inode_total else 0.0,
        },
        "cache": {
            "entries": entries,
            "total_mb": round(total_bytes / 1e6, 1),
            "growth_mb_per_h": round(growth_mb_per_h, 1),
            "composition": composition(data_dir),
        },
        "forgotten": {"entries": forgotten_entries, "total_mb": round(forgotten_bytes / 1e6, 1)},
        "errors": {"conversion": conv_errors, "callback": callback_errors},
        "janitor": janitor,
    }


def main() -> int:
    cfg = load_config(sys.argv[1] if len(sys.argv) > 1 else None)
    state_path = Path(cfg["state_file"])
    try:
        state = json.loads(state_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        state = {}

    metrics = collect(cfg, state)
    metrics["alerts"] = evaluate(metrics, cfg)

    state_path.parent.mkdir(parents=True, exist_ok=True)
    state_path.write_text(json.dumps(state), encoding="utf-8")

    line = json.dumps(metrics, ensure_ascii=False)
    print(line[:600])

    url = cfg.get("portal_ingest_url", "")
    token = cfg.get("monitor_token", "")
    if url and token:
        request = urllib.request.Request(
            url, data=line.encode(), headers={
                "Content-Type": "application/json",
                "Authorization": f"Bearer {token}",
            })
        try:
            with urllib.request.urlopen(request, timeout=cfg["post_timeout_sec"]) as response:
                body = response.read().decode("utf-8", errors="replace")
                # HTTP 200 with stored:false means the portal dropped the payload
                # (monitoring not configured) — that is a silent-blindness failure mode.
                try:
                    ack = json.loads(body)
                except json.JSONDecodeError:
                    ack = {}
                if response.status == 200 and ack.get("stored") is False:
                    print("ingest accepted but NOT stored (portal monitoring disabled?)", file=sys.stderr)
                    return 1
                print(f"ingest ok http={response.status}")
        except Exception as exc:
            # Fail-visible but never fatal to the host: the next probe retries.
            print(f"ingest failed: {str(exc)[:120]}", file=sys.stderr)
            return 1
    else:
        print("portal ingest not configured — local evaluation only", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
