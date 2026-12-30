from __future__ import annotations

import argparse
import base64
import codecs
from collections import deque
from dataclasses import dataclass
import hashlib
import io
import json
import logging
from logging.handlers import RotatingFileHandler
import os
from pathlib import Path
import random
import re
import shutil
import socket
import subprocess
import sys
import threading
import time
import uuid
import unicodedata
from typing import Any, Dict, Iterable, Iterator, List, Optional, Set, Tuple
from urllib.parse import urlparse

import requests
import yaml

if not __package__ and not getattr(sys, "frozen", False):
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from agent_version import AGENT_VERSION, SCAN_ANALYSIS_VERSION, SCAN_OCR_PAGE_LIMIT, SCAN_TEXT_PAGE_LIMIT
from scan_agent.pdf_worker import MAX_PDF_INPUT_BYTES, PdfAnalysis, analyze_pdf

CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)

try:
    import winreg  # type: ignore
except Exception:  # pragma: no cover - non-Windows test environments
    winreg = None

try:
    from watchdog.events import FileSystemEventHandler  # type: ignore
    from watchdog.observers import Observer  # type: ignore
except Exception:
    FileSystemEventHandler = object  # type: ignore
    Observer = None  # type: ignore


DEFAULT_SERVER_BASE = "https://hubit.zsgp.ru/api/v1/scan"
DEFAULT_POLL_INTERVAL = 60
DEFAULT_POLL_JITTER = 30
DEFAULT_POLL_INTERVAL_SLOW = 300
DEFAULT_HTTP_TIMEOUT = 20
DEFAULT_MAX_FILE_SIZE_MB = 50
DEFAULT_OUTBOX_MAX_ITEMS = 5000
DEFAULT_OUTBOX_MAX_AGE_DAYS = 14
DEFAULT_OUTBOX_MAX_TOTAL_MB = 512
DEFAULT_OUTBOX_DRAIN_BATCH = 50
DEFAULT_OUTBOX_DRAIN_BATCH_SLOW = 10
DEFAULT_OUTBOX_DRAIN_INTERVAL_SEC = 10
DEFAULT_OUTBOX_DRAIN_INTERVAL_SLOW_SEC = 120
DEFAULT_SERVER_QUEUE_SLOW_THRESHOLD = 2000
DEFAULT_OUTBOX_REQUEUE_BATCH = 20
DEFAULT_OUTBOX_REQUEUE_INTERVAL_SEC = 15 * 60
DEAD_LETTER_NO_REQUEUE_REASONS = frozenset({"OUTBOX_CORRUPT", "OUTBOX_INVALID_PAYLOAD"})
# HTTP statuses where retrying the same bytes can never succeed — the server
# validated and rejected the payload itself. 404/405/501 stay retryable: they
# also appear during rolling upgrades when an endpoint briefly disappears.
PERMANENT_INGEST_HTTP_STATUSES = frozenset({400, 410, 413, 415, 422})
DEAD_LETTER_MAX_REQUEUES = 3
# The dead-letter directory used to grow without limit (hosts with 14-16k files were seen in the
# fleet). Items are pruned oldest-first once any of these limits is exceeded, in bounded batches
# so the first cleanup of an already huge directory does not become an I/O spike.
DEFAULT_DEAD_LETTER_MAX_ITEMS = 2000
DEFAULT_DEAD_LETTER_MAX_AGE_DAYS = 30
DEFAULT_DEAD_LETTER_MAX_TOTAL_MB = 128
DEAD_LETTER_PRUNE_BATCH = 500
BELOW_NORMAL_PRIORITY_CLASS = 0x00004000
ANALYSIS_VERSION = SCAN_ANALYSIS_VERSION
PDF_OCR_PAGE_LIMIT = SCAN_OCR_PAGE_LIMIT
PDF_TEXT_PAGE_LIMIT = SCAN_TEXT_PAGE_LIMIT
TEXT_CHUNK_BYTES = 1024 * 1024
TEXT_CHUNK_OVERLAP = 1024
STATE_RETENTION_DAYS = 90
MAX_HASH_ENTRIES = 120_000

USER_SUBDIRS = ("Desktop", "Documents", "Downloads")
IGNORED_USER_DIRS = {
    "all users",
    "default",
    "default user",
    "public",
    "defaultappspool",
}

TEXT_EXTENSIONS = {
    ".txt",
    ".csv",
    ".log",
    ".json",
    ".xml",
    ".ini",
    ".conf",
    ".md",
    ".rtf",
}

IMAGE_EXTENSIONS = {".jpg", ".jpeg", ".png", ".tif", ".tiff", ".bmp", ".webp"}
OFFICE_EXTENSIONS = {
    ".doc", ".docx", ".odt",
    ".xls", ".xlsx", ".ods",
    ".ppt", ".pptx", ".odp",
}
SUPPORTED_SCAN_EXTENSIONS = frozenset({".pdf", *TEXT_EXTENSIONS, *IMAGE_EXTENSIONS, *OFFICE_EXTENSIONS})

PROGRAM_DATA = Path(os.environ.get("ProgramData", r"C:\ProgramData")) / "HUB-IT" / "ScanAgent"
LEGACY_PROGRAM_DATA = Path(os.environ.get("ProgramData", r"C:\ProgramData")) / "IT-Invent" / "ScanAgent"
# Stage self-update MSI outside ScanAgent: upgrade uninstall of older builds recursively
# deletes ProgramData\\...\\ScanAgent (including updates\\) and would remove the
# msiexec source mid-install (Error 1316 / 1603).
SELF_UPDATE_STAGING_DIR = (
    Path(os.environ.get("ProgramData", r"C:\ProgramData")) / "HUB-IT" / "AgentUpgrade" / "package"
)
SELF_UPDATE_MARKER_PATH = SELF_UPDATE_STAGING_DIR.parent / "pending_update.json"
# install_package: third-party software rolled out by the server (HUB Desktop and similar).
INSTALL_STAGING_DIR = Path(os.environ.get("ProgramData", r"C:\ProgramData")) / "HUB-IT" / "AgentInstall"
INSTALL_SUCCESS_EXIT_CODES = frozenset({0, 1641, 3010})  # OK / reboot initiated / reboot required
INSTALL_TIMEOUT_SEC = 30 * 60
DOWNLOAD_ATTEMPTS = 10
INSTALL_PACKAGE_ID_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}$")
LEGACY_PROGRAM_DATA_ROOT = Path(os.environ.get("ProgramData", r"C:\ProgramData")) / "IT-Invent"
TEMP_DIR = Path(os.environ.get("TEMP", r"C:\Windows\Temp"))

LOG_FILE = "scan_agent.log"
STATE_FILE = "scan_agent_state.json"
OUTBOX_DIR = "outbox"
OUTBOX_PENDING_DIR = "pending"
OUTBOX_DEAD_DIR = "dead_letter"
STATUS_FILE = "scan_agent_status.json"
STATUS_UPDATE_INTERVAL_SEC = 30
ENV_FILE_NAME = ".env"
UPDATE_VERIFY_TIMEOUT_SEC = 45 * 60
UPDATE_POST_EXIT_GRACE_SEC = 180
OUTBOX_STALE_AGE_SEC = 30 * 60
LOW_DISK_FREE_GB = 5.0
MSI_SUCCESS_EXIT_CODES = frozenset({0, 3010, 1641})


def _setup_paths() -> Tuple[Path, Path, Path, Path, Path]:
    root = PROGRAM_DATA
    try:
        root.mkdir(parents=True, exist_ok=True)
    except Exception:
        root = TEMP_DIR
        root.mkdir(parents=True, exist_ok=True)
    outbox_root = root / OUTBOX_DIR
    pending_dir = outbox_root / OUTBOX_PENDING_DIR
    dead_dir = outbox_root / OUTBOX_DEAD_DIR
    pending_dir.mkdir(parents=True, exist_ok=True)
    dead_dir.mkdir(parents=True, exist_ok=True)
    return root / LOG_FILE, root / STATE_FILE, pending_dir, dead_dir, root / STATUS_FILE


LOG_PATH, STATE_PATH, OUTBOX_PENDING_PATH, OUTBOX_DEAD_PATH, STATUS_PATH = _setup_paths()


def _strip_env_value(raw: str) -> str:
    value = str(raw or "").strip()
    if len(value) >= 2 and ((value.startswith('"') and value.endswith('"')) or (value.startswith("'") and value.endswith("'"))):
        return value[1:-1]
    return value


def _read_env_text(path: Path) -> str:
    for enc in ("utf-8-sig", "utf-8", "cp1251"):
        try:
            return path.read_text(encoding=enc)
        except Exception:
            continue
    return ""


def bootstrap_env_from_files() -> List[str]:
    loaded: List[str] = []
    seen = set()
    candidates: List[Path] = []
    explicit = str(os.getenv("SCAN_AGENT_ENV_FILE", "")).strip()
    if explicit:
        candidates.append(Path(explicit))
    current = Path(__file__).resolve()
    candidates.append(current.parent / ENV_FILE_NAME)
    for parent in list(current.parents)[:4]:
        candidates.append(parent / ENV_FILE_NAME)
    candidates.append(Path.cwd() / ENV_FILE_NAME)
    candidates.append(PROGRAM_DATA.parent / "Agent" / ENV_FILE_NAME)
    candidates.append(LEGACY_PROGRAM_DATA.parent / "Agent" / ENV_FILE_NAME)
    candidates.append(PROGRAM_DATA.parent / ENV_FILE_NAME)
    candidates.append(LEGACY_PROGRAM_DATA.parent / ENV_FILE_NAME)

    for raw_path in candidates:
        try:
            path = raw_path.expanduser().resolve()
        except Exception:
            path = raw_path
        key = str(path).lower()
        if key in seen:
            continue
        seen.add(key)
        if not path.exists() or not path.is_file():
            continue
        text = _read_env_text(path)
        if not text:
            continue
        count = 0
        for line in text.splitlines():
            row = line.strip()
            if not row or row.startswith("#") or "=" not in row:
                continue
            k, v = row.split("=", 1)
            k = k.strip()
            if not k or k in os.environ:
                continue
            os.environ[k] = _strip_env_value(v)
            count += 1
        if count > 0:
            loaded.append(f"{path} ({count})")
    return loaded


def setup_logging() -> None:
    """Configure scan agent file logging.

    When embedded as inventory sidecar, root logging is already configured by
    agent.py — ``basicConfig`` becomes a no-op, so we still attach our own
    RotatingFileHandler to ``LOG_PATH`` if it is missing.
    """
    LOG_PATH.parent.mkdir(parents=True, exist_ok=True)
    formatter = logging.Formatter(
        "%(asctime)s [%(levelname)s] %(message)s",
        datefmt="%Y-%m-%d %H:%M:%S",
    )
    file_handler = RotatingFileHandler(
        LOG_PATH, maxBytes=8 * 1024 * 1024, backupCount=3, encoding="utf-8"
    )
    file_handler.setFormatter(formatter)

    root = logging.getLogger()
    target = str(LOG_PATH.resolve()).lower()
    already = False
    for handler in list(root.handlers):
        base = getattr(handler, "baseFilename", None)
        if base and str(Path(base).resolve()).lower() == target:
            already = True
            break
    if not already:
        # basicConfig only applies when no handlers exist yet (standalone scan agent).
        if not root.handlers:
            handlers: List[logging.Handler] = [file_handler]
            if hasattr(sys.stdout, "isatty") and sys.stdout.isatty():
                stream = logging.StreamHandler()
                stream.setFormatter(formatter)
                handlers.append(stream)
            logging.basicConfig(level=logging.INFO, handlers=handlers)
        else:
            root.addHandler(file_handler)
            if root.level > logging.INFO or root.level == logging.NOTSET:
                root.setLevel(logging.INFO)


def _to_int(value: Any, default: int) -> int:
    try:
        return int(value)
    except Exception:
        return default


def _to_bool(value: Any, default: bool = False) -> bool:
    text = str(value or "").strip().lower()
    if not text:
        return default
    return text in {"1", "true", "yes", "on"}


def _atomic_write_text(path: Path, content: str, encoding: str = "utf-8") -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temp_path = path.with_name(f"{path.name}.tmp.{uuid.uuid4().hex}")
    temp_path.write_text(content, encoding=encoding)
    os.replace(str(temp_path), str(path))


def _read_json_file(path: Path) -> Optional[Dict[str, Any]]:
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return None
    return data if isinstance(data, dict) else None


_UPDATE_MARKER_LOCK = threading.RLock()


def _write_update_marker(marker: Dict[str, Any]) -> None:
    with _UPDATE_MARKER_LOCK:
        _atomic_write_text(SELF_UPDATE_MARKER_PATH, json.dumps(marker, ensure_ascii=False), encoding="utf-8")


def _disputed_update_path(task_id: str) -> Path:
    key = hashlib.sha256(task_id.encode("utf-8")).hexdigest()
    return SELF_UPDATE_MARKER_PATH.parent / "disputed_updates" / f"{key}.json"


def _confirm_update_result(task_id: str, local_status: str, result: Dict[str, Any], receipt: Any) -> bool:
    if (not isinstance(receipt, dict) or receipt.get("success") is not True
            or receipt.get("task_id") != task_id):
        return False
    remote = receipt.get("status")
    if remote == local_status:
        return True
    if remote not in ("expired", "completed", "failed"):
        return False
    # The server never changes a final state. Preserve the discrepancy before
    # freeing the slot. A stale delivery must not run this installer again.
    record = {
        "task_id": task_id, "server_status": remote, "local_status": local_status,
        "recorded_at": int(time.time()),
        **{key: result.get(key) for key in (
            "msi_sha256", "msi_exit_code", "expected_version", "current_version", "verified"
        )},
    }
    _atomic_write_text(_disputed_update_path(task_id), json.dumps(record), encoding="utf-8")
    logging.warning("Self-update final status conflict task_id=%s local=%s server=%s", task_id, local_status, remote)
    return True


def _read_update_marker() -> Optional[Dict[str, Any]]:
    return _read_json_file(SELF_UPDATE_MARKER_PATH)


def _clear_update_marker() -> None:
    try:
        SELF_UPDATE_MARKER_PATH.unlink(missing_ok=True)
    except Exception:
        pass


def _read_msi_exit_code(path: Path) -> Optional[int]:
    if not path.is_file():
        return None
    try:
        text = path.read_text(encoding="utf-8", errors="ignore").strip()
    except Exception:
        return None
    if not text:
        return None
    try:
        return int(text.splitlines()[0].strip())
    except Exception:
        return None


def _msi_log_tail(path: Path, max_lines: int = 40) -> str:
    if not path.is_file():
        return ""
    try:
        lines = path.read_text(encoding="utf-8", errors="ignore").splitlines()
    except Exception:
        try:
            lines = path.read_text(encoding="cp1251", errors="ignore").splitlines()
        except Exception:
            return ""
    return "\n".join(lines[-max(1, int(max_lines)) :])


_GATE_ACTIONS = {"StopForUpgrade", "VerifyUpdate", "StartUpdated", "CheckCleanSlate"}
_CUSTOM_ACTIONS = _GATE_ACTIONS | {"CheckMigration", "CheckRemoval", "VerifyPilotFiles", "ResumeAgent"}
_MSI_ACTIONS = _CUSTOM_ACTIONS | {
    "LaunchConditions",
    "InstallValidate", "InstallInitialize", "RemoveExistingProducts", "InstallFiles",
    "InstallFinalize", "StartServices", "StopServices", "InstallServices", "WriteRegistryValues",
}
_CUSTOM_FAILURE = re.compile(
    r"(?:MSI \([sc]\) \([0-9a-fA-F]{2,4}:[0-9a-fA-F]{2,4}\) \[[0-9:]{12}\]: )?"
    r"CustomAction ([A-Za-z]+) returned actual error code ([1-9][0-9]{0,4})(?: \(.*\))?"
)
_ACTION_FAILURE = re.compile(
    r"(?:Action ended|Действие закончено) [0-9:]{7,8}: ([A-Za-z]+)\. "
    r"(?:Return value|Возвращ[её]нное значение) 3\."
)


def _gate_receipt(text: str) -> Dict[str, Any]:
    # The MSI recovery helper can substitute a single, task-specific diagnostic for the log.
    if text.endswith(":ReturnValue3"):
        action = text.removesuffix(":ReturnValue3")
        return {"action": action} if action in _MSI_ACTIONS else {}
    match = re.fullmatch(r"([A-Za-z]+):([1-9][0-9]{0,4})(?: stage=([a-z0-9_]+))?", text)
    if not match or match[1] not in _MSI_ACTIONS:
        return {}
    action, code, stage = match[1], int(match[2]), match[3]
    if action not in _CUSTOM_ACTIONS:
        return {"action": action} if code == 3 and not stage else {}
    if stage and action not in _GATE_ACTIONS:
        return {}
    result = {"action": action, "custom_code": code}
    if not stage:
        return result
    if stage not in {"preflight", "source", "operations", "queues", "storage", "backup",
                     "stop", "state", "verify", "startup"}:
        categories = {40: "agent", 41: "restricted", 42: "invalid", 43: "directory",
                      44: "windows", 45: "programs"}
        op = re.fullmatch(r"operations_([a-z]+)(?:_(delete|source|target))?(?:_q([12]))?", stage)
        if not op or action != "StopForUpgrade" or op[1] != categories.get(code):
            return {}
        if not op[2] and code != 42 and (op[3] or code not in {40, 44, 45}):
            return {}
    result["stage"] = stage
    return result


def _msi_failure_diagnostic(path: Path) -> Dict[str, Any]:
    # Skip oversized lines in chunks; never parse their suffix as a new log entry.
    try:
        with path.open("rb") as stream:
            size = os.fstat(stream.fileno()).st_size
            if not 0 < size <= 64 * 1024 * 1024:
                return {}
            bom = stream.peek(3)[:3]
            encoding = "utf-16" if bom.startswith((codecs.BOM_UTF16_LE, codecs.BOM_UTF16_BE)) else "utf-8-sig"
            with io.TextIOWrapper(stream, encoding=encoding, errors="surrogateescape") as reader:
                if size <= 192:
                    receipt = _gate_receipt(reader.read(193).rstrip("\r\n"))
                    if receipt:
                        return receipt
                    reader.seek(0)
                while line := reader.readline(4097):
                    if len(line) > 4096:
                        while line and not line.endswith("\n"):
                            line = reader.readline(4097)
                        continue
                    line = line.rstrip("\n")
                    if encoding == "utf-8-sig" and not line.isascii():
                        line = line.encode("utf-8", "surrogateescape")
                        try:
                            line = line.decode("utf-8")
                        except UnicodeDecodeError:
                            line = line.decode("cp1251", errors="replace")
                    custom = _CUSTOM_FAILURE.fullmatch(line)
                    if custom and custom[1] in _CUSTOM_ACTIONS:
                        return {"action": custom[1], "custom_code": int(custom[2])}
                    failed = _ACTION_FAILURE.fullmatch(line)
                    if failed and failed[1] in _MSI_ACTIONS:
                        return {"action": failed[1]}
    except (OSError, UnicodeError):
        return {}
    return {}


def classify_msi_exit(code: Optional[int]) -> str:
    if code is None:
        return "pending"
    if code in MSI_SUCCESS_EXIT_CODES:
        if code == 3010:
            return "success_reboot_required"
        if code == 1641:
            return "success_reboot_initiated"
        return "success"
    if code == 1603:
        return "fatal_install_error"
    if code == 1618:
        return "another_install_in_progress"
    if code == 1638:
        return "another_version_installed"
    return f"msiexec_exit_{code}"


def evaluate_pending_update(
    marker: Dict[str, Any],
    *,
    current_version: str,
    now_ts: Optional[int] = None,
    verify_timeout_sec: int = UPDATE_VERIFY_TIMEOUT_SEC,
    post_exit_grace_sec: int = UPDATE_POST_EXIT_GRACE_SEC,
) -> Dict[str, Any]:
    """Decide next self_update phase from marker + MSI exit file + current agent version."""
    now_value = int(now_ts if now_ts is not None else time.time())
    expected = str(marker.get("expected_version") or "").strip()
    previous = str(marker.get("previous_version") or "").strip()
    launched_at = int(marker.get("launched_at") or 0)
    exit_path = Path(str(marker.get("exit_code_path") or "").strip())
    log_path = Path(str(marker.get("log_path") or "").strip())
    # Once observed, the exit code belongs to this attempt even if its file
    # rotates before the new agent starts or a terminal acknowledgement arrives.
    saved_exit = marker.get("msi_exit_code")
    if marker.get("exit_recorded_at") and type(saved_exit) is int:
        exit_code = saved_exit
    else:
        exit_code = _read_msi_exit_code(exit_path) if str(exit_path) else None
    failed_exit = exit_code is not None and exit_code not in MSI_SUCCESS_EXIT_CODES
    log_tail = _msi_log_tail(log_path) if exit_code in MSI_SUCCESS_EXIT_CODES else ""
    version_ok = (not expected) or (str(current_version or "").strip() == expected)

    base = {
        "installer_launched": True,
        "pending_update": True,
        "expected_version": expected,
        "previous_version": previous,
        "current_version": current_version,
        "msi_path": str(marker.get("msi_path") or ""),
        "log_path": str(log_path) if str(log_path) else "",
        "log_tail": log_tail,
        "msi_sha256": str(marker.get("msi_sha256") or ""),
    }

    if failed_exit:
        base["msi_diagnostic"] = _msi_failure_diagnostic(log_path)

    if exit_code is None:
        if launched_at and (now_value - launched_at) > int(verify_timeout_sec):
            return {
                **base,
                "phase": "failed",
                "verified": False,
                "pending_update": False,
                "msi_exit_code": None,
                "msi_exit_class": "timeout",
                "error": f"MSI did not finish within {verify_timeout_sec}s",
                "terminal": True,
                "status": "failed",
            }
        return {
            **base,
            "phase": "verifying",
            "verified": False,
            "msi_exit_code": None,
            "msi_exit_class": "pending",
            "terminal": False,
            "status": "acknowledged",
        }

    exit_recorded_at = int(marker.get("exit_recorded_at") or 0) or now_value
    exit_class = classify_msi_exit(exit_code)
    base["msi_exit_code"] = exit_code
    base["msi_exit_class"] = exit_class
    base["exit_recorded_at"] = exit_recorded_at

    if exit_code in MSI_SUCCESS_EXIT_CODES and version_ok:
        return {
            **base,
            "phase": "verified",
            "verified": True,
            "pending_update": False,
            "terminal": True,
            "status": "completed",
        }

    if exit_code in MSI_SUCCESS_EXIT_CODES and not version_ok:
        if (now_value - exit_recorded_at) < int(post_exit_grace_sec):
            return {
                **base,
                "phase": "verifying",
                "verified": False,
                "terminal": False,
                "status": "acknowledged",
            }
        return {
            **base,
            "phase": "failed",
            "verified": False,
            "pending_update": False,
            "error": (
                f"MSI exit {exit_code} ({exit_class}) but agent version "
                f"is {current_version or '?'} (expected {expected or '?'})"
            ),
            "terminal": True,
            "status": "failed",
        }

    return {
        **base,
        "phase": "failed",
        "verified": False,
        "pending_update": False,
        "error": f"MSI failed with exit {exit_code} ({exit_class})",
        "terminal": True,
        "status": "failed",
    }


def _system_drive_free_gb() -> Optional[float]:
    drive = str(os.environ.get("SystemDrive") or "C:").strip() or "C:"
    root = drive if drive.endswith("\\") else f"{drive}\\"
    try:
        usage = shutil.disk_usage(root)
    except Exception:
        return None
    return round(float(usage.free) / (1024.0**3), 2)


def _agent_install_dir() -> str:
    if getattr(sys, "frozen", False):
        return str(Path(sys.executable).resolve().parent)
    return str(Path(__file__).resolve().parent)


_LOW_PRIORITY_APPLIED = False


def _lower_process_priority() -> bool:
    """Run below normal priority so scans never compete with the user's own work.

    Child processes (PowerShell, msiexec, OCR helpers) inherit BELOW_NORMAL from the parent.
    Set SCAN_AGENT_LOW_PRIORITY=0 to opt out.
    """
    global _LOW_PRIORITY_APPLIED
    if os.name != "nt":
        return False
    try:
        import ctypes
        from ctypes import wintypes

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.GetCurrentProcess.restype = wintypes.HANDLE
        kernel32.SetPriorityClass.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        kernel32.SetPriorityClass.restype = wintypes.BOOL
        _LOW_PRIORITY_APPLIED = bool(kernel32.SetPriorityClass(kernel32.GetCurrentProcess(), BELOW_NORMAL_PRIORITY_CLASS))
    except Exception as exc:  # pragma: no cover - depends on the Windows runtime
        logging.debug("Lowering process priority failed: %s", exc)
        _LOW_PRIORITY_APPLIED = False
    return _LOW_PRIORITY_APPLIED


def _process_rss_mb() -> Optional[float]:
    """Working set of this process in MB, or None when it cannot be read."""
    if os.name != "nt":
        return None
    try:
        import ctypes
        from ctypes import wintypes

        class _ProcessMemoryCounters(ctypes.Structure):
            _fields_ = [
                ("cb", wintypes.DWORD),
                ("PageFaultCount", wintypes.DWORD),
                ("PeakWorkingSetSize", ctypes.c_size_t),
                ("WorkingSetSize", ctypes.c_size_t),
                ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
                ("QuotaPagedPoolUsage", ctypes.c_size_t),
                ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
                ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
                ("PagefileUsage", ctypes.c_size_t),
                ("PeakPagefileUsage", ctypes.c_size_t),
            ]

        counters = _ProcessMemoryCounters()
        counters.cb = ctypes.sizeof(counters)
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        psapi = ctypes.WinDLL("psapi", use_last_error=True)
        kernel32.GetCurrentProcess.restype = wintypes.HANDLE
        psapi.GetProcessMemoryInfo.argtypes = [wintypes.HANDLE, ctypes.POINTER(_ProcessMemoryCounters), wintypes.DWORD]
        psapi.GetProcessMemoryInfo.restype = wintypes.BOOL
        if not psapi.GetProcessMemoryInfo(kernel32.GetCurrentProcess(), ctypes.byref(counters), counters.cb):
            return None
        return round(counters.WorkingSetSize / (1024.0 * 1024.0), 1)
    except Exception:  # pragma: no cover - depends on the Windows runtime
        return None


def _read_env() -> Dict[str, Any]:
    poll = max(30, _to_int(os.getenv("SCAN_AGENT_POLL_INTERVAL_SEC", str(DEFAULT_POLL_INTERVAL)), DEFAULT_POLL_INTERVAL))
    poll_slow = max(
        60,
        _to_int(
            os.getenv("SCAN_AGENT_POLL_INTERVAL_SLOW_SEC", str(DEFAULT_POLL_INTERVAL_SLOW)),
            DEFAULT_POLL_INTERVAL_SLOW,
        ),
    )
    poll_jitter = max(
        0,
        min(300, _to_int(os.getenv("SCAN_AGENT_POLL_JITTER_SEC", str(DEFAULT_POLL_JITTER)), DEFAULT_POLL_JITTER)),
    )
    max_size_mb = max(1, _to_int(os.getenv("SCAN_AGENT_MAX_FILE_MB", str(DEFAULT_MAX_FILE_SIZE_MB)), DEFAULT_MAX_FILE_SIZE_MB))
    api_key = str(os.getenv("SCAN_AGENT_API_KEY", "")).strip()
    if not api_key:
        logging.error("SCAN_AGENT_API_KEY is empty; scan uploads are disabled until an explicit key is configured")

    return {
        "server_base": str(os.getenv("SCAN_AGENT_SERVER_BASE", DEFAULT_SERVER_BASE)).strip().rstrip("/"),
        "api_key": api_key,
        "poll_interval": poll,
        "poll_interval_slow": poll_slow,
        "poll_jitter_sec": poll_jitter,
        "timeout": max(5, _to_int(os.getenv("SCAN_AGENT_HTTP_TIMEOUT_SEC", str(DEFAULT_HTTP_TIMEOUT)), DEFAULT_HTTP_TIMEOUT)),
        "max_file_bytes": max_size_mb * 1024 * 1024,
        "run_scan_on_start": str(os.getenv("SCAN_AGENT_SCAN_ON_START", "0")).strip() not in {"0", "false", "False"},
        "watchdog_enabled": str(os.getenv("SCAN_AGENT_WATCHDOG_ENABLED", "0")).strip() not in {"0", "false", "False"},
        "watchdog_batch_size": max(10, _to_int(os.getenv("SCAN_AGENT_WATCHDOG_BATCH_SIZE", "200"), 200)),
        "watchdog_settle_sec": max(0, _to_int(os.getenv("SCAN_AGENT_WATCHDOG_SETTLE_SEC", "3"), 3)),
        "roots_refresh_sec": max(60, _to_int(os.getenv("SCAN_AGENT_ROOTS_REFRESH_SEC", "300"), 300)),
        "branch": str(os.getenv("SCAN_AGENT_BRANCH", "")).strip(),
        "patterns_file": str(os.getenv("SCAN_AGENT_PATTERNS_FILE", "")).strip(),
        "extra_roots": str(os.getenv("SCAN_AGENT_EXTRA_ROOTS", "")).strip(),
        "outbox_max_items": max(100, _to_int(os.getenv("SCAN_AGENT_OUTBOX_MAX_ITEMS", str(DEFAULT_OUTBOX_MAX_ITEMS)), DEFAULT_OUTBOX_MAX_ITEMS)),
        "outbox_max_age_days": max(1, _to_int(os.getenv("SCAN_AGENT_OUTBOX_MAX_AGE_DAYS", str(DEFAULT_OUTBOX_MAX_AGE_DAYS)), DEFAULT_OUTBOX_MAX_AGE_DAYS)),
        "outbox_max_total_mb": max(32, _to_int(os.getenv("SCAN_AGENT_OUTBOX_MAX_TOTAL_MB", str(DEFAULT_OUTBOX_MAX_TOTAL_MB)), DEFAULT_OUTBOX_MAX_TOTAL_MB)),
        "outbox_drain_batch": max(
            1,
            min(100, _to_int(os.getenv("SCAN_AGENT_OUTBOX_DRAIN_BATCH", str(DEFAULT_OUTBOX_DRAIN_BATCH)), DEFAULT_OUTBOX_DRAIN_BATCH)),
        ),
        "outbox_drain_batch_slow": max(
            1,
            min(
                100,
                _to_int(
                    os.getenv("SCAN_AGENT_OUTBOX_DRAIN_BATCH_SLOW", str(DEFAULT_OUTBOX_DRAIN_BATCH_SLOW)),
                    DEFAULT_OUTBOX_DRAIN_BATCH_SLOW,
                ),
            ),
        ),
        "outbox_drain_interval_sec": max(
            1,
            _to_int(
                os.getenv("SCAN_AGENT_OUTBOX_DRAIN_INTERVAL_SEC", str(DEFAULT_OUTBOX_DRAIN_INTERVAL_SEC)),
                DEFAULT_OUTBOX_DRAIN_INTERVAL_SEC,
            ),
        ),
        "outbox_drain_interval_slow_sec": max(
            5,
            _to_int(
                os.getenv("SCAN_AGENT_OUTBOX_DRAIN_INTERVAL_SLOW_SEC", str(DEFAULT_OUTBOX_DRAIN_INTERVAL_SLOW_SEC)),
                DEFAULT_OUTBOX_DRAIN_INTERVAL_SLOW_SEC,
            ),
        ),
        "server_queue_slow_threshold": max(
            1,
            _to_int(
                os.getenv("SCAN_AGENT_SERVER_QUEUE_SLOW_THRESHOLD", str(DEFAULT_SERVER_QUEUE_SLOW_THRESHOLD)),
                DEFAULT_SERVER_QUEUE_SLOW_THRESHOLD,
            ),
        ),
        "outbox_requeue_batch": max(
            1,
            min(
                100,
                _to_int(os.getenv("SCAN_AGENT_OUTBOX_REQUEUE_BATCH", str(DEFAULT_OUTBOX_REQUEUE_BATCH)), DEFAULT_OUTBOX_REQUEUE_BATCH),
            ),
        ),
        "outbox_requeue_interval_sec": max(
            60,
            _to_int(
                os.getenv("SCAN_AGENT_OUTBOX_REQUEUE_INTERVAL_SEC", str(DEFAULT_OUTBOX_REQUEUE_INTERVAL_SEC)),
                DEFAULT_OUTBOX_REQUEUE_INTERVAL_SEC,
            ),
        ),
        "dead_letter_max_items": max(
            100,
            _to_int(os.getenv("SCAN_AGENT_DEAD_LETTER_MAX_ITEMS", str(DEFAULT_DEAD_LETTER_MAX_ITEMS)), DEFAULT_DEAD_LETTER_MAX_ITEMS),
        ),
        "dead_letter_max_age_days": max(
            1,
            _to_int(
                os.getenv("SCAN_AGENT_DEAD_LETTER_MAX_AGE_DAYS", str(DEFAULT_DEAD_LETTER_MAX_AGE_DAYS)),
                DEFAULT_DEAD_LETTER_MAX_AGE_DAYS,
            ),
        ),
        "dead_letter_max_total_mb": max(
            16,
            _to_int(
                os.getenv("SCAN_AGENT_DEAD_LETTER_MAX_TOTAL_MB", str(DEFAULT_DEAD_LETTER_MAX_TOTAL_MB)),
                DEFAULT_DEAD_LETTER_MAX_TOTAL_MB,
            ),
        ),
        "low_priority": str(os.getenv("SCAN_AGENT_LOW_PRIORITY", "1")).strip().casefold() not in {"0", "false", "no", "off"},
    }


def _load_state() -> Dict[str, Any]:
    if not STATE_PATH.exists():
        return {"hashes": {}, "files": {}}
    try:
        data = json.loads(STATE_PATH.read_text(encoding="utf-8"))
        hashes = data.get("hashes") if isinstance(data, dict) else {}
        files = data.get("files") if isinstance(data, dict) else {}
        if not isinstance(hashes, dict):
            hashes = {}
        if not isinstance(files, dict):
            files = {}
        return {"hashes": hashes, "files": files}
    except Exception:
        return {"hashes": {}, "files": {}}


def _save_state(state: Dict[str, Any]) -> None:
    try:
        _atomic_write_text(STATE_PATH, json.dumps(state, ensure_ascii=False), encoding="utf-8")
    except Exception as exc:
        logging.warning("Failed to save state: %s", exc)


def _prune_state(state: Dict[str, Any]) -> None:
    now_ts = int(time.time())
    min_ts = now_ts - STATE_RETENTION_DAYS * 24 * 60 * 60
    hashes = state.get("hashes") if isinstance(state.get("hashes"), dict) else {}
    files = state.get("files") if isinstance(state.get("files"), dict) else {}

    stale_hashes = [key for key, ts in hashes.items() if _to_int(ts, 0) < min_ts]
    for key in stale_hashes:
        hashes.pop(key, None)

    stale_files = [key for key, meta in files.items() if _to_int((meta or {}).get("ts"), 0) < min_ts]
    for key in stale_files:
        files.pop(key, None)

    if len(hashes) > MAX_HASH_ENTRIES:
        ordered = sorted(hashes.items(), key=lambda item: _to_int(item[1], 0), reverse=True)
        keep = dict(ordered[:MAX_HASH_ENTRIES])
        hashes.clear()
        hashes.update(keep)

    state["hashes"] = hashes
    state["files"] = files


def _norm_path(path: Path) -> str:
    return str(path).lower()


def _version_key(value: Any) -> Tuple[int, ...]:
    parts: List[int] = []
    for piece in str(value or "").replace("-", ".").split("."):
        digits = "".join(ch for ch in piece if ch.isdigit())
        parts.append(int(digits) if digits else 0)
    return tuple(parts)


def _installed_program_version(display_name: str) -> str:
    """Highest DisplayVersion of an installed program whose name starts with ``display_name`` (empty if none)."""
    needle = str(display_name or "").strip().lower()
    if not needle or winreg is None:
        return ""
    best = ""
    uninstall = r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall"
    for view in (0, getattr(winreg, "KEY_WOW64_32KEY", 0)):
        try:
            key = winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, uninstall, 0, winreg.KEY_READ | view)
        except OSError:
            continue
        with key:
            index = 0
            while True:
                try:
                    sub = winreg.EnumKey(key, index)
                except OSError:
                    break
                index += 1
                try:
                    with winreg.OpenKey(key, sub) as item:
                        name = str(winreg.QueryValueEx(item, "DisplayName")[0] or "")
                        if not name.lower().startswith(needle):
                            continue
                        version = str(winreg.QueryValueEx(item, "DisplayVersion")[0] or "")
                except OSError:
                    continue
                if version and _version_key(version) > _version_key(best):
                    best = version
    return best


def _build_install_command(kind: str, installer: Path, args: List[str], log_path: Path) -> List[str]:
    if kind == "msi":
        return ["msiexec.exe", "/i", str(installer), "/qn", "/norestart", "/l*v", str(log_path)]
    return [str(installer), *args]


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as f:
        while True:
            block = f.read(1024 * 1024)
            if not block:
                break
            digest.update(block)
    return digest.hexdigest()


def _snippet(text: str, start: int, end: int, radius: int = 30) -> str:
    left = max(0, start - radius)
    right = min(len(text), end + radius)
    return text[left:right].replace("\n", " ").strip()


_SPACED_DSP_PHRASE_RE = re.compile(
    r"(?i)д\s*л\s*я\s*с\s*л\s*у\s*ж\s*е\s*б\s*н\s*о\s*г\s*о\s*п\s*о\s*л\s*ь\s*з\s*о\s*в\s*а\s*н\s*и\s*я"
)
_SPACED_CYRILLIC_WORD_RE = re.compile(r"(?<!\w)(?:[а-яё][ \t]){3,}[а-яё](?!\w)", re.IGNORECASE)
# Particle-board / furniture "ДСП" (древесно-стружечная плита), not secrecy stamp.
_DSP_FURNITURE_RE = re.compile(
    r"(?i)(?:"
    r"столешниц|мебел|шкаф|тумб|вешалк|сидень|обивк|каркас|фасад|"
    r"материал|покр|пласт|панел|пенополиуретан|ламинат|оргтехник|"
    r"плит[аыеу]?|дсп\s*лист|лист[аы]?\s*дсп|"
    r"\bмдф\b|\bhdf\b|дсп\s*22\s*мм|дсп\s*[+с]\s*пластик|\b\d+\s*мм\b"
    r")"
)
# Construction-drawing vocabulary: "ДСП" in material schedules = particle board.
_DSP_CONSTRUCTION_RE = re.compile(
    r"(?i)(?:"
    r"ведомост[ьи]\s+материал|спецификаци|маркировк|"
    r"железобетон|монолит|арматур|бетон|кирпич|кладк|стяжк|"
    r"гипсокартон|\bгвл\b|\bгкл\b|утеплит|"
    r"перекрыти|фундамент|кровл|стропил|разрез|"
    r"этаж|в\s+осях|ос[ияеях]\s*\d|помещени|коридор|"
    r"смет[аы]|подрядч|заказчик|генподряд|строител|"
    r"проектн\w*\s+документац|рабоч\w*\s+документац|"
    r"снип|штукатурк|облицовк|отделк|"
    r"светильник|светодиодн|освещени|ватт|\bвт\b|ip\s*\d{2}|ламп|"
    r"люмен|optima|flagman|надтап|астз|пылевлагозащ"
    r")"
)
# "дсп" followed by a digit/dash = luminaire model code (ДСП-40, ДСП52-32-101).
_DSP_MODEL_RIGHT_RE = re.compile(r"\s*[-–—]?\s*\d{2}|\s*[-–—]\s*\d")
# "дсп" glued/spaced after a registration number = cited letter's secrecy, not this doc's.
_DSP_REFNUM_LEFT_RE = re.compile(
    r"(?:[\w]+(?:[/\\\-–—][\w]+)+|\d{3,}[\d/\\\-–—]*)\s*$"
)
_OCR_LATIN_TO_CYRILLIC = str.maketrans(
    "AaBCcEeHKMOoPpTXYxyD",
    "АаВСсЕеНКМОоРрТХУхуД",
)


def _normalize_scan_text(value: Any) -> str:
    text = unicodedata.normalize("NFKC", str(value or "")).replace("ё", "е").replace("Ё", "Е")
    text = text.replace("\u00ad", "").replace("\u200b", "")
    text = re.sub(r"(?<=\w)[\-‐‑–—]\s*(?=\w)", "", text)
    text = _SPACED_DSP_PHRASE_RE.sub("Для служебного пользования", text)
    text = _SPACED_CYRILLIC_WORD_RE.sub(lambda match: re.sub(r"\s+", "", match.group(0)), text)
    return re.sub(r"\s+", " ", text.translate(_OCR_LATIN_TO_CYRILLIC)).strip()


def _read_text_with_fallback(path: Path) -> str:
    for encoding in ("utf-8-sig", "utf-8", "cp1251"):
        try:
            return path.read_text(encoding=encoding)
        except Exception:
            continue
    return ""


def _agent_base_dir() -> Path:
    if getattr(sys, "frozen", False):
        return Path(sys.executable).resolve().parent
    return Path(__file__).resolve().parents[1]


def _resolve_patterns_file(raw: str) -> Path:
    text = str(raw or "").strip()
    if text:
        explicit = Path(text)
        if explicit.is_absolute():
            return explicit
        return (Path.cwd() / explicit).resolve()
    return (_agent_base_dir() / "patterns_strict.yaml").resolve()


def _re_flags(flags: Any) -> int:
    out = 0
    if not isinstance(flags, list):
        return out
    for item in flags:
        token = str(item or "").strip().lower()
        if token in {"ignorecase", "i"}:
            out |= re.IGNORECASE
        elif token in {"dotall", "s"}:
            out |= re.DOTALL
        elif token in {"multiline", "m"}:
            out |= re.MULTILINE
    return out


def _load_pattern_defs(path: Path) -> List[Dict[str, Any]]:
    if not path.exists():
        logging.error("Strict patterns file not found: %s", path)
        return []
    text = _read_text_with_fallback(path)
    if not text.strip():
        logging.error("Strict patterns file is empty: %s", path)
        return []
    try:
        payload = yaml.safe_load(text) or {}
    except Exception as exc:
        logging.error("Strict patterns parse failed: %s", exc)
        return []

    rows = payload.get("patterns") if isinstance(payload, dict) else []
    if not isinstance(rows, list):
        rows = []

    defs: List[Dict[str, Any]] = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        if str(row.get("type") or "regex").strip().lower() != "regex":
            continue
        pattern_id = str(row.get("id") or "").strip()
        pattern_raw = str(row.get("pattern") or "")
        if not pattern_id or not pattern_raw:
            continue
        name = str(row.get("name") or pattern_id)
        try:
            weight = float(row.get("weight") or 1.0)
        except (TypeError, ValueError):
            logging.warning("Pattern weight is not numeric id=%s value=%r; using 1.0", pattern_id, row.get("weight"))
            weight = 1.0
        try:
            regex = re.compile(pattern_raw, _re_flags(row.get("flags")))
        except Exception as exc:
            logging.warning("Pattern compile failed id=%s: %s", pattern_id, exc)
            continue
        defs.append(
            {
                "id": pattern_id,
                "name": name,
                "weight": weight,
                "regex": regex,
            }
        )
    if not defs:
        logging.error("No strict regex patterns loaded from %s", path)
        return []
    logging.info("Loaded strict patterns for agent: file=%s count=%s", path, len(defs))
    return defs


def scan_text(text: str, pattern_defs: List[Dict[str, Any]]) -> List[Dict[str, str]]:
    source = str(text or "")
    if not source.strip() or not pattern_defs:
        return []
    normalized_source = _normalize_scan_text(source)
    sources = [source]
    if normalized_source and normalized_source != source:
        sources.append(normalized_source)
    out: List[Dict[str, str]] = []
    seen: Set[Tuple[str, str, str]] = set()
    for item in pattern_defs:
        pattern = str(item.get("id") or "")
        name = str(item.get("name") or pattern)
        weight = float(item.get("weight") or 1.0)
        regex = item.get("regex")
        if not pattern or regex is None:
            continue
        for candidate in sources:
            for match in regex.finditer(candidate):
                context = candidate[max(0, match.start() - 80):min(len(candidate), match.end() + 80)]
                if pattern == "dsp_with_exclusion" and (
                    _DSP_FURNITURE_RE.search(context)
                    or _DSP_CONSTRUCTION_RE.search(context)
                    or _DSP_REFNUM_LEFT_RE.search(candidate[max(0, match.start() - 80):match.start()])
                    or _DSP_MODEL_RIGHT_RE.match(candidate[match.end():match.end() + 40])
                ):
                    continue
                key = (pattern, _normalize_scan_text(match.group(0)).casefold(), _snippet(candidate, match.start(), match.end()))
                if key in seen:
                    continue
                seen.add(key)
                out.append(
                    {
                        "pattern": pattern,
                        "pattern_name": name,
                        "weight": str(weight),
                        "value": match.group(0),
                        "snippet": _snippet(candidate, match.start(), match.end()),
                    }
                )
                if len(out) >= 100:
                    return out
    matched_ids = {str(item.get("pattern") or "") for item in out}
    if "dsp_official_use" in matched_ids:
        out = [
            item for item in out
            if item.get("pattern") not in {"dsp_ocr_variant", "dsp_ocr_context"}
        ]
    elif "dsp_ocr_variant" in matched_ids:
        out = [item for item in out if item.get("pattern") != "dsp_ocr_context"]
    return out


def _normalize_pattern_ids(value: Any) -> Optional[List[str]]:
    if not isinstance(value, (list, tuple, set)):
        return None
    normalized = {
        str(item or "").strip()
        for item in value
        if str(item or "").strip()
    }
    return sorted(normalized)


def _normalize_scan_extensions(value: Any) -> Optional[List[str]]:
    if not isinstance(value, (list, tuple, set)):
        return None
    normalized: Set[str] = set()
    for item in value:
        extension = str(item or "").strip().lower()
        if not extension:
            continue
        if not extension.startswith("."):
            extension = f".{extension}"
        if extension in SUPPORTED_SCAN_EXTENSIONS:
            normalized.add(extension)
    return sorted(normalized)


def _analysis_scope(pattern_ids: Any, scan_extensions: Any = None) -> str:
    normalized_patterns = _normalize_pattern_ids(pattern_ids)
    normalized_extensions = _normalize_scan_extensions(scan_extensions)
    if normalized_patterns is None and normalized_extensions is None:
        return "all"
    scope_payload = json.dumps(
        {
            "patterns": normalized_patterns,
            "extensions": normalized_extensions,
        },
        ensure_ascii=True,
        sort_keys=True,
        separators=(",", ":"),
    )
    digest = hashlib.sha256(scope_payload.encode("utf-8", errors="ignore")).hexdigest()[:16]
    return f"selection:{digest}"


def _looks_gibberish(text: str) -> bool:
    content = str(text or "")
    if len(content.strip()) < 120:
        return True
    printable = sum(1 for ch in content if ch.isprintable())
    letters = sum(1 for ch in content if ch.isalpha())
    if printable == 0:
        return True
    letter_ratio = letters / max(1, printable)
    return letter_ratio < 0.35


def _metadata_file_hash(path: Path, stat_result: os.stat_result) -> str:
    identity = f"{_norm_path(path)}|{int(stat_result.st_mtime)}|{int(stat_result.st_size)}"
    return hashlib.sha256(identity.encode("utf-8", errors="ignore")).hexdigest()


def _text_file_encoding(path: Path) -> str:
    try:
        with path.open("rb") as stream:
            sample = stream.read(4096)
    except Exception:
        return "utf-8"
    if sample.startswith((codecs.BOM_UTF16_LE, codecs.BOM_UTF16_BE)):
        return "utf-16"
    if sample.startswith(codecs.BOM_UTF8):
        return "utf-8-sig"
    try:
        sample.decode("utf-8")
        return "utf-8"
    except UnicodeDecodeError:
        return "cp1251"


def _iter_text_chunks(path: Path, chunk_bytes: int = TEXT_CHUNK_BYTES) -> Iterable[str]:
    encoding = _text_file_encoding(path)
    decoder = codecs.getincrementaldecoder(encoding)(errors="replace")
    with path.open("rb") as stream:
        while True:
            raw = stream.read(max(4096, int(chunk_bytes)))
            if not raw:
                tail = decoder.decode(b"", final=True)
                if tail:
                    yield tail
                break
            text = decoder.decode(raw, final=False)
            if text:
                yield text


def _read_text_file(path: Path, max_bytes: Optional[int] = None) -> str:
    try:
        if max_bytes is None:
            return "".join(_iter_text_chunks(path))
        with path.open("rb") as stream:
            raw = stream.read(max(0, int(max_bytes)))
        return raw.decode(_text_file_encoding(path), errors="replace")
    except Exception:
        return ""


def _iter_target_roots(extra_roots: str = "") -> Iterable[Path]:
    users_root = Path(r"C:\Users")
    roots: List[Path] = []
    if winreg is not None:
        try:
            with winreg.OpenKey(
                winreg.HKEY_CURRENT_USER,
                r"Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders",
            ) as key:
                for value_name in ("Desktop", "Personal", "{374DE290-123F-4565-9164-39C4925E467B}"):
                    try:
                        raw_value, _ = winreg.QueryValueEx(key, value_name)
                    except OSError:
                        continue
                    expanded = os.path.expandvars(str(raw_value or "").strip())
                    if expanded:
                        roots.append(Path(expanded))
        except OSError:
            pass
    user_dirs = list(users_root.iterdir()) if users_root.exists() else []
    for user_dir in user_dirs:
        if not user_dir.is_dir():
            continue
        name = user_dir.name.strip().lower()
        if name in IGNORED_USER_DIRS:
            continue
        for sub in USER_SUBDIRS:
            target = user_dir / sub
            if target.exists() and target.is_dir():
                roots.append(target)
        try:
            roots.extend(
                target for target in user_dir.glob("OneDrive*")
                if target.exists() and target.is_dir()
            )
        except Exception:
            pass
    for env_name in ("OneDrive", "OneDriveConsumer", "OneDriveCommercial"):
        raw = str(os.getenv(env_name, "")).strip()
        if raw:
            roots.append(Path(raw))
    for raw in str(extra_roots or "").split(";"):
        value = raw.strip()
        if value:
            roots.append(Path(value))
    unique: List[Path] = []
    seen: Set[str] = set()
    for root in roots:
        key = _norm_path(root)
        if key in seen or not root.exists() or not root.is_dir():
            continue
        seen.add(key)
        unique.append(root)
    return unique


def _iter_files(roots: Iterable[Path], max_file_bytes: int) -> Iterable[Path]:
    for root in roots:
        for dirpath, _, filenames in os.walk(root):
            for file_name in filenames:
                # Keep every directory entry visible to _scan_path. That layer
                # records stat/size/access failures in the run summary instead
                # of silently dropping them during traversal.
                yield Path(dirpath) / file_name


def _extract_user_from_path(path: Path) -> str:
    parts = [part for part in path.parts if part]
    for idx, part in enumerate(parts):
        if part.lower() == "users" and idx + 1 < len(parts):
            return parts[idx + 1]
    return ""


def _mac_address() -> str:
    mac = uuid.getnode()
    raw = f"{mac:012X}"
    return ":".join(raw[i:i + 2] for i in range(0, 12, 2))


def _hostname() -> str:
    return str(socket.gethostname() or "unknown-host")


def _primary_ip() -> str:
    try:
        return socket.gethostbyname(_hostname())
    except Exception:
        return ""


class _PathEventHandler(FileSystemEventHandler):
    def __init__(self, agent: "ScanAgent") -> None:
        super().__init__()
        self.agent = agent

    def on_created(self, event: Any) -> None:
        if not getattr(event, "is_directory", False):
            self.agent.enqueue_path(Path(str(getattr(event, "src_path", ""))))

    def on_modified(self, event: Any) -> None:
        if not getattr(event, "is_directory", False):
            self.agent.enqueue_path(Path(str(getattr(event, "src_path", ""))))

    def on_moved(self, event: Any) -> None:
        if not getattr(event, "is_directory", False):
            self.agent.enqueue_path(Path(str(getattr(event, "dest_path", ""))))


@dataclass(frozen=True)
class _OutboxMetadata:
    signature: tuple[int, int, int, int]
    created_at: int | None
    event_id: str
    task_id: str


class ScanAgent:
    def __init__(self, config: Dict[str, Any]) -> None:
        self.config = config
        self.patterns_path = _resolve_patterns_file(self.config.get("patterns_file", ""))
        self.pattern_defs = _load_pattern_defs(self.patterns_path)
        self.state = _load_state()
        self.session = requests.Session()
        self.session.headers.update({"X-API-Key": self.config["api_key"]})
        self.agent_id = _hostname().lower()

        self._lock = threading.RLock()
        # path -> last fs-event ts: a file still being written keeps getting
        # events; it is scanned only after updates settle (see watchdog_settle_sec).
        self._pending_paths: Dict[str, float] = {}
        self._outbox_metadata: dict[Path, _OutboxMetadata] = {}
        self._roots: List[Path] = list(_iter_target_roots(self.config.get("extra_roots", "")))
        self._observer: Optional[Any] = None
        self._state_dirty = False
        self._last_ingest_ok_at: Optional[int] = None
        self._last_error: str = ""
        self._last_status_write_at: int = 0
        self._last_dead_requeue_at: int = 0
        self._server_queue_pending: int = 0

    def _url(self, suffix: str) -> str:
        return f"{self.config['server_base']}/{suffix.lstrip('/')}"

    def _send(self, method: str, url: str, **kwargs: Any) -> requests.Response:
        kwargs.setdefault("timeout", self.config["timeout"])
        return self.session.request(method=method, url=url, **kwargs)

    def _note_server_queue_from_payload(self, data: Any) -> None:
        if not isinstance(data, dict):
            return
        for key in ("server_queue_pending", "total_pending"):
            if key in data and data.get(key) is not None:
                self._server_queue_pending = max(0, _to_int(data.get(key), 0))
                return
        detail = data.get("detail")
        if isinstance(detail, dict):
            for key in ("server_queue_pending", "total_pending"):
                if key in detail and detail.get(key) is not None:
                    self._server_queue_pending = max(0, _to_int(detail.get(key), 0))
                    return

    def _note_server_queue_from_response(self, response: Any) -> None:
        try:
            data = response.json() if getattr(response, "content", None) else {}
        except Exception:
            return
        self._note_server_queue_from_payload(data)

    def _server_queue_slow_threshold(self) -> int:
        return max(1, _to_int(self.config.get("server_queue_slow_threshold"), DEFAULT_SERVER_QUEUE_SLOW_THRESHOLD))

    def _outbox_mode(self) -> str:
        return "slow" if self._server_queue_pending >= self._server_queue_slow_threshold() else "fast"

    def _effective_poll_interval(self) -> int:
        if self._outbox_mode() == "slow":
            return max(60, _to_int(self.config.get("poll_interval_slow"), DEFAULT_POLL_INTERVAL_SLOW))
        return max(30, _to_int(self.config.get("poll_interval"), DEFAULT_POLL_INTERVAL))

    def _effective_drain_batch(self) -> int:
        if self._outbox_mode() == "slow":
            return max(1, min(100, _to_int(self.config.get("outbox_drain_batch_slow"), DEFAULT_OUTBOX_DRAIN_BATCH_SLOW)))
        return max(1, min(100, _to_int(self.config.get("outbox_drain_batch"), DEFAULT_OUTBOX_DRAIN_BATCH)))

    def _effective_drain_interval(self) -> int:
        if self._outbox_mode() == "slow":
            return max(5, _to_int(self.config.get("outbox_drain_interval_slow_sec"), DEFAULT_OUTBOX_DRAIN_INTERVAL_SLOW_SEC))
        return max(1, _to_int(self.config.get("outbox_drain_interval_sec"), DEFAULT_OUTBOX_DRAIN_INTERVAL_SEC))

    def _write_status(self, force: bool = False) -> None:
        now_ts = int(time.time())
        if not force and (now_ts - self._last_status_write_at) < STATUS_UPDATE_INTERVAL_SEC:
            return
        payload = {
            "last_ingest_ok_at": self._last_ingest_ok_at,
            "outbox_depth": self._outbox_depth(),
            "dead_letter_depth": self._dead_letter_depth(),
            "pending_paths": len(self._pending_paths),
            "last_error": self._last_error,
            "agent_id": self.agent_id,
            "updated_at": now_ts,
        }
        try:
            _atomic_write_text(STATUS_PATH, json.dumps(payload, ensure_ascii=False), encoding="utf-8")
            self._last_status_write_at = now_ts
        except Exception as exc:
            logging.debug("Scan status write failed: %s", exc)

    def _outbox_paths(self) -> List[Path]:
        if not OUTBOX_PENDING_PATH.exists():
            return []
        return sorted([row for row in OUTBOX_PENDING_PATH.glob("*.json") if row.is_file()], key=lambda row: row.name)

    def _outbox_depth(self) -> int:
        return len(self._outbox_paths())

    def _outbox_oldest_age_sec(self) -> Optional[int]:
        paths = self._outbox_paths()
        if not paths:
            return None
        try:
            oldest = min(path.stat().st_mtime for path in paths)
        except Exception:
            return None
        return max(0, int(time.time() - oldest))

    def _ops_metadata(self) -> Dict[str, Any]:
        free_gb = _system_drive_free_gb()
        oldest_age = self._outbox_oldest_age_sec()
        marker = _read_update_marker()
        pending_update = None
        if isinstance(marker, dict) and marker:
            pending_update = {
                "task_id": str(marker.get("task_id") or "").strip(),
                "expected_version": str(marker.get("expected_version") or "").strip(),
                "previous_version": str(marker.get("previous_version") or "").strip(),
                "launched_at": int(marker.get("launched_at") or 0),
                "msi_exit_code": marker.get("msi_exit_code"),
            }
        return {
            "last_ingest_ok_at": self._last_ingest_ok_at,
            "last_error": self._last_error or "",
            "outbox_oldest_age_sec": oldest_age,
            "outbox_stale": bool(oldest_age is not None and oldest_age >= OUTBOX_STALE_AGE_SEC),
            "server_queue_pending": int(self._server_queue_pending or 0),
            "outbox_mode": self._outbox_mode(),
            "install_dir": _agent_install_dir(),
            "program_data_root": str(PROGRAM_DATA),
            "legacy_itinvent_present": LEGACY_PROGRAM_DATA_ROOT.exists(),
            "pending_update": pending_update,
            "system_drive_free_gb": free_gb,
            "low_disk": bool(free_gb is not None and free_gb < LOW_DISK_FREE_GB),
            **self._resource_metadata(),
        }

    def _process_pending_update(self) -> Optional[Dict[str, Any]]:
        with _UPDATE_MARKER_LOCK:
            marker = _read_update_marker()
            if not isinstance(marker, dict) or not marker:
                return None
            initial = marker.copy()

        task_id = str(marker.get("task_id") or "").strip()
        decision = marker.get("terminal_result")
        if decision is not None and (
            not isinstance(decision, dict) or decision.get("terminal") is not True
            or decision.get("status") not in ("completed", "failed")
            or marker.get("terminal_task_id") != task_id
            or any(decision.get(key) != marker.get(key) for key in (
                "msi_sha256", "expected_version", "previous_version", "msi_path", "msi_exit_code"
            ))
        ):
            logging.warning("Pending update receipt mismatch; retaining marker")
            return None
        if decision is None:
            decision = evaluate_pending_update(marker, current_version=AGENT_VERSION)
            # Retain the exact receipt over a lost response, restart or log rotation.
            decision["log_tail"] = ""
            first_exit = decision.get("msi_exit_code") is not None and not marker.get("exit_recorded_at")
            if first_exit:
                marker["exit_recorded_at"] = decision["exit_recorded_at"]
                marker["msi_exit_code"] = decision["msi_exit_code"]
            if decision.get("terminal"):
                marker["terminal_task_id"] = task_id
                marker["terminal_result"] = decision
            if decision.get("terminal") or first_exit:
                with _UPDATE_MARKER_LOCK:
                    if _read_update_marker() != initial:
                        return None
                    _write_update_marker(marker)

        status_value = str(decision.get("status") or "acknowledged")
        result = {
            key: value
            for key, value in decision.items()
            if key not in {"terminal", "status"}
        }
        error_text = str(decision.get("error") or "") if status_value == "failed" else ""

        delivered = task_id and self._task_result(
            task_id, status_value, result=result, error_text=error_text, require_ack=bool(decision.get("terminal"))
        )

        if decision.get("terminal"):
            if status_value == "failed":
                self._last_error = error_text or "self_update failed"
            with _UPDATE_MARKER_LOCK:
                if delivered and _read_update_marker() == marker:
                    _clear_update_marker()
            logging.info(
                "Self-update terminal status=%s verified=%s exit=%s version=%s expected=%s",
                status_value,
                decision.get("verified"),
                decision.get("msi_exit_code"),
                AGENT_VERSION,
                decision.get("expected_version"),
            )
        return decision

    def _outbox_paths_for_task(self, task_id: str, *, exclude: Optional[Path] = None) -> List[Path]:
        normalized_task_id = str(task_id or "").strip()
        if not normalized_task_id:
            return []
        return [
            path
            for path, _, metadata in self._outbox_entries(exclude=exclude)
            if metadata is not None and metadata.task_id == normalized_task_id
        ]

    def _attach_task_result_to_outbox(self, task_id: str, result: Dict[str, Any]) -> int:
        attached = 0
        for path in self._outbox_paths_for_task(task_id):
            item = self._outbox_read(path)
            if not item:
                continue
            item["task_result"] = dict(result)
            try:
                self._outbox_write(path, item)
                attached += 1
            except Exception as exc:
                logging.warning("Outbox task-result update failed (%s): %s", path, exc)
        return attached

    def _dead_letter_depth(self) -> int:
        if not OUTBOX_DEAD_PATH.exists():
            return 0
        return sum(1 for row in OUTBOX_DEAD_PATH.glob("*.json") if row.is_file())

    def _dead_letter_paths(self) -> List[Path]:
        if not OUTBOX_DEAD_PATH.exists():
            return []
        return sorted([row for row in OUTBOX_DEAD_PATH.glob("*.json") if row.is_file()], key=lambda row: row.name)

    def _requeue_dead_letter(self, max_items: int = DEFAULT_OUTBOX_REQUEUE_BATCH) -> int:
        """Move recoverable dead-letter items back to pending outbox."""
        now_ts = int(time.time())
        interval = max(
            60,
            _to_int(
                self.config.get("outbox_requeue_interval_sec"),
                DEFAULT_OUTBOX_REQUEUE_INTERVAL_SEC,
            ),
        )
        if self._last_dead_requeue_at and (now_ts - self._last_dead_requeue_at) < interval:
            return 0
        self._last_dead_requeue_at = now_ts
        batch = max(1, min(100, int(max_items or DEFAULT_OUTBOX_REQUEUE_BATCH)))
        moved = 0
        for path in self._dead_letter_paths()[:batch]:
            try:
                raw = json.loads(path.read_text(encoding="utf-8"))
            except Exception:
                logging.warning("Dead-letter requeue skipped (unreadable): %s", path.name)
                continue
            if not isinstance(raw, dict):
                continue
            reason = str(raw.get("dropped_reason") or "").strip().upper()
            if reason in DEAD_LETTER_NO_REQUEUE_REASONS or reason.startswith("INGEST_PERMANENT"):
                continue
            payload = raw.get("payload")
            if not isinstance(payload, dict):
                continue
            event_id = str(raw.get("event_id") or payload.get("event_id") or "").strip()
            if not event_id:
                continue
            requeue_count = _to_int(raw.get("requeue_count"), 0)
            if requeue_count >= DEAD_LETTER_MAX_REQUEUES:
                continue
            if self._outbox_has_event(event_id):
                try:
                    path.unlink(missing_ok=True)
                except Exception as exc:
                    logging.warning("Dead-letter delete after pending dedupe failed (%s): %s", path, exc)
                continue
            item_id = str(raw.get("id") or uuid.uuid4().hex)
            pending_path = OUTBOX_PENDING_PATH / f"{now_ts:010d}_{item_id}.json"
            item = {
                "id": item_id,
                "event_id": event_id,
                # Fresh lifetime: keeping the original created_at would make the
                # next prune re-dead the item instantly — the MAX_AGE ping-pong.
                "created_at": now_ts,
                "payload": payload,
                "attempts": 0,
                "next_attempt_at": now_ts,
                "last_error": "",
                "requeued_from_dead": True,
                "requeue_count": requeue_count + 1,
                "previous_dropped_reason": reason or str(raw.get("dropped_reason") or ""),
            }
            if isinstance(raw.get("task_result"), dict):
                item["task_result"] = dict(raw["task_result"])
            try:
                OUTBOX_PENDING_PATH.mkdir(parents=True, exist_ok=True)
                self._outbox_write(pending_path, item)
                path.unlink(missing_ok=True)
                moved += 1
            except Exception as exc:
                logging.warning("Dead-letter requeue failed (%s): %s", path, exc)
        if moved:
            logging.info("Dead-letter requeued to outbox: count=%s", moved)
        return moved

    def _read_outbox_item(self, path: Path) -> Optional[Dict[str, Any]]:
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except Exception as exc:
            logging.warning("Outbox read failed (%s): %s", path, exc)
            return None
        if not isinstance(data, dict):
            return None
        return data if isinstance(data.get("payload"), dict) else None

    def _outbox_file_metadata(self, path: Path, stat: os.stat_result) -> _OutboxMetadata | None:
        signature = (stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)
        cached = self._outbox_metadata.get(path)
        if cached is not None and cached.signature == signature:
            return cached
        item = self._read_outbox_item(path)
        if item is None:
            self._outbox_metadata.pop(path, None)
            return None
        try:
            created_at = int(item["created_at"])
        except (KeyError, TypeError, ValueError, OverflowError):
            created_at = None
        payload = item["payload"]
        metadata = _OutboxMetadata(
            signature=signature,
            created_at=created_at,
            event_id=str(item.get("event_id") or payload.get("event_id") or ""),
            task_id=str(payload.get("scan_task_id") or "").strip(),
        )
        self._outbox_metadata[path] = metadata
        return metadata

    def _outbox_entries(
        self, *, exclude: Path | None = None,
    ) -> Iterator[tuple[Path, int, _OutboxMetadata | None]]:
        for path in self._outbox_paths():
            if path == exclude:
                continue
            try:
                stat = path.stat()
            except FileNotFoundError:
                continue
            except OSError as exc:
                logging.warning("Outbox stat failed (%s): %s", path, exc)
                continue
            yield path, stat.st_size, self._outbox_file_metadata(path, stat)

    def _outbox_read(self, path: Path) -> Optional[Dict[str, Any]]:
        data = self._read_outbox_item(path)
        if data is None:
            return None
        payload = data["payload"]
        data["id"] = str(data.get("id") or path.stem)
        data["created_at"] = _to_int(data.get("created_at"), int(time.time()))
        data["attempts"] = max(0, _to_int(data.get("attempts"), 0))
        data["next_attempt_at"] = _to_int(data.get("next_attempt_at"), 0)
        data["event_id"] = str(data.get("event_id") or payload.get("event_id") or "")
        data["last_error"] = str(data.get("last_error") or "")
        return data

    def _outbox_write(self, path: Path, item: Dict[str, Any]) -> None:
        _atomic_write_text(path, json.dumps(item, ensure_ascii=False), encoding="utf-8")

    def _outbox_move_to_dead(self, path: Path, item: Optional[Dict[str, Any]], reason: str) -> bool:
        payload = item or {}
        payload["dropped_reason"] = str(reason or "unknown")
        payload["dropped_at"] = int(time.time())
        dead_path = OUTBOX_DEAD_PATH / path.name
        try:
            self._outbox_write(dead_path, payload)
        except Exception as exc:
            # Keep the pending document: deleting it now would lose a scan the server never received.
            logging.warning("Outbox dead-letter write failed, document kept in outbox (%s): %s", dead_path, exc)
            return False
        try:
            path.unlink(missing_ok=True)
        except Exception as exc:
            logging.warning("Outbox delete failed (%s): %s", path, exc)
            return False
        self._outbox_metadata.pop(path, None)
        return True

    def _outbox_has_event(self, event_id: str) -> bool:
        check_id = str(event_id or "").strip()
        if not check_id:
            return False
        return any(
            metadata is not None and metadata.event_id == check_id
            for _, _, metadata in self._outbox_entries()
        )

    def _outbox_enqueue(self, payload: Dict[str, Any], *, retry_after_sec: int = 0) -> Tuple[Optional[Path], str]:
        """Enqueue a payload; returns (path, "") on success or (None, reason).

        Reasons: ``deduped`` (event already safely queued — not a failure),
        ``missing_event_id``, ``write_failed``. Callers must not report dedup
        as a persistence failure: the event is already in the outbox.
        """
        event_id = str(payload.get("event_id") or "").strip()
        if not event_id:
            return None, "missing_event_id"
        if self._outbox_has_event(event_id):
            return None, "deduped"
        now_ts = int(time.time())
        item_id = uuid.uuid4().hex
        path = OUTBOX_PENDING_PATH / f"{now_ts:010d}_{item_id}.json"
        item = {
            "id": item_id,
            "event_id": event_id,
            "created_at": now_ts,
            "payload": payload,
            "attempts": 0,
            "next_attempt_at": now_ts + max(0, int(retry_after_sec or 0)),
            "last_error": "",
        }
        try:
            self._outbox_write(path, item)
            return path, ""
        except Exception as exc:
            logging.warning("Outbox enqueue failed: %s", exc)
            return None, "write_failed"

    def _outbox_backoff_seconds(self, attempts: int) -> int:
        attempts_count = max(1, attempts)
        base = min(3600, 5 * (2 ** min(attempts_count - 1, 10)))
        jitter = random.uniform(0.85, 1.25)
        return max(5, int(base * jitter))

    def _retry_after_seconds(self, response: Any) -> int:
        try:
            raw_value = response.headers.get("Retry-After")
        except Exception:
            raw_value = ""
        retry_after = _to_int(raw_value, 0)
        if retry_after <= 0:
            return 0
        return max(1, min(3600, retry_after))

    def _outbox_prune_limits(self) -> None:
        now_ts = int(time.time())
        max_age_seconds = int(self.config["outbox_max_age_days"]) * 24 * 60 * 60
        max_total_size = int(self.config["outbox_max_total_mb"]) * 1024 * 1024
        max_items = int(self.config["outbox_max_items"])
        kept_metadata: dict[Path, _OutboxMetadata] = {}
        entries: deque[tuple[Path, int]] = deque()
        total_size = 0
        for path, size_bytes, metadata in self._outbox_entries():
            if metadata is None:
                self._outbox_move_to_dead(path, None, "OUTBOX_CORRUPT")
                continue
            created_at = metadata.created_at
            if (
                max_age_seconds > 0
                and created_at is not None
                and now_ts - created_at > max_age_seconds
                and self._outbox_move_to_dead(path, self._outbox_read(path), "OUTBOX_MAX_AGE")
            ):
                continue
            kept_metadata[path] = metadata
            entries.append((path, size_bytes))
            total_size += size_bytes

        while entries and (len(entries) > max_items or total_size > max_total_size):
            reason = "OUTBOX_FULL_COUNT" if len(entries) > max_items else "OUTBOX_FULL_SIZE"
            path, size_bytes = entries.popleft()
            logging.warning("Moving oldest outbox entry to dead-letter (%s): %s", reason, path.name)
            if not self._outbox_move_to_dead(path, self._outbox_read(path), reason):
                break
            kept_metadata.pop(path)
            total_size -= size_bytes
        self._outbox_metadata = kept_metadata

    def _dead_letter_prune_limits(self) -> int:
        """Bound the dead-letter directory by count, size and age; returns files removed.

        Oldest items go first (file names start with the enqueue epoch, mtime is the moment the
        item was dead-lettered). At most DEAD_LETTER_PRUNE_BATCH files are removed per call, so a
        directory that already holds tens of thousands of files shrinks over a few poll cycles.
        """
        max_items = max(100, _to_int(self.config.get("dead_letter_max_items"), DEFAULT_DEAD_LETTER_MAX_ITEMS))
        max_age_sec = (
            max(1, _to_int(self.config.get("dead_letter_max_age_days"), DEFAULT_DEAD_LETTER_MAX_AGE_DAYS)) * 24 * 60 * 60
        )
        max_total = max(16, _to_int(self.config.get("dead_letter_max_total_mb"), DEFAULT_DEAD_LETTER_MAX_TOTAL_MB)) * 1024 * 1024
        entries: List[Tuple[float, str, int]] = []
        try:
            with os.scandir(OUTBOX_DEAD_PATH) as listing:
                for entry in listing:
                    if not entry.name.endswith(".json") or not entry.is_file(follow_symlinks=False):
                        continue
                    try:
                        stat_result = entry.stat(follow_symlinks=False)
                    except OSError:
                        continue
                    entries.append((stat_result.st_mtime, entry.name, int(stat_result.st_size)))
        except OSError:
            return 0
        if not entries:
            return 0
        entries.sort()
        now = time.time()
        count = len(entries)
        total_size = sum(size for _, _, size in entries)
        removed = 0
        for mtime, name, size in entries:
            if removed >= DEAD_LETTER_PRUNE_BATCH:
                break
            # Oldest first: once an entry is neither expired nor over a limit, none after it is.
            if not (now - mtime > max_age_sec or count > max_items or total_size > max_total):
                break
            try:
                (OUTBOX_DEAD_PATH / name).unlink(missing_ok=True)
            except OSError as exc:
                logging.warning("Dead-letter prune failed (%s): %s", name, exc)
                break
            removed += 1
            count -= 1
            total_size -= size
        if removed:
            self._dead_letter_pruned_total = int(getattr(self, "_dead_letter_pruned_total", 0)) + removed
            logging.warning("Dead-letter pruned: removed=%s remaining=%s", removed, count)
        return removed

    def _resource_metadata(self) -> Dict[str, Any]:
        """Own CPU (percent of the whole machine, since the previous heartbeat) and memory.

        CPU covers this process only; PowerShell/OCR children are not included.
        """
        now_wall = time.monotonic()
        now_cpu = time.process_time()
        previous = getattr(self, "_resource_sample", None)
        self._resource_sample = (now_wall, now_cpu)
        cpu_percent: Optional[float] = None
        if previous is not None:
            wall_delta = now_wall - previous[0]
            if wall_delta >= 1.0:
                cores = max(1, os.cpu_count() or 1)
                cpu_percent = round(max(0.0, (now_cpu - previous[1]) / wall_delta / cores * 100.0), 2)
        return {
            "agent_cpu_percent": cpu_percent,
            "agent_rss_mb": _process_rss_mb(),
            "low_priority": bool(_LOW_PRIORITY_APPLIED),
            "dead_letter_pruned_total": int(getattr(self, "_dead_letter_pruned_total", 0)),
        }

    def _register_scanned(
        self,
        path: Path,
        file_hash: str,
        stat_result: os.stat_result,
        *,
        event_id: str = "",
        source_kind: str = "",
        analysis_scope: str = "all",
    ) -> None:
        now_ts = int(time.time())
        files = self.state.setdefault("files", {})
        hashes = self.state.setdefault("hashes", {})
        record = {
            "hash": file_hash,
            "mtime": int(stat_result.st_mtime),
            "size": int(stat_result.st_size),
            "ts": now_ts,
            "analysis_version": ANALYSIS_VERSION,
            "analysis_scope": str(analysis_scope or "all").strip() or "all",
        }
        if event_id:
            record["event_id"] = str(event_id).strip()
        if source_kind:
            record["source_kind"] = str(source_kind).strip()
        files[_norm_path(path)] = record
        hashes[file_hash] = now_ts
        self._state_dirty = True

    def _register_scanned_from_payload(self, payload: Dict[str, Any]) -> None:
        file_path = str(payload.get("file_path") or "").strip()
        file_hash = str(payload.get("file_hash") or "").strip()
        if not file_path or not file_hash:
            return
        metadata = payload.get("metadata") if isinstance(payload.get("metadata"), dict) else {}
        mtime = _to_int(metadata.get("mtime"), int(time.time()))
        size_value = _to_int(payload.get("file_size"), 0)
        now_ts = int(time.time())
        files = self.state.setdefault("files", {})
        hashes = self.state.setdefault("hashes", {})
        event_id = str(payload.get("event_id") or "").strip()
        source_kind = str(payload.get("source_kind") or "").strip()
        record = {
            "hash": file_hash,
            "mtime": mtime,
            "size": size_value,
            "ts": now_ts,
            "analysis_version": str(metadata.get("analysis_version") or ANALYSIS_VERSION),
            "analysis_scope": str(metadata.get("analysis_scope") or "all").strip() or "all",
        }
        if event_id:
            record["event_id"] = event_id
        if source_kind:
            record["source_kind"] = source_kind
        files[_norm_path(Path(file_path))] = record
        hashes[file_hash] = now_ts
        self._state_dirty = True

    def _already_scanned(self, path: Path, stat_result: os.stat_result, *, analysis_scope: str = "all") -> bool:
        record = (self.state.get("files") or {}).get(_norm_path(path))
        if not isinstance(record, dict):
            return False
        same_mtime = _to_int(record.get("mtime"), -1) == int(stat_result.st_mtime)
        same_size = _to_int(record.get("size"), -1) == int(stat_result.st_size)
        if not (same_mtime and same_size):
            return False
        old_hash = str(record.get("hash") or "")
        if not old_hash:
            return False
        if str(record.get("analysis_version") or "") != ANALYSIS_VERSION:
            return False
        if str(record.get("analysis_scope") or "all") != (str(analysis_scope or "all").strip() or "all"):
            return False
        return old_hash in (self.state.get("hashes") or {})

    def _is_supported_scan_path(self, path: Path) -> bool:
        return path.suffix.lower() in SUPPORTED_SCAN_EXTENSIONS

    def _build_event_id(
        self,
        path: Path,
        file_hash: str,
        stat_result: os.stat_result,
        *,
        scan_task_id: str = "",
        pattern_ids: Any = None,
    ) -> str:
        source = "|".join(
            [
                self.agent_id,
                _norm_path(path),
                str(file_hash or "").strip().lower(),
                str(int(stat_result.st_mtime)),
                str(int(stat_result.st_size)),
                ANALYSIS_VERSION,
            ]
        )
        scope = _analysis_scope(pattern_ids)
        if scope != "all":
            source = f"{source}|{scope}"
        return hashlib.sha256(source.encode("utf-8", errors="ignore")).hexdigest()

    def _analyze_file(
        self,
        path: Path,
        file_hash: str,
        stat_result: os.stat_result,
        *,
        pattern_ids: Any = None,
        pdf: PdfAnalysis | None = None,
    ) -> Optional[Dict[str, Any]]:
        ext = path.suffix.lower()
        normalized_pattern_ids = _normalize_pattern_ids(pattern_ids)
        if normalized_pattern_ids is None:
            active_pattern_defs = self.pattern_defs
        else:
            allowed_pattern_ids = set(normalized_pattern_ids)
            active_pattern_defs = [
                item for item in self.pattern_defs
                if str(item.get("id") or "").strip() in allowed_pattern_ids
            ]
        matches: List[Dict[str, str]] = []
        text_excerpt = ""
        pdf_slice_b64 = ""
        document_b64 = ""
        source_kind = "metadata"
        extraction_outcomes: List[Dict[str, Any]] = []
        pages_in_slice = 0
        analysis_incomplete_reason = ""

        if ext in TEXT_EXTENSIONS and not active_pattern_defs:
            source_kind = "analysis_incomplete"
            analysis_incomplete_reason = "patterns_unavailable"
            extraction_outcomes.append({"method": "agent_patterns", "outcome": "unavailable"})
        elif ext == ".pdf":
            source_kind = "pdf_slice"
            pdf = pdf if pdf is not None else analyze_pdf(path)
            text = pdf.text
            if text:
                matches = scan_text(text, active_pattern_defs)
                text_excerpt = text[:4000]
                extraction_outcomes.append({
                    "method": "text_layer",
                    "outcome": "text_extracted_low_quality" if _looks_gibberish(text) else "text_extracted",
                })
            else:
                extraction_outcomes.append({"method": "text_layer", "outcome": "no_usable_text"})
            pages_in_slice = pdf.pages
            pdf_slice_b64 = pdf.slice_b64
            if not pdf_slice_b64 or pages_in_slice <= 0:
                source_kind = "analysis_incomplete"
                analysis_incomplete_reason = pdf.reason or "pdf_slice_creation_failed"
                extraction_outcomes.append({
                    "method": "pdf_slice", "outcome": "failed", "reason": analysis_incomplete_reason,
                })
            else:
                extraction_outcomes.append({"method": "pdf_slice", "outcome": "created", "pages": pages_in_slice})
        elif ext in TEXT_EXTENSIONS:
            source_kind = "text"
            overlap = ""
            try:
                for chunk in _iter_text_chunks(path):
                    candidate = overlap + chunk
                    if not text_excerpt:
                        text_excerpt = candidate[:4000]
                    matches.extend(scan_text(candidate, active_pattern_defs))
                    if len(matches) >= 100:
                        matches = matches[:100]
                        break
                    overlap = candidate[-TEXT_CHUNK_OVERLAP:]
                extraction_outcomes.append({"method": "stream_text", "outcome": "complete"})
            except Exception as exc:
                source_kind = "analysis_incomplete"
                analysis_incomplete_reason = f"text_read_error:{type(exc).__name__}"
                extraction_outcomes.append({"method": "stream_text", "outcome": "failed"})
        elif ext in IMAGE_EXTENSIONS or ext in OFFICE_EXTENSIONS:
            source_kind = "image" if ext in IMAGE_EXTENSIONS else "office"
            try:
                document_b64 = base64.b64encode(path.read_bytes()).decode("ascii")
                extraction_outcomes.append({"method": "document_upload", "outcome": "prepared"})
            except Exception as exc:
                source_kind = "analysis_incomplete"
                analysis_incomplete_reason = f"document_read_error:{type(exc).__name__}"
                extraction_outcomes.append({"method": "document_upload", "outcome": "failed"})

        if not matches and not pdf_slice_b64 and not document_b64 and not analysis_incomplete_reason:
            return None

        return {
            "agent_id": self.agent_id,
            "hostname": _hostname(),
            "branch": self.config["branch"],
            "user_login": _extract_user_from_path(path),
            "user_full_name": "",
            "file_path": str(path),
            "file_name": path.name,
            "file_hash": file_hash,
            "file_size": int(stat_result.st_size),
            "source_kind": source_kind,
            "text_excerpt": text_excerpt,
            "pdf_slice_b64": pdf_slice_b64,
            "document_b64": document_b64,
            "local_pattern_hits": matches,
            "metadata": {
                "mtime": int(stat_result.st_mtime),
                "ext": ext,
                "analysis_version": ANALYSIS_VERSION,
                "analysis_scope": _analysis_scope(normalized_pattern_ids),
                "agent_pattern_ids": normalized_pattern_ids,
                "ocr_page_limit": PDF_OCR_PAGE_LIMIT,
                "text_page_limit": PDF_TEXT_PAGE_LIMIT,
                "pages_in_slice": pages_in_slice,
                "extraction_outcomes": extraction_outcomes,
                "analysis_incomplete_reason": analysis_incomplete_reason,
            },
        }

    def _read_ingest_ack(self, response: requests.Response) -> Dict[str, Any]:
        data = response.json()
        if not isinstance(data, dict) or data.get("success") is not True:
            raise ValueError("Missing Scan ingest acknowledgement")
        self._note_server_queue_from_payload(data)
        self._last_ingest_ok_at = int(time.time())
        self._last_error = ""
        return data

    def _send_document_ingest(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        raw_b64 = str(payload.get("document_b64") or "").strip()
        if not raw_b64:
            return {"success": False, "deduped": False, "fallback": True}
        try:
            document_bytes = base64.b64decode(raw_b64, validate=False)
        except Exception as exc:
            logging.warning("Document payload decode failed: %s", exc)
            self._last_error = "INGEST_DOCUMENT_DECODE"
            return {"success": False, "deduped": False, "fallback": False, "permanent": True}
        if not document_bytes:
            self._last_error = "INGEST_DOCUMENT_EMPTY"
            return {"success": False, "deduped": False, "fallback": False, "permanent": True}
        metadata = dict(payload or {})
        metadata.pop("document_b64", None)
        file_name = str(payload.get("file_name") or "document.bin")
        try:
            response = self._send(
                "POST",
                self._url("ingest/document"),
                data={"metadata_json": json.dumps(metadata, ensure_ascii=False)},
                files={"document": (file_name, document_bytes, "application/octet-stream")},
            )
            if response.status_code in {404, 405, 501}:
                self._last_error = f"INGEST_DOCUMENT_UNAVAILABLE_{response.status_code}"
                return {"success": False, "deduped": False, "fallback": False}
            if response.status_code == 429:
                self._note_server_queue_from_response(response)
                if self._server_queue_pending < self._server_queue_slow_threshold():
                    self._server_queue_pending = self._server_queue_slow_threshold()
                retry_after = self._retry_after_seconds(response)
                result = {"success": False, "deduped": False, "fallback": False}
                if retry_after:
                    result["retry_after"] = retry_after
                return result
            if response.status_code >= 300:
                self._last_error = f"INGEST_HTTP_{response.status_code}"
                return {
                    "success": False,
                    "deduped": False,
                    "fallback": False,
                    "permanent": response.status_code in PERMANENT_INGEST_HTTP_STATUSES,
                }
            data = self._read_ingest_ack(response)
            return {"success": True, "deduped": bool((data or {}).get("deduped")), "fallback": False}
        except Exception as exc:
            logging.warning("Document ingest request error: %s", exc)
            self._last_error = f"INGEST_ERR:{type(exc).__name__}"
            return {"success": False, "deduped": False, "fallback": False}

    def _send_pdf_slice_ingest(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        raw_b64 = str(payload.get("pdf_slice_b64") or "").strip()
        if not raw_b64:
            return {"success": False, "deduped": False, "fallback": True}
        try:
            pdf_bytes = base64.b64decode(raw_b64, validate=False)
        except Exception as exc:
            logging.warning("PDF slice payload decode failed: %s", exc)
            self._last_error = "INGEST_PDF_SLICE_DECODE"
            return {"success": False, "deduped": False, "fallback": False, "permanent": True}
        if not pdf_bytes:
            self._last_error = "INGEST_PDF_SLICE_EMPTY"
            return {"success": False, "deduped": False, "fallback": False, "permanent": True}

        metadata = dict(payload or {})
        metadata.pop("pdf_slice_b64", None)
        try:
            response = self._send(
                "POST",
                self._url("ingest/pdf-slice"),
                data={"metadata_json": json.dumps(metadata, ensure_ascii=False)},
                files={"pdf_slice": ("slice.pdf", pdf_bytes, "application/pdf")},
            )
            if response.status_code in {404, 405, 501}:
                self._last_error = f"INGEST_PDF_SLICE_UNAVAILABLE_{response.status_code}"
                return {"success": False, "deduped": False, "fallback": True}
            if response.status_code == 429:
                self._note_server_queue_from_response(response)
                if self._server_queue_pending < self._server_queue_slow_threshold():
                    self._server_queue_pending = self._server_queue_slow_threshold()
                retry_after = self._retry_after_seconds(response)
                logging.warning("PDF slice ingest backpressure status=429 retry_after=%s", retry_after)
                self._last_error = f"INGEST_HTTP_429_RETRY_AFTER_{retry_after}"
                result = {"success": False, "deduped": False, "fallback": False}
                if retry_after > 0:
                    result["retry_after"] = retry_after
                return result
            if response.status_code >= 300:
                logging.warning("PDF slice ingest failed status=%s body=%s", response.status_code, response.text[:300])
                self._last_error = f"INGEST_HTTP_{response.status_code}"
                return {
                    "success": False,
                    "deduped": False,
                    "fallback": False,
                    "permanent": response.status_code in PERMANENT_INGEST_HTTP_STATUSES,
                }
            data = self._read_ingest_ack(response)
            return {"success": True, "deduped": bool(data.get("deduped")), "fallback": False}
        except Exception as exc:
            logging.warning("PDF slice ingest request error: %s", exc)
            self._last_error = f"INGEST_ERR:{type(exc).__name__}"
            return {"success": False, "deduped": False, "fallback": False}

    def _send_ingest(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        if str(payload.get("document_b64") or "").strip():
            return self._send_document_ingest(payload)
        if (
            str(payload.get("source_kind") or "").strip().lower() == "pdf_slice"
            and str(payload.get("pdf_slice_b64") or "").strip()
        ):
            pdf_result = self._send_pdf_slice_ingest(payload)
            if pdf_result.get("success") or not bool(pdf_result.get("fallback")):
                return pdf_result

        try:
            response = self._send("POST", self._url("ingest"), json=payload)
            if response.status_code == 429:
                self._note_server_queue_from_response(response)
                if self._server_queue_pending < self._server_queue_slow_threshold():
                    self._server_queue_pending = self._server_queue_slow_threshold()
                retry_after = self._retry_after_seconds(response)
                logging.warning("Ingest backpressure status=429 retry_after=%s", retry_after)
                self._last_error = f"INGEST_HTTP_429_RETRY_AFTER_{retry_after}"
                result = {"success": False, "deduped": False}
                if retry_after > 0:
                    result["retry_after"] = retry_after
                return result
            if response.status_code >= 300:
                logging.warning("Ingest failed status=%s body=%s", response.status_code, response.text[:300])
                self._last_error = f"INGEST_HTTP_{response.status_code}"
                return {
                    "success": False,
                    "deduped": False,
                    "permanent": response.status_code in PERMANENT_INGEST_HTTP_STATUSES,
                }
            data = self._read_ingest_ack(response)
            return {"success": True, "deduped": bool(data.get("deduped"))}
        except Exception as exc:
            logging.warning("Ingest request error: %s", exc)
            self._last_error = f"INGEST_ERR:{type(exc).__name__}"
            return {"success": False, "deduped": False}

    def _normalize_ingest_result(self, result: Any) -> Dict[str, Any]:
        if isinstance(result, dict):
            return {
                "success": bool(result.get("success")),
                "deduped": bool(result.get("deduped")),
                "retry_after": max(0, _to_int(result.get("retry_after"), 0)),
                "permanent": bool(result.get("permanent")),
            }
        return {"success": bool(result), "deduped": False, "retry_after": 0, "permanent": False}

    def _drain_outbox(self, max_items: Optional[int] = None) -> int:
        now_ts = int(time.time())
        sent_count = 0
        peek_limit = max(
            self._effective_drain_batch(),
            _to_int(self.config.get("outbox_drain_batch"), DEFAULT_OUTBOX_DRAIN_BATCH),
        )
        for path in self._outbox_paths()[: max(1, peek_limit)]:
            if sent_count >= (max_items if max_items is not None else self._effective_drain_batch()):
                break
            item = self._outbox_read(path)
            if not item:
                self._outbox_move_to_dead(path, None, "OUTBOX_CORRUPT")
                continue
            if _to_int(item.get("next_attempt_at"), 0) > now_ts:
                continue
            payload = item.get("payload")
            if not isinstance(payload, dict):
                self._outbox_move_to_dead(path, item, "OUTBOX_INVALID_PAYLOAD")
                continue
            ingest_result = self._normalize_ingest_result(self._send_ingest(payload))
            if ingest_result["success"]:
                task_id = str(payload.get("scan_task_id") or "").strip()
                task_result = item.get("task_result")
                if (
                    task_id
                    and isinstance(task_result, dict)
                    and not self._outbox_paths_for_task(task_id, exclude=path)
                ):
                    final_result = dict(task_result)
                    final_result["phase"] = "server_processing"
                    final_result["ingest_complete"] = True
                    final_result["outbox_pending"] = 0
                    if not self._task_result(task_id, "acknowledged", result=final_result):
                        attempts = _to_int(item.get("attempts"), 0) + 1
                        item["attempts"] = attempts
                        item["next_attempt_at"] = now_ts + self._outbox_backoff_seconds(attempts)
                        item["last_error"] = self._last_error or "INGEST_COMPLETE_FAILED"
                        try:
                            self._outbox_write(path, item)
                        except Exception as exc:
                            logging.warning("Outbox finalize retry write failed (%s): %s", path, exc)
                        continue
                self._register_scanned_from_payload(payload)
                try:
                    path.unlink(missing_ok=True)
                    self._outbox_metadata.pop(path, None)
                except Exception as exc:
                    logging.warning("Outbox delete after ACK failed (%s): %s", path, exc)
                sent_count += 1
                continue
            if ingest_result.get("permanent"):
                # The server rejected the payload itself (or it is undecodable):
                # retrying the same bytes can never succeed — dead-letter it
                # under a no-requeue reason instead of looping until MAX_AGE.
                permanent_reason = "INGEST_PERMANENT_" + str(self._last_error or "FAILED").removeprefix("INGEST_")
                self._outbox_move_to_dead(path, item, permanent_reason[:64])
                continue
            attempts = _to_int(item.get("attempts"), 0) + 1
            item["attempts"] = attempts
            retry_after = max(0, _to_int(ingest_result.get("retry_after"), 0))
            item["next_attempt_at"] = now_ts + (retry_after or self._outbox_backoff_seconds(attempts))
            item["last_error"] = self._last_error or "INGEST_FAILED"
            try:
                self._outbox_write(path, item)
            except Exception as exc:
                logging.warning("Outbox rewrite failed (%s): %s", path, exc)
        return sent_count

    def _is_under_roots(self, path: Path) -> bool:
        test_path = _norm_path(path)
        for root in self._roots:
            if test_path.startswith(_norm_path(root) + os.sep) or test_path == _norm_path(root):
                return True
        return False

    def enqueue_path(self, path: Path) -> None:
        if not path:
            return
        normalized = _norm_path(path)
        with self._lock:
            if not self._is_under_roots(path):
                return
            self._pending_paths[normalized] = time.time()

    def _scan_path(
        self,
        path: Path,
        scan_task_id: Optional[str] = None,
        *,
        force_rescan: bool = False,
        include_reasons: bool = False,
        pattern_ids: Any = None,
        scan_extensions: Any = None,
    ) -> Dict[str, Any]:
        normalized_pattern_ids = _normalize_pattern_ids(pattern_ids)
        normalized_scan_extensions = _normalize_scan_extensions(scan_extensions)
        analysis_scope = _analysis_scope(normalized_pattern_ids, normalized_scan_extensions)
        result = {"scanned": 0, "queued": 0, "skipped": 0, "deferred": 0, "deduped": 0}
        if include_reasons:
            result["files_seen"] = 1
            result["skipped_reasons"] = {}

        def skip(reason: str) -> Dict[str, Any]:
            result["skipped"] += 1
            if include_reasons:
                reasons = result.setdefault("skipped_reasons", {})
                if isinstance(reasons, dict):
                    reasons[reason] = int(reasons.get(reason) or 0) + 1
            return result

        def defer(payload: Dict[str, Any], retry_after: int) -> None:
            outbox_path, outbox_reason = self._outbox_enqueue(payload, retry_after_sec=retry_after)
            if outbox_path is not None:
                result["deferred"] += 1
                return
            if outbox_reason == "deduped":
                # The event is already persisted in the outbox — counting it as
                # a failure would falsely mark the whole task failed.
                result["deduped"] += 1
                return
            result["persistence_failed"] = int(result.get("persistence_failed") or 0) + 1
            if include_reasons:
                reasons = result.setdefault("skipped_reasons", {})
                if isinstance(reasons, dict):
                    reasons["outbox_persistence_failed"] = int(reasons.get("outbox_persistence_failed") or 0) + 1

        previous_record = (self.state.get("files") or {}).get(_norm_path(path))
        if not isinstance(previous_record, dict):
            previous_record = {}

        try:
            stat_result = path.stat()
        except Exception:
            return skip("stat_error")
        if not path.is_file():
            return skip("not_file")
        if stat_result.st_size <= 0:
            return skip("size_limit")
        if not self._is_supported_scan_path(path):
            return skip("unsupported_extension")
        if normalized_scan_extensions is not None and path.suffix.lower() not in set(normalized_scan_extensions):
            return skip("excluded_extension")
        is_pdf = path.suffix.lower() == ".pdf"
        max_input_bytes = MAX_PDF_INPUT_BYTES if is_pdf else self.config["max_file_bytes"]
        if stat_result.st_size > max_input_bytes:
            pseudo_hash = _metadata_file_hash(path, stat_result)
            size_reason = "pdf_input_too_large" if is_pdf else "file_too_large"
            payload = {
                "agent_id": self.agent_id,
                "hostname": _hostname(),
                "branch": self.config["branch"],
                "user_login": _extract_user_from_path(path),
                "user_full_name": "",
                "file_path": str(path),
                "file_name": path.name,
                "file_hash": pseudo_hash,
                "file_size": int(stat_result.st_size),
                "source_kind": "analysis_incomplete",
                "text_excerpt": "",
                "pdf_slice_b64": "",
                "document_b64": "",
                "local_pattern_hits": [],
                "metadata": {
                    "mtime": int(stat_result.st_mtime),
                    "ext": path.suffix.lower(),
                    "analysis_version": ANALYSIS_VERSION,
                    "analysis_scope": analysis_scope,
                    "agent_pattern_ids": normalized_pattern_ids,
                    "ocr_page_limit": PDF_OCR_PAGE_LIMIT,
                    "text_page_limit": PDF_TEXT_PAGE_LIMIT,
                    "analysis_incomplete_reason": size_reason,
                    "extraction_outcomes": [{"method": "agent", "outcome": size_reason}],
                },
            }
            normalized_task_id = str(scan_task_id or "").strip()
            if normalized_task_id:
                payload["scan_task_id"] = normalized_task_id
            payload["event_id"] = self._build_event_id(
                path,
                pseudo_hash,
                stat_result,
                scan_task_id=normalized_task_id,
                pattern_ids=normalized_pattern_ids,
            )
            result["skipped"] += 1
            if include_reasons:
                result["skipped_reasons"] = {"size_limit": 1}
                if is_pdf:
                    result["analysis_incomplete"] = 1
            ingest_result = self._normalize_ingest_result(self._send_ingest(payload))
            if ingest_result["success"]:
                self._register_scanned(
                    path,
                    pseudo_hash,
                    stat_result,
                    event_id=str(payload.get("event_id") or ""),
                    source_kind="analysis_incomplete",
                    analysis_scope=analysis_scope,
                )
                result["queued"] += 0 if ingest_result["deduped"] else 1
                result["deduped"] += 1 if ingest_result["deduped"] else 0
            else:
                defer(payload, _to_int(ingest_result.get("retry_after"), 0))
            return result

        if not force_rescan and self._already_scanned(path, stat_result, analysis_scope=analysis_scope):
            return skip("already_scanned")

        pdf = analyze_pdf(path) if is_pdf else None
        if pdf is not None:
            file_hash = pdf.file_hash or _metadata_file_hash(path, stat_result)
        else:
            try:
                file_hash = _sha256_file(path)
            except Exception:
                return skip("hash_error")

        result["scanned"] += 1
        payload = self._analyze_file(path, file_hash, stat_result, pattern_ids=normalized_pattern_ids, pdf=pdf)
        if not payload:
            previous_event_id = str(previous_record.get("event_id") or "").strip()
            previous_hash = str(previous_record.get("hash") or "").strip()
            if force_rescan and previous_event_id:
                result["cleaned_events"] = [
                    {
                        "file_path": str(path),
                        "file_hash": previous_hash or file_hash,
                        "current_file_hash": file_hash,
                        "event_id": previous_event_id,
                        "source_kind": str(previous_record.get("source_kind") or "").strip(),
                    }
                ]
            return skip("no_match")

        if include_reasons:
            result["analysis_incomplete"] = int(
                str(payload.get("source_kind") or "").strip().lower() == "analysis_incomplete"
            )
            result["incident_candidates"] = int(bool(payload.get("local_pattern_hits")))

        normalized_task_id = str(scan_task_id or "").strip()
        if normalized_task_id:
            payload["scan_task_id"] = normalized_task_id
        payload["event_id"] = self._build_event_id(
            path,
            file_hash,
            stat_result,
            scan_task_id=normalized_task_id,
            pattern_ids=normalized_pattern_ids,
        )
        ingest_result = self._normalize_ingest_result(self._send_ingest(payload))
        if ingest_result["success"]:
            self._register_scanned(
                path,
                file_hash,
                stat_result,
                event_id=str(payload.get("event_id") or "").strip(),
                source_kind=str(payload.get("source_kind") or "").strip(),
                analysis_scope=analysis_scope,
            )
            if ingest_result["deduped"]:
                result["deduped"] += 1
            else:
                result["queued"] += 1
            return result

        defer(payload, _to_int(ingest_result.get("retry_after"), 0))
        return result

    def _prune_deleted_state_files(self) -> List[Dict[str, Any]]:
        files = self.state.setdefault("files", {})
        hashes = self.state.setdefault("hashes", {})
        if not isinstance(files, dict) or not isinstance(hashes, dict):
            self.state["files"] = {}
            self.state["hashes"] = {}
            self._state_dirty = True
            return []

        removed_events: List[Dict[str, Any]] = []
        removed_count = 0
        for raw_path in list(files.keys()):
            try:
                exists = Path(str(raw_path)).exists()
            except Exception:
                exists = True
            if exists:
                continue
            meta = files.get(raw_path)
            if isinstance(meta, dict):
                removed_events.append(
                    {
                        "file_path": str(raw_path),
                        "file_hash": str(meta.get("hash") or "").strip(),
                        "event_id": str(meta.get("event_id") or "").strip(),
                        "source_kind": str(meta.get("source_kind") or "").strip(),
                    }
                )
            files.pop(raw_path, None)
            removed_count += 1

        if removed_count:
            live_hashes = {
                str(meta.get("hash") or "").strip()
                for meta in files.values()
                if isinstance(meta, dict) and str(meta.get("hash") or "").strip()
            }
            for file_hash in list(hashes.keys()):
                if str(file_hash or "").strip() not in live_hashes:
                    hashes.pop(file_hash, None)
            self._state_dirty = True
        return removed_events

    def run_scan_once(
        self,
        scan_task_id: Optional[str] = None,
        *,
        force_rescan: bool = False,
        pattern_ids: Any = None,
        scan_extensions: Any = None,
    ) -> Dict[str, Any]:
        self.refresh_roots(force=True)
        normalized_pattern_ids = _normalize_pattern_ids(pattern_ids)
        normalized_scan_extensions = _normalize_scan_extensions(scan_extensions)
        deleted_file_events = self._prune_deleted_state_files() if force_rescan else []
        summary = {
            "scanned": 0,
            "queued": 0,
            "skipped": 0,
            "deferred": 0,
            "deduped": 0,
            "persistence_failed": 0,
            "deleted_from_state": len(deleted_file_events),
            "force_rescan": bool(force_rescan),
            "agent_pattern_ids": normalized_pattern_ids,
            "scan_extensions": normalized_scan_extensions,
            "files_seen": 0,
            "skipped_reasons": {},
            "deleted_file_events": deleted_file_events,
            "cleaned_file_events": [],
            "seen": 0,
            "analyzed": 0,
            "clean": 0,
            "incidents": 0,
            "incomplete": 0,
            "unsupported": 0,
            "extension_counts": {},
            "excluded_by_reason": {},
            "excluded_by_extension": {},
        }
        for path in _iter_files(self._roots, self.config["max_file_bytes"]):
            stats = self._scan_path(
                path,
                scan_task_id=scan_task_id,
                force_rescan=force_rescan,
                include_reasons=True,
                pattern_ids=normalized_pattern_ids,
                scan_extensions=normalized_scan_extensions,
            )
            summary["scanned"] += stats["scanned"]
            summary["queued"] += stats["queued"]
            summary["skipped"] += stats["skipped"]
            summary["deferred"] += stats["deferred"]
            summary["deduped"] += stats["deduped"]
            summary["persistence_failed"] += int(stats.get("persistence_failed") or 0)
            summary["files_seen"] += int(stats.get("files_seen") or 0)
            summary["seen"] += 1
            extension = path.suffix.lower() or "<none>"
            summary["extension_counts"][extension] = int(summary["extension_counts"].get(extension) or 0) + 1
            cleaned_events = stats.get("cleaned_events")
            if isinstance(cleaned_events, list):
                summary["cleaned_file_events"].extend(
                    item for item in cleaned_events if isinstance(item, dict)
                )
            reasons = stats.get("skipped_reasons")
            if isinstance(reasons, dict):
                excluded_for_path = 0
                for reason, count in reasons.items():
                    summary["skipped_reasons"][str(reason)] = int(summary["skipped_reasons"].get(str(reason)) or 0) + int(count or 0)
                    summary["excluded_by_reason"][str(reason)] = int(summary["excluded_by_reason"].get(str(reason)) or 0) + int(count or 0)
                    if reason == "no_match":
                        summary["clean"] += int(count or 0)
                    elif reason == "unsupported_extension":
                        summary["unsupported"] += int(count or 0)
                    elif reason == "excluded_extension":
                        pass
                    elif reason not in {"already_scanned", "not_file"}:
                        summary["incomplete"] += int(count or 0)
                    if reason not in {"no_match", "already_scanned", "not_file", "excluded_extension"}:
                        excluded_for_path += int(count or 0)
                if excluded_for_path > 0:
                    summary["excluded_by_extension"][extension] = int(
                        summary["excluded_by_extension"].get(extension) or 0
                    ) + excluded_for_path
            summary["analyzed"] += int(stats.get("scanned") or 0)
            summary["incomplete"] += int(stats.get("analysis_incomplete") or 0)
            summary["incidents"] += int(stats.get("incident_candidates") or 0)
        self._outbox_prune_limits()
        drained = self._drain_outbox(max_items=int(self.config.get("outbox_drain_batch", DEFAULT_OUTBOX_DRAIN_BATCH)))
        if drained:
            logging.info("Outbox drained after scan_once: sent=%s", drained)
        remaining_outbox = (
            len(self._outbox_paths_for_task(scan_task_id))
            if scan_task_id
            else self._outbox_depth()
        )
        if summary["persistence_failed"] > 0:
            phase = "failed"
            jobs_pending = 0
        elif remaining_outbox > 0 or (not scan_task_id and summary["deferred"] > 0):
            phase = "agent_outbox"
            jobs_pending = summary["queued"] + remaining_outbox
        elif summary["queued"] > 0:
            phase = "server_processing"
            jobs_pending = summary["queued"]
        else:
            phase = "completed"
            jobs_pending = 0
        summary.update(
            {
                "local_clean": int(summary["clean"]),
                "local_incomplete": int(summary["incomplete"]),
                "phase": phase,
                "ingest_complete": phase in {"server_processing", "completed"},
                "jobs_total": summary["queued"] + summary["deferred"],
                "jobs_pending": jobs_pending,
                "jobs_done_clean": 0,
                "jobs_done_with_incident": 0,
                "jobs_failed": int(summary["persistence_failed"]),
                "outbox_pending": remaining_outbox,
                "dead_letter": self._dead_letter_depth(),
            }
        )
        if scan_task_id and phase == "agent_outbox":
            attached = self._attach_task_result_to_outbox(scan_task_id, summary)
            if attached < remaining_outbox:
                summary["ingest_complete"] = False
                logging.warning(
                    "Task result attached to only %s/%s outbox item(s), task_id=%s",
                    attached,
                    remaining_outbox,
                    scan_task_id,
                )
        self._persist_state()
        self._write_status(force=True)
        logging.info(
            "Scan completed: scanned=%s queued=%s skipped=%s deferred=%s deduped=%s force_rescan=%s phase=%s",
            summary["scanned"],
            summary["queued"],
            summary["skipped"],
            summary["deferred"],
            summary["deduped"],
            summary["force_rescan"],
            summary["phase"],
        )
        return summary

    def process_watchdog_queue(self, max_items: int) -> Dict[str, int]:
        batch: List[str] = []
        settle_sec = max(0.0, float(self.config.get("watchdog_settle_sec", 3.0) or 0.0))
        settle_cutoff = time.time() - settle_sec
        with self._lock:
            for raw, last_event_ts in list(self._pending_paths.items()):
                if len(batch) >= max_items:
                    break
                if last_event_ts > settle_cutoff:
                    continue
                del self._pending_paths[raw]
                batch.append(raw)

        summary = {"scanned": 0, "queued": 0, "skipped": 0, "deferred": 0, "deduped": 0}
        for raw in batch:
            stats = self._scan_path(Path(raw))
            summary["scanned"] += stats["scanned"]
            summary["queued"] += stats["queued"]
            summary["skipped"] += stats["skipped"]
            summary["deferred"] += stats["deferred"]
            summary["deduped"] += stats["deduped"]

        if batch:
            self._persist_state()
        return summary

    def _persist_state(self) -> None:
        _prune_state(self.state)
        if self._state_dirty:
            _save_state(self.state)
            self._state_dirty = False
        self._write_status(force=False)

    def heartbeat(self) -> None:
        try:
            self._process_pending_update()
        except Exception as exc:
            logging.warning("Pending update verify failed: %s", exc)

        metadata = {
            "mac_address": _mac_address(),
            "watchdog_enabled": bool(self._observer is not None),
            "analysis_version": ANALYSIS_VERSION,
            "ocr_page_limit": PDF_OCR_PAGE_LIMIT,
            "text_page_limit": PDF_TEXT_PAGE_LIMIT,
            "supported_formats": sorted(SUPPORTED_SCAN_EXTENSIONS),
            "outbox_depth": self._outbox_depth(),
            "dead_letter_depth": self._dead_letter_depth(),
        }
        metadata.update(self._ops_metadata())
        payload = {
            "agent_id": self.agent_id,
            "hostname": _hostname(),
            "branch": self.config["branch"],
            "ip_address": _primary_ip(),
            "version": AGENT_VERSION,
            "status": "online",
            "queue_pending": len(self._pending_paths) + self._outbox_depth(),
            "last_seen_at": int(time.time()),
            "metadata": metadata,
        }
        try:
            response = self._send("POST", self._url("heartbeat"), json=payload)
            if response.status_code >= 300:
                logging.warning("Heartbeat failed status=%s", response.status_code)
                self._last_error = f"Heartbeat failed status={response.status_code}"
            else:
                self._note_server_queue_from_response(response)
        except Exception as exc:
            logging.warning("Heartbeat error: %s", exc)
            self._last_error = f"Heartbeat error: {exc}"

    def _task_result(self, task_id: str, status_value: str, result: Optional[Dict[str, Any]] = None,
                     error_text: str = "", *, require_ack: bool = False) -> bool:
        payload = {
            "agent_id": self.agent_id,
            "status": status_value,
            "result": result or {},
            "error_text": error_text,
        }
        try:
            response = self._send("POST", self._url(f"tasks/{task_id}/result"), json=payload)
            if response.status_code >= 300:
                logging.warning("Task result failed task_id=%s status=%s", task_id, response.status_code)
                return False
            if require_ack:
                return response.status_code == 200 and _confirm_update_result(
                    task_id, status_value, result or {}, response.json()
                )
            return True
        except Exception as exc:
            logging.warning("Task result send error: %s", exc)
            return False

    def _sha256_file(self, path: Path) -> str:
        digest = hashlib.sha256()
        with path.open("rb") as handle:
            while True:
                chunk = handle.read(1024 * 1024)
                if not chunk:
                    break
                digest.update(chunk)
        return digest.hexdigest()

    def _resolve_powershell(self) -> str:
        system_root = str(os.environ.get("SystemRoot") or r"C:\Windows").strip() or r"C:\Windows"
        candidate = Path(system_root) / "System32" / "WindowsPowerShell" / "v1.0" / "powershell.exe"
        if candidate.is_file():
            return str(candidate)
        return "powershell.exe"

    def _download_with_resume(self, open_stream: Any, destination: Path, attempts: int = DOWNLOAD_ATTEMPTS) -> None:
        """Stream a package to ``destination``; a broken connection resumes with ``Range`` instead of starting over.

        Over a slow or flaky WAN link a 200 MB package often breaks mid-transfer (IncompleteRead / read timeout).
        A partial file is kept between attempts AND between task retries (the destination name is stamped
        with the package version); the caller verifies SHA-256 afterwards, so a resumed file that is wrong
        is still rejected and deleted.
        """
        last_error: Optional[BaseException] = None
        for attempt in range(1, max(1, int(attempts)) + 1):
            have = destination.stat().st_size if destination.exists() else 0
            headers = {"Range": f"bytes={have}-"} if have else {}
            try:
                with open_stream(headers) as response:
                    if response.status_code == 416:  # nothing left to send
                        return
                    if response.status_code >= 300:
                        raise RuntimeError(f"Package download failed status={response.status_code}")
                    mode = "ab" if (have and response.status_code == 206) else "wb"
                    with destination.open(mode) as handle:
                        for chunk in response.iter_content(chunk_size=1024 * 1024):
                            if chunk:
                                handle.write(chunk)
                return
            except (requests.RequestException, OSError) as exc:
                last_error = exc
                logging.warning("Package download interrupted attempt=%s/%s have=%s: %s", attempt, attempts, have, exc)
                if attempt < attempts:
                    time.sleep(min(60, 2 ** attempt))
        raise RuntimeError(f"Package download failed after {attempts} attempts: {last_error}")

    def _download_agent_package(self, msi_url: str, destination: Path) -> None:
        text = str(msi_url or "").strip()
        if not text:
            raise ValueError("msi_url is empty")

        # Relative path from scan API base (server injects "agent-package").
        if "://" not in text and not text.startswith("\\\\"):
            url = self._url(text)
            timeout = max(60, int(self.config["timeout"]))
            self._download_with_resume(
                lambda headers: self._send("GET", url, stream=True, timeout=timeout, headers=headers),
                destination,
            )
            return

        # UNC / local path copy.
        if text.startswith("\\\\") or (len(text) > 2 and text[1] == ":"):
            source = Path(text)
            if not source.is_file():
                raise FileNotFoundError(f"Package path not found: {source}")
            shutil.copy2(source, destination)
            return

        parsed = urlparse(text)
        if parsed.scheme in {"http", "https"}:
            timeout = max(60, int(self.config["timeout"]))
            self._download_with_resume(
                lambda headers: self.session.get(text, stream=True, timeout=timeout, headers=headers),
                destination,
            )
            return

        raise ValueError(f"Unsupported msi_url scheme: {text}")

    def _schedule_msi_install(self, msi_path: Path, log_path: Path, exit_code_path: Path) -> None:
        msi_literal = str(msi_path).replace("'", "''")
        log_literal = str(log_path).replace("'", "''")
        exit_literal = str(exit_code_path).replace("'", "''")
        # Wait inside a detached PowerShell process so the scan loop is not blocked,
        # but the exit code is persisted for the next heartbeat verify cycle.
        command = (
            "$ErrorActionPreference='SilentlyContinue'; "
            "Start-Sleep -Seconds 8; "
            f"$msi='{msi_literal}'; "
            f"$log='{log_literal}'; "
            f"$exitFile='{exit_literal}'; "
            "$p = Start-Process -FilePath 'msiexec.exe' "
            "-ArgumentList @('/i', $msi, '/qn', '/norestart', '/l*v', $log) "
            "-WindowStyle Hidden -Wait -PassThru; "
            "try { [IO.File]::WriteAllText($exitFile, [string]$p.ExitCode) } catch {}"
        )
        subprocess.Popen(
            [
                self._resolve_powershell(),
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-WindowStyle",
                "Hidden",
                "-Command",
                command,
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=CREATE_NO_WINDOW,
        )

    def run_self_update(self, payload: Dict[str, Any], *, task_id: str = "") -> Dict[str, Any]:
        msi_url = str(payload.get("msi_url") or "").strip()
        expected_sha = str(payload.get("msi_sha256") or "").strip().lower()
        expected_version = str(payload.get("expected_version") or "").strip()
        filename = str(payload.get("filename") or "HUB-IT-Agent-update.msi").strip() or "HUB-IT-Agent-update.msi"
        if not msi_url:
            raise ValueError("self_update payload missing msi_url")
        if not expected_sha or len(expected_sha) != 64:
            raise ValueError("self_update payload missing valid msi_sha256")

        work_dir = SELF_UPDATE_STAGING_DIR
        work_dir.mkdir(parents=True, exist_ok=True)
        safe_name = re.sub(r"[^\w.\-]+", "_", filename) or "HUB-IT-Agent-update.msi"
        if not safe_name.lower().endswith(".msi"):
            safe_name = f"{safe_name}.msi"
        msi_path = work_dir / safe_name
        stamp = int(time.time())
        log_path = work_dir / f"msiexec-{stamp}.log"
        exit_code_path = work_dir / f"msiexec-{stamp}.exitcode"

        logging.info(
            "Self-update download start url=%s expected_version=%s current=%s",
            msi_url,
            expected_version or "?",
            AGENT_VERSION,
        )
        self._download_agent_package(msi_url, msi_path)
        actual_sha = self._sha256_file(msi_path)
        if actual_sha != expected_sha:
            try:
                msi_path.unlink(missing_ok=True)
            except Exception:
                pass
            raise RuntimeError(
                f"Package SHA256 mismatch: expected={expected_sha} actual={actual_sha}"
            )

        self._schedule_msi_install(msi_path, log_path, exit_code_path)
        marker = {
            "task_id": str(task_id or "").strip(),
            "expected_version": expected_version,
            "previous_version": AGENT_VERSION,
            "msi_path": str(msi_path),
            "log_path": str(log_path),
            "exit_code_path": str(exit_code_path),
            "launched_at": stamp,
            "msi_sha256": actual_sha,
        }
        _write_update_marker(marker)
        logging.info("Self-update installer scheduled msi=%s log=%s", msi_path, log_path)
        return {
            "phase": "installer_launched",
            "installer_launched": True,
            "pending_update": True,
            "verified": False,
            "expected_version": expected_version,
            "previous_version": AGENT_VERSION,
            "current_version": AGENT_VERSION,
            "msi_sha256": actual_sha,
            "msi_path": str(msi_path),
            "log_path": str(log_path),
            "exit_code_path": str(exit_code_path),
        }

    def run_disable_message_probes(self) -> Dict[str, Any]:
        """Stop the Telegram/MAX probes (scheduled task + process) and keep them off across restarts.

        One-directional by design: this agent build only turns the probes off, it has no command that
        turns them back on remotely. Re-enabling is a local admin/MSI action, not a server task.
        """
        import agent_installer

        persisted = False
        try:
            install_dir = agent_installer.resolve_install_dir("")
            env_file_path = agent_installer.resolve_env_file_path(install_dir, "")
            existing = agent_installer.read_runtime_env_map(env_file_path, install_dir)
            existing["ITINV_TELEGRAM_PROBE_ENABLED"] = "0"
            existing["ITINV_MAX_PROBE_ENABLED"] = "0"
            agent_installer.upsert_env_file(env_file_path, existing)
            persisted = True
        except Exception as exc:
            logging.warning("Failed to persist probe-disabled flag to env file: %s", exc)

        stopped_tasks: List[str] = []
        for task_name in (agent_installer.TELEGRAM_PROBE_TASK_NAME, agent_installer.MAX_PROBE_TASK_NAME):
            try:
                agent_installer.stop_scheduled_task(task_name)
                stopped_tasks.append(task_name)
            except Exception as exc:
                logging.warning("Failed to stop scheduled task %s: %s", task_name, exc)

        stopped_pids: List[int] = []
        try:
            # Only the messenger probe processes: the full runtime set includes
            # this agent (and the sibling inventory agent), so a blunt kill
            # would abort the task before the result reaches the server.
            stopped_pids = agent_installer.stop_agent_processes(
                only_names=(
                    agent_installer.TELEGRAM_PROBE_EXECUTABLE_NAME,
                    agent_installer.MAX_PROBE_EXECUTABLE_NAME,
                ),
                skip_pid=os.getpid(),
            )
        except Exception as exc:
            logging.warning("Failed to stop probe processes: %s", exc)

        logging.info(
            "Message probes disabled: tasks=%s pids=%s persisted=%s", stopped_tasks, stopped_pids, persisted
        )
        return {
            "phase": "disabled",
            "stopped_tasks": stopped_tasks,
            "stopped_pids": stopped_pids,
            "persisted": persisted,
        }

    def run_rotate_key(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """Persist per-agent API keys to the agent env file and switch this process in-memory.

        The caller reports ``completed`` and then schedules an agent-task restart: the scan
        sidecar lives inside ITInventAgent.exe, so every module re-reads env only after the
        process is recycled. The shared env file carries both ``ITINV_AGENT_API_KEY`` and
        ``SCAN_AGENT_API_KEY`` for the whole agent bundle on the machine.
        """
        import agent_installer

        itinv_key = str(payload.get("itinv_api_key") or "").strip()
        scan_key = str(payload.get("scan_api_key") or "").strip()
        if not itinv_key and not scan_key:
            raise ValueError("rotate_key payload must contain itinv_api_key and/or scan_api_key")
        for field, key in (("itinv_api_key", itinv_key), ("scan_api_key", scan_key)):
            if key and len(key) < 32:
                raise ValueError(f"rotate_key: {field} is too short")

        updates: Dict[str, str] = {}
        if itinv_key:
            updates["ITINV_AGENT_API_KEY"] = itinv_key
        if scan_key:
            updates["SCAN_AGENT_API_KEY"] = scan_key

        install_dir = agent_installer.resolve_install_dir("")
        explicit_env = str(os.getenv("ITINV_AGENT_ENV_FILE", "") or "").strip()
        env_file_path = agent_installer.resolve_env_file_path(install_dir, explicit_env)
        existing = agent_installer.read_runtime_env_map(env_file_path, install_dir)
        existing.update(updates)
        agent_installer.upsert_env_file(env_file_path, existing)

        extra_env_paths: List[str] = []
        scan_env = str(os.getenv("SCAN_AGENT_ENV_FILE", "") or "").strip()
        if scan_env and scan_key:
            scan_env_path = Path(scan_env)
            if scan_env_path != env_file_path:
                scan_existing = agent_installer.read_env_map(scan_env_path)
                scan_existing["SCAN_AGENT_API_KEY"] = scan_key
                agent_installer.upsert_env_file(scan_env_path, scan_existing)
                extra_env_paths.append(str(scan_env_path))

        for env_name, key in updates.items():
            os.environ[env_name] = key
        if scan_key:
            self.config["api_key"] = scan_key
            self.session.headers.update({"X-API-Key": scan_key})

        logging.info(
            "API key rotation persisted env=%s keys=%s", env_file_path, sorted(updates)
        )
        return {
            "phase": "rotated",
            "persisted": True,
            "env_file": str(env_file_path),
            "extra_env_files": extra_env_paths,
            "keys_updated": sorted(updates),
        }

    def _schedule_agent_restart(self, delay_sec: int = 8) -> None:
        """End and re-run the agent scheduled task from a detached PowerShell.

        Gives the task-result POST time to flush before this process is killed; a missing
        task (dev/manual runs) is a no-op — the in-memory key switch already covers it.
        """
        command = (
            "$ErrorActionPreference='SilentlyContinue'; "
            f"Start-Sleep -Seconds {int(delay_sec)}; "
            "$tasks = @('HUB-IT Agent','IT-Invent Agent'); "
            "foreach ($t in $tasks) { schtasks.exe /End /TN $t | Out-Null }; "
            "Start-Sleep -Seconds 2; "
            "foreach ($t in $tasks) { schtasks.exe /Run /TN $t | Out-Null }"
        )
        subprocess.Popen(
            [
                self._resolve_powershell(),
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-WindowStyle",
                "Hidden",
                "-Command",
                command,
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=CREATE_NO_WINDOW,
        )

    def run_install_package(self, payload: Dict[str, Any], *, task_id: str = "") -> Dict[str, Any]:
        """Download, verify and silently install a server-approved package; returns the task result."""
        package_id = str(payload.get("package_id") or "").strip().lower()
        url = str(payload.get("url") or "").strip()
        expected_sha = str(payload.get("sha256") or "").strip().lower()
        kind = str(payload.get("kind") or "").strip().lower()
        version = str(payload.get("version") or "").strip()
        display_name = str(payload.get("display_name") or "").strip()
        filename = str(payload.get("filename") or "").strip()
        raw_args = payload.get("args") if isinstance(payload.get("args"), list) else []
        args = [str(item) for item in raw_args if isinstance(item, str) and item.strip()]

        if not INSTALL_PACKAGE_ID_RE.match(package_id):
            raise ValueError("install_package: invalid package_id")
        # Only the server-relative download path is accepted: the task can never point the agent elsewhere.
        if not url.startswith("install-package?") or "://" in url or "\\" in url:
            raise ValueError("install_package: url must be a server-relative install-package path")
        if len(expected_sha) != 64 or any(ch not in "0123456789abcdef" for ch in expected_sha):
            raise ValueError("install_package: missing valid sha256")
        if kind not in {"msi", "exe"}:
            raise ValueError("install_package: unsupported kind")

        before = _installed_program_version(display_name) if display_name else ""
        if version and before and _version_key(before) >= _version_key(version):
            return {
                "phase": "already_installed",
                "package_id": package_id,
                "installed_version": before,
                "expected_version": version,
                "verified": True,
            }

        INSTALL_STAGING_DIR.mkdir(parents=True, exist_ok=True)
        safe_name = re.sub(r"[^\w.\-]+", "_", filename) or f"{package_id}.{kind}"
        installer = INSTALL_STAGING_DIR / safe_name
        stamp = int(time.time())
        log_path = INSTALL_STAGING_DIR / f"{package_id}-{stamp}.log"
        logging.info("Install package start id=%s version=%s task=%s", package_id, version or "?", task_id)
        keep_partial = False
        try:
            try:
                self._download_agent_package(url, installer)
            except Exception:
                # A partial file survives the failed task so the next retry resumes with
                # Range instead of re-downloading everything on a slow link.
                keep_partial = installer.is_file() and installer.stat().st_size > 0
                raise
            actual_sha = self._sha256_file(installer)
            if actual_sha != expected_sha:
                # Corrupt or stale bytes: drop the file so the next retry restarts cleanly
                # instead of resuming the same bad content forever.
                installer.unlink(missing_ok=True)
                raise RuntimeError(f"Package SHA256 mismatch: expected={expected_sha} actual={actual_sha}")
            completed = subprocess.run(
                _build_install_command(kind, installer, args, log_path),
                capture_output=True,
                timeout=INSTALL_TIMEOUT_SEC,
                creationflags=CREATE_NO_WINDOW,
                check=False,
            )
        except subprocess.TimeoutExpired as exc:
            raise RuntimeError(f"Installer did not finish within {INSTALL_TIMEOUT_SEC}s") from exc
        finally:
            if not keep_partial:
                try:
                    installer.unlink(missing_ok=True)
                except Exception:
                    pass

        exit_code = int(completed.returncode)
        after = _installed_program_version(display_name) if display_name else ""
        verified = bool(version and after and _version_key(after) >= _version_key(version))
        result = {
            "phase": "installed" if exit_code in INSTALL_SUCCESS_EXIT_CODES else "failed",
            "package_id": package_id,
            "exit_code": exit_code,
            "previous_version": before,
            "installed_version": after,
            "expected_version": version,
            "verified": verified,
            "reboot_required": exit_code in {1641, 3010},
            "log_path": str(log_path) if kind == "msi" else "",
        }
        logging.info("Install package done id=%s exit=%s installed=%s", package_id, exit_code, after or "?")
        return result

    def poll_tasks(self) -> None:
        try:
            response = self._send("GET", self._url("tasks/poll"), params={"agent_id": self.agent_id, "limit": 10})
            if response.status_code >= 300:
                logging.warning("Task poll failed status=%s", response.status_code)
                return
            data = response.json() if response.content else {}
        except Exception as exc:
            logging.warning("Task poll error: %s", exc)
            return

        tasks = data.get("tasks") if isinstance(data, dict) else []
        if not isinstance(tasks, list):
            return

        for task in tasks:
            task_id = str(task.get("task_id") or "").strip()
            command = str(task.get("command") or "").strip().lower()
            payload = task.get("payload") if isinstance(task.get("payload"), dict) else {}
            force_rescan = _to_bool(payload.get("force_rescan"), default=False)
            pattern_ids = _normalize_pattern_ids(payload.get("agent_pattern_ids"))
            scan_extensions = _normalize_scan_extensions(payload.get("scan_extensions"))
            if not task_id:
                continue

            if command == "self_update":
                if _disputed_update_path(task_id).exists():
                    continue
                if SELF_UPDATE_MARKER_PATH.exists():
                    pending = _read_update_marker()
                    if not pending or pending.get("task_id") != task_id:
                        self._task_result(task_id, "failed", error_text="pending_update_exists")
                    continue
                self._task_result(
                    task_id,
                    "acknowledged",
                    result={
                        "phase": "downloading",
                        "expected_version": str(payload.get("expected_version") or "").strip(),
                        "current_version": AGENT_VERSION,
                        "verified": False,
                        "pending_update": True,
                    },
                )
                try:
                    stats = self.run_self_update(payload, task_id=task_id)
                    # Keep task active until heartbeat verifies MSI exit + agent version.
                    self._task_result(task_id, "acknowledged", result=stats)
                except Exception as exc:
                    logging.exception("Self-update failed task_id=%s", task_id)
                    self._task_result(task_id, "failed", error_text=str(exc))
                continue

            if command == "disable_message_probes":
                self._task_result(task_id, "acknowledged", result={"phase": "disabling"})
                try:
                    stats = self.run_disable_message_probes()
                    self._task_result(task_id, "completed", result=stats)
                except Exception as exc:
                    logging.exception("Disable message probes failed task_id=%s", task_id)
                    self._task_result(task_id, "failed", error_text=str(exc))
                continue

            if command == "rotate_key":
                self._task_result(task_id, "acknowledged", result={"phase": "rotating"})
                try:
                    stats = self.run_rotate_key(payload)
                    self._task_result(task_id, "completed", result=stats)
                    # Reported before the scheduled task recycle kills this process.
                    self._schedule_agent_restart()
                except Exception as exc:
                    logging.exception("Key rotation failed task_id=%s", task_id)
                    self._task_result(task_id, "failed", error_text=str(exc))
                continue

            if command == "install_package":
                self._task_result(task_id, "acknowledged", result={"phase": "installing", "package_id": str(payload.get("package_id") or "")})
                try:
                    stats = self.run_install_package(payload, task_id=task_id)
                    if stats.get("phase") == "failed":
                        self._task_result(task_id, "failed", result=stats, error_text=f"installer_exit_{stats.get('exit_code')}")
                    else:
                        self._task_result(task_id, "completed", result=stats)
                except Exception as exc:
                    logging.exception("Install package failed task_id=%s", task_id)
                    self._task_result(task_id, "failed", error_text=str(exc))
                continue

            self._task_result(
                task_id,
                "acknowledged",
                result={
                    "phase": "local_scan",
                    "ingest_complete": False,
                    "scanned": 0,
                    "queued": 0,
                    "skipped": 0,
                    "deferred": 0,
                    "deduped": 0,
                    "deleted_from_state": 0,
                    "force_rescan": force_rescan,
                    "agent_pattern_ids": pattern_ids,
                    "scan_extensions": scan_extensions,
                    "jobs_total": 0,
                    "jobs_pending": 0,
                    "jobs_done_clean": 0,
                    "jobs_done_with_incident": 0,
                    "jobs_failed": 0,
                },
            )
            try:
                if command == "ping":
                    self._task_result(task_id, "completed", result={"pong": int(time.time())})
                elif command == "scan_now":
                    scan_kwargs: Dict[str, Any] = {"force_rescan": force_rescan}
                    if pattern_ids is not None:
                        scan_kwargs["pattern_ids"] = pattern_ids
                    if scan_extensions is not None:
                        scan_kwargs["scan_extensions"] = scan_extensions
                    stats = self.run_scan_once(scan_task_id=task_id, **scan_kwargs)
                    phase = str(stats.get("phase") or "").strip().lower()
                    if phase == "completed":
                        self._task_result(task_id, "completed", result=stats)
                    elif phase == "failed":
                        self._task_result(task_id, "failed", result=stats, error_text="OUTBOX_PERSISTENCE_FAILED")
                    else:
                        self._task_result(task_id, "acknowledged", result=stats)
                else:
                    self._task_result(task_id, "failed", error_text=f"Unsupported command: {command}")
            except Exception as exc:
                self._task_result(task_id, "failed", error_text=str(exc))

    def refresh_roots(self, force: bool = False) -> None:
        new_roots = list(_iter_target_roots(self.config.get("extra_roots", "")))
        if force or {_norm_path(path) for path in new_roots} != {_norm_path(path) for path in self._roots}:
            self._roots = new_roots
            if self._observer is not None:
                self._restart_watchdog()

    def _stop_watchdog(self) -> None:
        if self._observer is None:
            return
        try:
            self._observer.stop()
            self._observer.join(timeout=5)
        except Exception as exc:
            logging.warning("Watchdog stop failed: %s", exc)
        self._observer = None

    def _restart_watchdog(self) -> None:
        self._stop_watchdog()
        self._start_watchdog()

    def _start_watchdog(self) -> None:
        if not self.config.get("watchdog_enabled", True):
            return
        if Observer is None:
            logging.warning("watchdog is not installed; real-time mode disabled")
            return
        if not self._roots:
            return

        observer = Observer()
        handler = _PathEventHandler(self)
        watched = 0
        for root in self._roots:
            try:
                observer.schedule(handler, str(root), recursive=True)
                watched += 1
            except Exception as exc:
                logging.warning("Watchdog schedule failed for %s: %s", root, exc)
        if watched == 0:
            return
        observer.start()
        self._observer = observer
        logging.info("Watchdog started for %s roots", watched)

    def run_forever(self) -> None:
        self.refresh_roots(force=True)
        try:
            self._process_pending_update()
        except Exception as exc:
            logging.warning("Startup update verify failed: %s", exc)
        if self.config["run_scan_on_start"]:
            self.run_scan_once()
        self._start_watchdog()

        next_poll_ts = 0.0
        next_drain_ts = 0.0
        next_roots_refresh_ts = 0.0

        try:
            while True:
                now = time.time()

                if now >= next_poll_ts:
                    self.heartbeat()
                    self.poll_tasks()
                    self._outbox_prune_limits()
                    try:
                        self._dead_letter_prune_limits()
                    except Exception as exc:  # housekeeping must never stop the poll loop
                        logging.warning("Dead-letter prune error: %s", exc)
                    requeued = self._requeue_dead_letter(
                        max_items=int(self.config.get("outbox_requeue_batch", DEFAULT_OUTBOX_REQUEUE_BATCH))
                    )
                    if requeued:
                        logging.info("Dead-letter requeued on heartbeat cycle: count=%s", requeued)
                    poll_jitter = random.randint(0, int(self.config.get("poll_jitter_sec", 0) or 0))
                    next_poll_ts = now + self._effective_poll_interval() + poll_jitter

                if now >= next_drain_ts:
                    if self._outbox_depth() > 0:
                        mode_before = self._outbox_mode()
                        drained = self._drain_outbox()
                        if drained:
                            logging.info(
                                "Outbox drained: sent=%s mode=%s server_queue_pending=%s",
                                drained,
                                self._outbox_mode(),
                                self._server_queue_pending,
                            )
                        elif mode_before != self._outbox_mode():
                            logging.info(
                                "Outbox mode switched to %s (server_queue_pending=%s)",
                                self._outbox_mode(),
                                self._server_queue_pending,
                            )
                    next_drain_ts = now + self._effective_drain_interval()

                if now >= next_roots_refresh_ts:
                    self.refresh_roots(force=False)
                    next_roots_refresh_ts = now + self.config["roots_refresh_sec"]

                summary = self.process_watchdog_queue(max_items=self.config["watchdog_batch_size"])
                if summary["scanned"] or summary["queued"] or summary["deferred"]:
                    logging.info(
                        "Watchdog batch: scanned=%s queued=%s skipped=%s deferred=%s",
                        summary["scanned"],
                        summary["queued"],
                        summary["skipped"],
                        summary["deferred"],
                    )
                    self._outbox_prune_limits()
                    drained = self._drain_outbox()
                    if drained:
                        logging.info("Outbox drained after watchdog batch: sent=%s", drained)
                    next_drain_ts = now + self._effective_drain_interval()

                if self._state_dirty and int(now) % 15 == 0:
                    self._persist_state()
                else:
                    self._write_status(force=False)

                time.sleep(1)
        finally:
            self._persist_state()
            self._write_status(force=True)
            self._stop_watchdog()


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="HUB-IT Scan Agent")
    parser.add_argument("--once", action="store_true", help="Run one scan and exit")
    parser.add_argument("--heartbeat", action="store_true", help="Send heartbeat and exit")
    parser.add_argument("--no-watchdog", action="store_true", help="Disable watchdog for current run")
    return parser.parse_args()


def main() -> int:
    loaded_env_sources = bootstrap_env_from_files()
    setup_logging()
    args = parse_args()
    config = _read_env()
    if args.no_watchdog:
        config["watchdog_enabled"] = False
    if config.get("low_priority", False):  # _read_env() sets it (default on); stubbed configs stay untouched
        _lower_process_priority()
    logging.info(
        "Scan agent started, server=%s outbox_max_items=%s outbox_max_age_days=%s outbox_max_total_mb=%s low_priority=%s",
        config["server_base"],
        config["outbox_max_items"],
        config["outbox_max_age_days"],
        config["outbox_max_total_mb"],
        _LOW_PRIORITY_APPLIED,
    )
    if loaded_env_sources:
        logging.info("Loaded .env sources for scan agent: %s", "; ".join(loaded_env_sources))

    if not str(config.get("api_key") or "").strip():
        logging.error("Scan agent API key is not configured. Set SCAN_AGENT_API_KEY explicitly.")
        return 1

    agent = ScanAgent(config)
    if not agent.pattern_defs:
        logging.warning("No strict patterns loaded; text/pdf-text files will be skipped until patterns file is fixed")
    if args.heartbeat:
        agent.heartbeat()
        return 0
    if args.once:
        stats = agent.run_scan_once()
        logging.info("One-shot scan done: %s", stats)
        return 0

    agent.run_forever()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
