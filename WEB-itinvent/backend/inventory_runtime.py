from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import time
from datetime import datetime
from typing import Annotated, Any, Dict, List, Literal, Optional, Tuple

from pydantic import BaseModel, Field, StrictBool, StrictInt

from backend.appdb.db import ensure_app_schema_initialized, get_app_database_url, is_app_database_configured
from backend.appdb.inventory_store import AppInventoryStore
from backend.services import (inventory_health, inventory_identity, inventory_refresh, inventory_smart,
                              inventory_software_history, inventory_tasks)
from backend.services.inventory_identity import IdentityConflict, InventoryPayloadError
from local_store import get_local_store

logger = logging.getLogger(__name__)


def _env_positive_int(name: str, default: int, minimum: int) -> int:
    raw = str(os.getenv(name, str(default)) or "").strip()
    try:
        return max(int(raw), int(minimum))
    except Exception:
        return max(int(default), int(minimum))


INVENTORY_FILE = "agent_inventory_cache.json"
CHANGES_FILE = "agent_inventory_changes.json"
HISTORY_RETENTION_DAYS = 90
CHANGES_WINDOW_DAYS = 30

ONLINE_MAX_AGE_SECONDS = 12 * 60
STALE_MAX_AGE_SECONDS = 60 * 60
OUTLOOK_ALLOWED_STATUS = {"ok", "warning", "critical", "unknown"}
OUTLOOK_ALLOWED_CONFIDENCE = {"high", "medium", "low"}
OUTLOOK_ALLOWED_SOURCE = {"user_helper_com", "system_scan", "none"}
INVENTORY_HEARTBEAT_DEFER_WINDOW_SECONDS = _env_positive_int(
    "ITINV_INVENTORY_HEARTBEAT_DEFER_WINDOW_SECONDS",
    default=_env_positive_int(
        "ITINV_INVENTORY_HEARTBEAT_WRITE_INTERVAL_SECONDS",
        default=600,
        minimum=15,
    ),
    minimum=15,
)
# Agent clock is not authoritative: a forged future timestamp would freeze the
# host card forever (every real report would be dropped as "stale").
INVENTORY_MAX_CLOCK_SKEW_SECONDS = 300
# A compromised endpoint key must not be able to turn one report into unbounded
# projection rows/index writes. The bound is configurable for exceptional fleets.
INVENTORY_SOFTWARE_MAX_ITEMS = _env_positive_int("ITINV_INVENTORY_SOFTWARE_MAX_ITEMS", default=5000, minimum=100)



def configure_runtime_hooks(**overrides: Any) -> None:
    for key, value in overrides.items():
        if value is not None:
            globals()[key] = value


AccountTime = Annotated[StrictInt, Field(gt=0, le=253402300799)]
PolicyNumber = Annotated[StrictInt, Field(ge=0, le=65535)]
PolicyField = Literal["MinPasswordLength", "PasswordProperties", "MinPasswordAge", "MaxPasswordAge",
                      "PasswordHistoryLength"]


class PasswordPolicyChange(BaseModel):
    at: AccountTime
    fields: List[PolicyField] = Field(min_length=1, max_length=5)


class WindowsAccountPolicy(BaseModel):
    domain_joined: Optional[StrictBool] = None
    auto_logon: Optional[StrictBool] = None
    min_length: Optional[PolicyNumber] = None
    complexity: Optional[StrictBool] = None
    min_age_days: Optional[PolicyNumber] = None
    max_age_days: Optional[PolicyNumber] = None
    history_length: Optional[PolicyNumber] = None
    lockout_threshold: Optional[PolicyNumber] = None
    lockout_minutes: Optional[PolicyNumber] = None
    reset_minutes: Optional[PolicyNumber] = None
    security_log: Literal["read", "limited", "unavailable"] = "unavailable"
    password_changes: List[PasswordPolicyChange] = Field(default_factory=list, max_length=10)
    laps_log: Literal["read", "unavailable"] = "unavailable"
    laps_cycle_at: Optional[AccountTime] = None
    laps_cycle_ok: Optional[StrictBool] = None
    laps_rotation_at: Optional[AccountTime] = None


class WindowsAccount(BaseModel):
    name: str = Field(min_length=1, max_length=256)
    kind: Literal["local", "domain"]
    enabled: Optional[StrictBool] = None
    direct_admin: Optional[StrictBool] = None
    password_required: Optional[StrictBool] = None
    password_expires: Optional[StrictBool] = None
    password_last_set: Optional[AccountTime] = None
    password_expires_at: Optional[AccountTime] = None
    created_at: Optional[AccountTime] = None
    last_logon_at: Optional[AccountTime] = None
    locked: Optional[StrictBool] = None
    may_change_password: Optional[StrictBool] = None
    password_changeable_at: Optional[AccountTime] = None
    account_expires_at: Optional[AccountTime] = None
    profile_used_at: Optional[AccountTime] = None
    account_changes: Optional[List[AccountTime]] = Field(None, max_length=5)


class WindowsAccounts(BaseModel):
    items: List[WindowsAccount] = Field(max_length=256)
    partial: StrictBool = False
    policy: Optional[WindowsAccountPolicy] = None


class InventoryPayload(BaseModel):
    hostname: str
    system_serial: Optional[str] = "Unknown"
    mac_address: str
    current_user: Optional[str] = ""
    user_login: Optional[str] = ""
    user_full_name: Optional[str] = ""
    ip_primary: Optional[str] = ""
    ip_list: Optional[List[str]] = None
    cpu_model: Optional[str] = "Unknown"
    ram_gb: Optional[float] = None
    monitors: Optional[List[Dict[str, Any]]] = None
    logical_disks: Optional[List[Dict[str, Any]]] = None
    storage: Optional[List[Dict[str, Any]]] = None
    report_type: Optional[str] = "full_snapshot"
    last_seen_at: Optional[int] = None
    last_full_snapshot_at: Optional[int] = None
    os_info: Optional[Dict[str, Any]] = None
    network: Optional[Dict[str, Any]] = None
    health: Optional[Dict[str, Any]] = None
    uptime_seconds: Optional[int] = None
    cpu_load_percent: Optional[float] = None
    ram_used_percent: Optional[float] = None
    last_reboot_at: Optional[int] = None
    security: Optional[Dict[str, Any]] = None
    updates: Optional[Dict[str, Any]] = None
    outlook: Optional[Dict[str, Any]] = None
    user_profile_sizes: Optional[Dict[str, Any]] = None
    windows_accounts: Optional[WindowsAccounts] = None
    agent_runtime: Optional[Dict[str, Any]] = None
    ops_health: Optional[Dict[str, Any]] = None
    software_inventory: Optional[Dict[str, Any]] = None
    hardware_passport: Optional[Dict[str, Any]] = None
    usb_devices: Optional[Dict[str, Any]] = None
    timestamp: int


def _api_key_fingerprint(value: Optional[str]) -> str:
    raw = str(value or "").strip()
    if not raw:
        return "none"
    digest = hashlib.sha256(raw.encode("utf-8", errors="ignore")).hexdigest()
    return digest[:12]


def _load_agent_api_keys() -> List[str]:
    keys: List[str] = []
    ring_raw = str(os.getenv("ITINV_AGENT_API_KEYS", "") or "").strip()
    if ring_raw:
        for row in ring_raw.split(","):
            key = str(row or "").strip()
            if key and key not in keys:
                keys.append(key)

    legacy_key = str(os.getenv("ITINV_AGENT_API_KEY", "") or "").strip()
    if legacy_key and legacy_key not in keys:
        keys.append(legacy_key)
    return keys


def _load_bound_agent_keys() -> Dict[str, str]:
    """Per-computer bindings: ``INVENTORY_AGENT_API_KEYS="host-a=keyA, host-b=keyB"``.

    A bound key is accepted only for its own ``hostname``/``computer_name``; the shared
    ring keys stay valid for every computer until the fleet is migrated and the ring
    is removed.
    """
    bound: Dict[str, str] = {}
    raw = str(os.getenv("INVENTORY_AGENT_API_KEYS", "") or "").strip()
    for row in raw.split(","):
        row = row.strip()
        if not row or "=" not in row:
            continue
        name, _, key = row.partition("=")
        name = name.strip()
        key = key.strip()
        if name and key:
            bound[name] = key
    return bound


def _bound_agent_name_for_key(
    candidate: Optional[str], *, raise_on_error: bool = False
) -> str:
    """The computer a per-agent key is bound to; ``""`` for ring/invalid keys."""
    token = str(candidate or "").strip()
    if not token:
        return ""
    for name, bound_key in _load_bound_agent_keys().items():
        if bound_key == token:
            return name
    # DB store (app.agent_api_keys) holds auto-enrolled bindings beyond the env map.
    try:
        from backend.appdb import agent_api_keys
        from backend.appdb.db import get_app_engine

        if is_app_database_configured():
            return agent_api_keys.lookup_name_by_key(
                get_app_engine(), token, raise_on_error=raise_on_error
            )
    except Exception:
        if raise_on_error:
            raise
    return ""


def _is_valid_agent_api_key(candidate: Optional[str]) -> bool:
    token = str(candidate or "").strip()
    if not token:
        return False
    return token in _load_agent_api_keys() or bool(_bound_agent_name_for_key(token))


def _bound_identity_matches(bound_name: str, claimed_name: Optional[str]) -> bool:
    """Case-insensitive exact hostname match — Windows computer names are case-insensitive.

    NetBIOS truncation is not treated as identity equivalence: two long hostnames
    may share the same 15-character prefix, so accepting prefixes would allow one
    enrolled machine to satisfy another machine's binding. Agents must report the
    same canonical hostname that was enrolled.
    """
    bound = str(bound_name or "").strip().casefold()
    claimed = str(claimed_name or "").strip().casefold()
    return bool(bound and claimed and bound == claimed)


def _model_dump(payload: InventoryPayload) -> Dict[str, Any]:
    if hasattr(payload, "model_dump"):
        return payload.model_dump(exclude_unset=True)
    return payload.dict(exclude_unset=True)


def _to_int(value: Any, default: int = 0) -> int:
    try:
        return int(value)
    except Exception:
        return default


def _to_float(value: Any, default: Optional[float] = None) -> Optional[float]:
    try:
        return float(value)
    except Exception:
        return default


def _normalize_text(value: Any) -> str:
    return str(value or "").replace("\x00", "").strip()


def _cyrillic_score(value: str) -> int:
    text = _normalize_text(value)
    cyr_count = len(re.findall(r"[А-Яа-яЁё]", text))
    mojibake_count = len(re.findall(r"[ЉЊЋЌЍЎџ®§«»ўЄЁ©…†‡‰™‹›№]", text))
    return cyr_count - (mojibake_count * 2)


def _repair_cp866_mojibake(value: Any) -> str:
    text = _normalize_text(value)
    if not text:
        return ""
    if not re.search(r"[ЉЊЋЌЍЎџ®§«»ўЄЁ©…†‡‰™‹›№]", text):
        return text
    try:
        candidate = text.encode("cp1251").decode("cp866")
    except Exception:
        return text
    if _cyrillic_score(candidate) >= _cyrillic_score(text) + 3:
        return candidate
    return text


def _normalize_person_name(value: Any) -> str:
    return _repair_cp866_mojibake(value)


def _normalize_mac(value: Any) -> str:
    return re.sub(r"[^0-9A-Fa-f]", "", _normalize_text(value)).upper()


def _normalize_login(value: Any) -> str:
    return _normalize_text(value)


def _normalize_report_type(value: Optional[str]) -> str:
    normalized = str(value or "").strip().lower()
    if normalized == "heartbeat":
        return "heartbeat"
    return "full_snapshot"


def _extract_mac_candidates(value: Any) -> List[str]:
    text = _normalize_text(value)
    if not text:
        return []
    matches = re.findall(
        r"(?:[0-9A-Fa-f]{2}(?:[:-])){5}[0-9A-Fa-f]{2}|[0-9A-Fa-f]{12}|[0-9A-Fa-f]{4}\.[0-9A-Fa-f]{4}\.[0-9A-Fa-f]{4}",
        text,
    )
    out: List[str] = []
    for raw in matches:
        normalized = _normalize_mac(raw)
        if len(normalized) != 12:
            continue
        if normalized not in out:
            out.append(normalized)
    return out


def _extract_first_ipv4(value: Any) -> str:
    text = _normalize_text(value)
    if not text:
        return ""
    match = re.search(r"\b\d{1,3}(?:\.\d{1,3}){3}\b", text)
    return match.group(0) if match else ""


def _dedupe_strings(values: List[Any]) -> List[str]:
    out: List[str] = []
    seen = set()
    for raw in values or []:
        value = _normalize_text(raw)
        if not value or value in seen:
            continue
        seen.add(value)
        out.append(value)
    return out


def _extract_ip_fields(record: Dict[str, Any]) -> Tuple[str, List[str]]:
    candidate_list = record.get("ip_list")
    if not isinstance(candidate_list, list):
        candidate_list = []

    if not candidate_list:
        network = record.get("network") if isinstance(record.get("network"), dict) else {}
        network_ipv4 = network.get("active_ipv4") if isinstance(network.get("active_ipv4"), list) else []
        candidate_list = list(network_ipv4)

    ip_list = _dedupe_strings(candidate_list)
    ip_primary = _normalize_text(record.get("ip_primary"))
    if not ip_primary and ip_list:
        ip_primary = ip_list[0]
    if ip_primary and ip_primary not in ip_list:
        ip_list.insert(0, ip_primary)
    return ip_primary, ip_list


def _ensure_identity_fields(record: Dict[str, Any]) -> None:
    user_login = _normalize_login(record.get("user_login") or record.get("current_user"))
    user_full_name = _normalize_person_name(record.get("user_full_name"))
    record["user_login"] = user_login
    record["current_user"] = user_login
    record["user_full_name"] = user_full_name

    ip_primary, ip_list = _extract_ip_fields(record)
    record["ip_primary"] = ip_primary
    record["ip_list"] = ip_list


def _ensure_runtime_fields(record: Dict[str, Any]) -> None:
    health = record.get("health") if isinstance(record.get("health"), dict) else {}

    cpu_value = _to_float(record.get("cpu_load_percent"), default=None)
    if cpu_value is None:
        cpu_value = _to_float(health.get("cpu_load_percent"), default=None)
    if cpu_value is not None:
        cpu_value = round(cpu_value, 1)
        record["cpu_load_percent"] = cpu_value
        health["cpu_load_percent"] = cpu_value

    ram_value = _to_float(record.get("ram_used_percent"), default=None)
    if ram_value is None:
        ram_value = _to_float(health.get("ram_used_percent"), default=None)
    if ram_value is not None:
        ram_value = round(ram_value, 1)
        record["ram_used_percent"] = ram_value
        health["ram_used_percent"] = ram_value

    uptime_value = _to_int(record.get("uptime_seconds"), default=-1)
    if uptime_value < 0:
        uptime_value = _to_int(health.get("uptime_seconds"), default=-1)
    if uptime_value >= 0:
        record["uptime_seconds"] = uptime_value
        health["uptime_seconds"] = uptime_value

    last_reboot_at = _to_int(
        record.get("last_reboot_at") or health.get("last_reboot_at") or health.get("boot_time"),
        default=0,
    )
    if last_reboot_at > 0:
        record["last_reboot_at"] = last_reboot_at
        health["boot_time"] = last_reboot_at
        health["last_reboot_at"] = last_reboot_at
        if not _normalize_text(health.get("last_reboot_iso")):
            health["last_reboot_iso"] = datetime.fromtimestamp(last_reboot_at).isoformat()

    record["health"] = health


def _normalize_outlook_store(raw: Any) -> Optional[Dict[str, Any]]:
    if not isinstance(raw, dict):
        return None
    path = _normalize_text(raw.get("path"))
    if not path:
        return None
    store_type = _normalize_text(raw.get("type")).lower()
    if not store_type:
        suffix = os.path.splitext(path)[1].lower()
        if suffix == ".ost":
            store_type = "ost"
        elif suffix == ".pst":
            store_type = "pst"
        else:
            store_type = suffix.lstrip(".")
    return {
        "path": path,
        "type": store_type,
        "size_bytes": max(0, _to_int(raw.get("size_bytes"), 0)),
        "last_modified_at": max(0, _to_int(raw.get("last_modified_at"), 0)),
    }


def _normalize_outlook_payload(raw: Any) -> Dict[str, Any]:
    base: Dict[str, Any] = {
        "collected_at": _to_int(time.time(), 0),
        "source": "none",
        "confidence": "low",
        "status": "unknown",
        "threshold_warning_bytes": 45 * (1024 ** 3),
        "threshold_critical_bytes": 49 * (1024 ** 3),
        "active_store": None,
        "active_stores": [],
        "active_candidate": None,
        "archives": [],
        "largest_file_path": "",
        "largest_file_size_bytes": 0,
        "total_outlook_size_bytes": 0,
    }
    if not isinstance(raw, dict):
        return base

    source = _normalize_text(raw.get("source")).lower()
    confidence = _normalize_text(raw.get("confidence")).lower()
    status = _normalize_text(raw.get("status")).lower()
    if source not in OUTLOOK_ALLOWED_SOURCE:
        source = "none"
    if confidence not in OUTLOOK_ALLOWED_CONFIDENCE:
        confidence = "low"
    if status not in OUTLOOK_ALLOWED_STATUS:
        status = "unknown"

    warning_bytes = max(1, _to_int(raw.get("threshold_warning_bytes"), base["threshold_warning_bytes"]))
    critical_bytes = max(warning_bytes, _to_int(raw.get("threshold_critical_bytes"), base["threshold_critical_bytes"]))

    active_store = _normalize_outlook_store(raw.get("active_store"))
    active_stores: List[Dict[str, Any]] = []
    active_stores_raw = raw.get("active_stores")
    if isinstance(active_stores_raw, list):
        for row in active_stores_raw:
            normalized = _normalize_outlook_store(row)
            if normalized:
                active_stores.append(normalized)
    if active_store:
        active_stores.insert(0, active_store)
    if active_stores:
        deduped_active_stores: List[Dict[str, Any]] = []
        seen_paths = set()
        for row in active_stores:
            row_path = _normalize_text(row.get("path")).lower()
            if not row_path or row_path in seen_paths:
                continue
            seen_paths.add(row_path)
            deduped_active_stores.append(row)
        active_stores = deduped_active_stores
    active_store = active_stores[0] if active_stores else None
    active_candidate = _normalize_outlook_store(raw.get("active_candidate"))

    archives: List[Dict[str, Any]] = []
    archives_raw = raw.get("archives")
    if isinstance(archives_raw, list):
        for row in archives_raw:
            normalized = _normalize_outlook_store(row)
            if normalized:
                archives.append(normalized)

    active_size = 0
    if active_stores:
        active_size = max(max(0, _to_int(row.get("size_bytes"), 0)) for row in active_stores)
    if confidence in {"high", "medium"} and active_size > 0:
        if active_size >= critical_bytes:
            status = "critical"
        elif active_size >= warning_bytes:
            status = "warning"
        else:
            status = "ok"
    else:
        status = "unknown"

    return {
        "collected_at": max(0, _to_int(raw.get("collected_at"), base["collected_at"])),
        "source": source,
        "confidence": confidence,
        "status": status,
        "threshold_warning_bytes": warning_bytes,
        "threshold_critical_bytes": critical_bytes,
        "active_store": active_store,
        "active_stores": active_stores,
        "active_candidate": active_candidate,
        "archives": archives,
        "largest_file_path": _normalize_text(raw.get("largest_file_path")),
        "largest_file_size_bytes": max(0, _to_int(raw.get("largest_file_size_bytes"), 0)),
        "total_outlook_size_bytes": max(0, _to_int(raw.get("total_outlook_size_bytes"), 0)),
    }


def _enrich_outlook_fields(record: Dict[str, Any]) -> None:
    outlook = _normalize_outlook_payload(record.get("outlook"))
    active_stores = outlook.get("active_stores") if isinstance(outlook.get("active_stores"), list) else []
    active_store = outlook.get("active_store") if isinstance(outlook.get("active_store"), dict) else None
    if not active_store and active_stores:
        first_active = active_stores[0]
        if isinstance(first_active, dict):
            active_store = first_active
    archives = outlook.get("archives") if isinstance(outlook.get("archives"), list) else []
    active_size_bytes = max(0, _to_int((active_store or {}).get("size_bytes"), 0))
    if active_stores:
        active_size_bytes = max(
            active_size_bytes,
            max(max(0, _to_int(row.get("size_bytes"), 0)) for row in active_stores if isinstance(row, dict)),
        )
    record["outlook"] = outlook
    record["outlook_status"] = _normalize_text(outlook.get("status")).lower() or "unknown"
    record["outlook_confidence"] = _normalize_text(outlook.get("confidence")).lower() or "low"
    record["outlook_active_size_bytes"] = active_size_bytes
    record["outlook_active_path"] = _normalize_text((active_store or {}).get("path"))
    record["outlook_active_stores_count"] = len([row for row in active_stores if isinstance(row, dict)])
    record["outlook_total_size_bytes"] = max(0, _to_int(outlook.get("total_outlook_size_bytes"), 0))
    record["outlook_archives_count"] = len([row for row in archives if isinstance(row, dict)])


def _normalize_user_profile_folder(raw: Any) -> Optional[Dict[str, Any]]:
    if not isinstance(raw, dict):
        return None
    name = _normalize_text(raw.get("name"))
    path = _normalize_text(raw.get("path"))
    if not name and not path:
        return None
    return {
        "name": name,
        "path": path,
        "size_bytes": max(0, _to_int(raw.get("size_bytes"), 0)),
        "files_count": max(0, _to_int(raw.get("files_count"), 0)),
        "dirs_count": max(0, _to_int(raw.get("dirs_count"), 0)),
        "errors_count": max(0, _to_int(raw.get("errors_count"), 0)),
        "partial": bool(raw.get("partial")),
        "partial_reason": _normalize_text(raw.get("partial_reason")),
        "partial_reasons": _normalize_user_profile_partial_reasons(raw.get("partial_reasons")),
    }


def _normalize_user_profile_partial_reasons(raw: Any) -> List[str]:
    values = raw if isinstance(raw, list) else [raw]
    result: List[str] = []
    for value in values:
        reason = _normalize_text(value).lower()
        if reason in {"timeout", "entry_limit", "total_timeout"} and reason not in result:
            result.append(reason)
    return result


def _normalize_user_profile_size(raw: Any) -> Optional[Dict[str, Any]]:
    if not isinstance(raw, dict):
        return None
    user_name = _normalize_text(raw.get("user_name"))
    profile_path = _normalize_text(raw.get("profile_path"))
    if not user_name and not profile_path:
        return None
    folders = []
    for row in raw.get("top_level_folders") if isinstance(raw.get("top_level_folders"), list) else []:
        normalized = _normalize_user_profile_folder(row)
        if normalized:
            folders.append(normalized)
    return {
        "user_name": user_name,
        "profile_path": profile_path,
        "total_size_bytes": max(0, _to_int(raw.get("total_size_bytes"), 0)),
        "top_level_folders": folders,
        "files_count": max(0, _to_int(raw.get("files_count"), 0)),
        "dirs_count": max(0, _to_int(raw.get("dirs_count"), 0)),
        "errors_count": max(0, _to_int(raw.get("errors_count"), 0)),
        "duration_ms": max(0, _to_int(raw.get("duration_ms"), 0)),
        "partial": bool(raw.get("partial")),
        "partial_reason": _normalize_text(raw.get("partial_reason")),
        "partial_reasons": _normalize_user_profile_partial_reasons(raw.get("partial_reasons")),
    }


def _normalize_user_profile_sizes(raw: Any) -> Dict[str, Any]:
    raw_dict = raw if isinstance(raw, dict) else {}
    profiles = []
    if isinstance(raw_dict.get("profiles"), list):
        for row in raw_dict.get("profiles") or []:
            normalized = _normalize_user_profile_size(row)
            if normalized:
                profiles.append(normalized)
    total_size = sum(max(0, _to_int(row.get("total_size_bytes"), 0)) for row in profiles)
    collected_at = _to_int(raw_dict.get("collected_at"), 0)
    partial_reasons = _normalize_user_profile_partial_reasons(raw_dict.get("partial_reasons"))
    for row in profiles:
        for reason in _normalize_user_profile_partial_reasons(row.get("partial_reasons")):
            if reason not in partial_reasons:
                partial_reasons.append(reason)
    raw_limits = raw_dict.get("limits") if isinstance(raw_dict.get("limits"), dict) else {}
    return {
        "cache_version": max(0, _to_int(raw_dict.get("cache_version"), 0)),
        "collected_at": max(0, collected_at),
        "profiles_count": len(profiles),
        "total_size_bytes": total_size,
        "profiles": profiles,
        "partial": bool(raw_dict.get("partial")) or any(bool(row.get("partial")) for row in profiles),
        "partial_reasons": partial_reasons,
        "duration_ms": max(0, _to_int(raw_dict.get("duration_ms"), 0)),
        "limits": {
            "profile_budget_sec": max(0, _to_int(raw_limits.get("profile_budget_sec"), 0)),
            "total_budget_sec": max(0, _to_int(raw_limits.get("total_budget_sec"), 0)),
            "max_entries_per_profile": max(0, _to_int(raw_limits.get("max_entries_per_profile"), 0)),
            "max_profiles": max(0, _to_int(raw_limits.get("max_profiles"), 0)),
        },
    }


def _enrich_user_profile_size_fields(record: Dict[str, Any]) -> None:
    user_profile_sizes = _normalize_user_profile_sizes(record.get("user_profile_sizes"))
    record["user_profile_sizes"] = user_profile_sizes
    record["user_profile_sizes_total_bytes"] = max(0, _to_int(user_profile_sizes.get("total_size_bytes"), 0))
    record["user_profile_sizes_profiles_count"] = max(0, _to_int(user_profile_sizes.get("profiles_count"), 0))
    record["user_profile_sizes_partial"] = bool(user_profile_sizes.get("partial"))


def _inventory_report_fingerprint(payload: Dict[str, Any]) -> str:
    """Content hash of one incoming report, used only for retry idempotency."""
    encoded = json.dumps(payload or {}, ensure_ascii=False, sort_keys=True, separators=(",", ":"), default=str)
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


def _merge_payload(previous: Any, incoming: Dict[str, Any]) -> Dict[str, Any]:
    merged: Dict[str, Any] = dict(previous) if isinstance(previous, dict) else {}
    for key, value in incoming.items():
        if value is not None:
            merged[key] = value
    if "outlook" in incoming:
        merged["outlook"] = _normalize_outlook_payload(incoming.get("outlook"))
    if "user_profile_sizes" in incoming:
        merged["user_profile_sizes"] = _normalize_user_profile_sizes(incoming.get("user_profile_sizes"))
    _ensure_identity_fields(merged)
    _ensure_runtime_fields(merged)
    _enrich_outlook_fields(merged)
    _enrich_user_profile_size_fields(merged)
    return merged


def _enrich_status(record: Dict[str, Any], now_ts: int) -> Dict[str, Any]:
    result = dict(record)
    last_seen_raw = result.get("last_seen_at") or result.get("timestamp")
    last_seen_at = _to_int(last_seen_raw, default=0)

    if last_seen_at <= 0:
        result["status"] = "unknown"
        result["age_seconds"] = None
        result["last_seen_at"] = None
        return result

    age_seconds = max(0, now_ts - last_seen_at)
    if age_seconds <= ONLINE_MAX_AGE_SECONDS:
        status_value = "online"
    elif age_seconds <= STALE_MAX_AGE_SECONDS:
        status_value = "stale"
    else:
        status_value = "offline"

    result["status"] = status_value
    result["age_seconds"] = age_seconds
    result["last_seen_at"] = last_seen_at
    return result


def _signature_monitors(record: Dict[str, Any]) -> List[str]:
    values: List[str] = []
    rows = record.get("monitors") if isinstance(record.get("monitors"), list) else []
    for row in rows:
        if not isinstance(row, dict):
            continue
        serial = _normalize_text(row.get("serial_number"))
        manufacturer = _normalize_text(row.get("manufacturer")).lower()
        product = _normalize_text(row.get("product_code")).lower()
        token = f"{serial.lower()}|{manufacturer}|{product}"
        if token.strip("|"):
            values.append(token)
    return sorted(set(values))


def _signature_storage(record: Dict[str, Any]) -> List[str]:
    values: List[str] = []
    rows = record.get("storage") if isinstance(record.get("storage"), list) else []
    for row in rows:
        if not isinstance(row, dict):
            continue
        serial = _normalize_text(row.get("serial_number"))
        model = _normalize_text(row.get("model")).lower()
        bus = _normalize_text(row.get("bus_type")).lower()
        token = f"{serial.lower()}|{model}|{bus}"
        if token.strip("|"):
            values.append(token)
    return sorted(set(values))


def _signature_system(record: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "system_serial": _normalize_text(record.get("system_serial")),
        "cpu_model": _normalize_text(record.get("cpu_model")),
        "ram_gb": float(record.get("ram_gb") or 0),
    }


def _build_hardware_signature(record: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "system": _signature_system(record),
        "monitors": _signature_monitors(record),
        "storage": _signature_storage(record),
    }


def _build_signature_diff(before_sig: Dict[str, Any], after_sig: Dict[str, Any]) -> Dict[str, Dict[str, Any]]:
    diff: Dict[str, Dict[str, Any]] = {}
    for key in ("system", "monitors", "storage"):
        before_value = before_sig.get(key)
        after_value = after_sig.get(key)
        if before_value != after_value:
            diff[key] = {"before": before_value, "after": after_value}
    return diff


def _inventory_database_url() -> Optional[str]:
    if not is_app_database_configured():
        return None
    database_url = get_app_database_url()
    if not database_url:
        return None
    return ensure_app_schema_initialized(database_url)


def _get_inventory_app_store() -> Optional[AppInventoryStore]:
    database_url = _inventory_database_url()
    if not database_url:
        return None
    return AppInventoryStore(database_url=database_url)


def _inventory_record_key(record: Dict[str, Any]) -> str:
    mac_address = _normalize_text(record.get("mac_address"))
    if mac_address:
        return mac_address
    return _normalize_text(record.get("hostname")).lower()


def _load_inventory_snapshot() -> Dict[str, Dict[str, Any]]:
    app_store = _get_inventory_app_store()
    if app_store is not None:
        snapshot: Dict[str, Dict[str, Any]] = {}
        for row in app_store.list_hosts():
            if isinstance(row, dict):
                snapshot[_inventory_record_key(row)] = row
        return snapshot

    store = get_local_store()
    payload = store.load_json(INVENTORY_FILE, default_content={})
    return payload if isinstance(payload, dict) else {}


def _get_inventory_host(mac_address: str) -> Optional[Dict[str, Any]]:
    app_store = _get_inventory_app_store()
    if app_store is not None:
        return app_store.get_host(mac_address)

    store = get_local_store()
    payload = store.load_json(INVENTORY_FILE, default_content={})
    if not isinstance(payload, dict):
        return None
    return payload.get(_normalize_text(mac_address))


def _save_inventory_host(
    record: Dict[str, Any],
    current_data: Optional[Dict[str, Dict[str, Any]]] = None,
    change_events: Optional[List[Dict[str, Any]]] = None,
    identity_report: Optional[Dict[str, Any]] = None,
) -> Optional[bool]:
    app_store = _get_inventory_app_store()
    if app_store is not None:
        kwargs = {"change_events": change_events}
        if identity_report is not None:
            kwargs["identity_report"] = identity_report
        return app_store.upsert_host(record, **kwargs)

    store = get_local_store()
    payload = current_data if isinstance(current_data, dict) else store.load_json(INVENTORY_FILE, default_content={})
    if not isinstance(payload, dict):
        payload = {}
    key = _normalize_text(record.get("mac_address"))
    report = identity_report if identity_report is not None else record
    runtime = report.get("agent_runtime")
    if isinstance(runtime, dict) and ({"inventory_agent_id", "inventory_hardware_hash"} & runtime.keys()):
        matches = [item for item in payload if _normalize_mac(item) == _normalize_mac(key)]
        if len(matches) > 1:
            raise IdentityConflict("Inventory identity conflict")
        if matches:
            key = matches[0]
    claim = inventory_identity.validate(payload.get(key) or {}, report)
    record.pop("inventory_identity", None)
    if claim is not None:
        for other_key, other in payload.items():
            existing = other.get("inventory_identity") if isinstance(other, dict) else None
            if isinstance(existing, dict) and existing.get("id") == claim["id"] and _normalize_mac(other_key) != _normalize_mac(key):
                raise IdentityConflict("Inventory identity conflict")
        record["inventory_identity"] = claim
    payload[key] = record
    return True if store.save_json(INVENTORY_FILE, payload) else None


def _touch_inventory_host_presence(
    *,
    mac_address: str,
    last_seen_at: int,
    report_type: str,
    hostname: str = "",
    user_login: str = "",
    user_full_name: str = "",
    ip_primary: str = "",
    identity_report: Optional[Dict[str, Any]] = None,
) -> bool:
    app_store = _get_inventory_app_store()
    if app_store is None:
        return False
    kwargs = {"identity_report": identity_report} if identity_report is not None else {}
    return bool(
        app_store.touch_host_presence(
            mac_address,
            last_seen_at=int(last_seen_at),
            report_type=str(report_type or "heartbeat").strip() or "heartbeat",
            hostname=_normalize_text(hostname),
            user_login=_normalize_text(user_login),
            user_full_name=_normalize_text(user_full_name),
            ip_primary=_normalize_text(ip_primary),
            **kwargs,
        )
    )


def _save_change_events(changes: List[Dict[str, Any]]) -> bool:
    app_store = _get_inventory_app_store()
    if app_store is not None:
        cutoff = int(time.time()) - HISTORY_RETENTION_DAYS * 24 * 60 * 60
        app_store.prune_change_events(cutoff)
        for event in sorted(changes, key=lambda item: _to_int(item.get("detected_at"), 0)):
            if isinstance(event, dict):
                app_store.append_change_event(event)
        return True

    store = get_local_store()
    return bool(store.save_json(CHANGES_FILE, changes))


def _append_change_events(changes: List[Dict[str, Any]]) -> bool:
    app_store = _get_inventory_app_store()
    if app_store is None:
        return False
    cutoff = int(time.time()) - HISTORY_RETENTION_DAYS * 24 * 60 * 60
    app_store.prune_change_events(cutoff)
    for event in sorted(changes, key=lambda item: _to_int(item.get("detected_at"), 0)):
        if isinstance(event, dict):
            app_store.append_change_event(event)
    return True


def _load_changes(store: Any = None) -> List[Dict[str, Any]]:
    app_store = _get_inventory_app_store() if store is None else None
    if app_store is not None:
        payload = app_store.list_change_events()
        return [row for row in payload if isinstance(row, dict)]

    if store is None:
        store = get_local_store()
    payload = store.load_json(CHANGES_FILE, default_content=[])
    if not isinstance(payload, list):
        return []
    return [row for row in payload if isinstance(row, dict)]


def _prune_old_changes(rows: List[Dict[str, Any]], now_ts: int) -> List[Dict[str, Any]]:
    cutoff = now_ts - HISTORY_RETENTION_DAYS * 24 * 60 * 60
    out = []
    for row in rows:
        ts = _to_int(row.get("detected_at"), default=0)
        if ts <= 0:
            continue
        if ts >= cutoff:
            out.append(row)
    return out


def _event_host_key(mac_address: str, hostname: str) -> str:
    normalized_mac = _normalize_mac(mac_address)
    if normalized_mac:
        return f"mac:{normalized_mac}"
    normalized_host = _normalize_text(hostname).lower()
    return f"host:{normalized_host}"


def _add_hardware_change_event(
    changes: List[Dict[str, Any]],
    previous_record: Optional[Dict[str, Any]],
    merged_record: Dict[str, Any],
    current_ts: int,
) -> None:
    if not isinstance(previous_record, dict):
        merged_record["_hardware_signature"] = _build_hardware_signature(merged_record)
        return

    previous_sig = previous_record.get("_hardware_signature")
    if not isinstance(previous_sig, dict):
        previous_sig = _build_hardware_signature(previous_record)

    current_sig = _build_hardware_signature(merged_record)
    merged_record["_hardware_signature"] = current_sig

    diff = _build_signature_diff(previous_sig, current_sig)
    if not diff:
        return

    mac_address = _normalize_text(merged_record.get("mac_address"))
    hostname = _normalize_text(merged_record.get("hostname"))
    change_types = sorted(diff.keys())

    report_type = _normalize_text(merged_record.get("report_type")) or "full_snapshot"
    identity = _event_host_key(mac_address, hostname)
    # The second-resolution timestamp is not unique: two different reports can be
    # merged for the same host within one second. Bind the id to the canonical
    # transition content so an exact retry remains idempotent while a distinct
    # diff cannot overwrite the first event. Keep the human-readable prefix
    # bounded because event_id is a fixed-width primary key in PostgreSQL.
    fingerprint_payload = {
        "identity": identity,
        "detected_at": int(current_ts),
        "change_types": change_types,
        "diff": diff,
        "before_signature": previous_sig,
        "after_signature": current_sig,
        "report_type": report_type,
    }
    fingerprint = hashlib.sha256(
        json.dumps(fingerprint_payload, ensure_ascii=False, sort_keys=True, separators=(",", ":"), default=str).encode("utf-8")
    ).hexdigest()[:24]
    event = {
        "event_id": f"{identity[:100]}:{current_ts}:{fingerprint}",
        "detected_at": current_ts,
        "mac_address": mac_address,
        "hostname": hostname,
        "change_types": change_types,
        "diff": diff,
        "before_signature": previous_sig,
        "after_signature": current_sig,
        "report_type": report_type,
    }
    changes.append(event)


def _build_changes_index(changes: List[Dict[str, Any]], now_ts: int) -> Dict[str, Dict[str, Any]]:
    since_30d = now_ts - CHANGES_WINDOW_DAYS * 24 * 60 * 60
    index: Dict[str, Dict[str, Any]] = {}

    sorted_changes = sorted(changes, key=lambda item: _to_int(item.get("detected_at"), 0), reverse=True)
    for event in sorted_changes:
        ts = _to_int(event.get("detected_at"), 0)
        if ts <= 0:
            continue
        key = _event_host_key(_normalize_text(event.get("mac_address")), _normalize_text(event.get("hostname")))
        entry = index.setdefault(
            key,
            {
                "last_change_at": None,
                "changes_count_30d": 0,
                "recent_changes": [],
            },
        )
        if entry["last_change_at"] is None:
            entry["last_change_at"] = ts
        if ts >= since_30d:
            entry["changes_count_30d"] += 1
        if len(entry["recent_changes"]) < 5:
            entry["recent_changes"].append(event)

    return index


def build_inventory_dedupe_key(payload: Dict[str, Any]) -> str:
    normalized_mac = _normalize_mac(payload.get("mac_address"))
    timestamp = _to_int(payload.get("timestamp"), default=0)
    report_type = _normalize_report_type(payload.get("report_type"))
    key = f"{normalized_mac}:{timestamp}:{report_type}"
    runtime = payload.get("agent_runtime")
    if isinstance(runtime, dict) and ("inventory_agent_id" in runtime or "inventory_hardware_hash" in runtime):
        fields = [runtime.get("inventory_agent_id"), runtime.get("inventory_hardware_hash"),
                  payload.get("hostname"), payload.get("system_serial"), runtime.get("observed_mac_address")]
        if len(normalized_mac) != 12 or any(len(str(value or "")) > limit for value, limit in zip(fields, (64, 64, 255, 512, 32))):
            raise IdentityConflict("Inventory identity conflict")
        key += ":" + hashlib.sha256(json.dumps(fields, separators=(",", ":"), default=str).encode("utf-8")).hexdigest()
    return key


def check_inventory_identity(payload: Dict[str, Any]) -> bool:
    runtime = payload.get("agent_runtime")
    claimed = isinstance(runtime, dict) and bool({"inventory_agent_id", "inventory_hardware_hash"} & runtime.keys())
    payload = dict(payload)
    payload["report_type"] = _normalize_report_type(payload.get("report_type"))
    payload["timestamp"] = max(0, min(_to_int(payload.get("timestamp"), default=0), int(time.time()) + INVENTORY_MAX_CLOCK_SKEW_SECONDS))
    try:
        store = _get_inventory_app_store()
        if store is not None:
            store.check_identity(payload)
            return True
        snapshot = _load_inventory_snapshot()
        key = _normalize_text(payload.get("mac_address"))
        matches = [item for item in snapshot if _normalize_mac(item) == _normalize_mac(key)]
        registered = any(isinstance(snapshot[item], dict) and snapshot[item].get("inventory_identity") for item in matches)
        if len(matches) > 1 and (claimed or registered):
            raise IdentityConflict("Inventory identity conflict")
        if matches:
            key = matches[0]
        claim = inventory_identity.validate(snapshot.get(key) or {}, payload)
        if claim:
            for other_key, other in snapshot.items():
                identity = other.get("inventory_identity") if isinstance(other, dict) else None
                if isinstance(identity, dict) and identity.get("id") == claim["id"] and _normalize_mac(other_key) != _normalize_mac(key):
                    raise IdentityConflict("Inventory identity conflict")
        return True
    except IdentityConflict:
        raise
    except Exception as exc:
        if claimed:
            raise
        logger.warning("Legacy identity precheck unavailable: %s", type(exc).__name__)
        return False


def _profile_refresh_completed(previous: dict, incoming: dict) -> bool:
    runtime = previous.get("agent_runtime")
    current = incoming.get("agent_runtime")
    sizes = incoming.get("user_profile_sizes")
    return (
        isinstance(runtime, dict) and runtime.get("profile_refresh_pending") is True
        and isinstance(current, dict) and not current.get("profile_refresh_pending")
        and isinstance(sizes, dict) and isinstance(sizes.get("profiles"), list)
        and _to_int(sizes.get("collected_at"), 0) >= max(1, _to_int(previous.get("last_full_snapshot_at"), 0))
    )


def process_inventory_payload(payload: Dict[str, Any]) -> Dict[str, Any]:
    incoming_payload = dict(payload or {})
    incoming_payload.pop("resource_history", None)
    incoming_payload.pop("last_full_collection", None)
    incoming_payload.pop("software_history", None)
    incoming_payload.pop("last_inventory_refresh_id", None)
    incoming_payload.pop("inventory_identity", None)
    incoming_payload.pop("_applied_reports", None)
    _ensure_identity_fields(incoming_payload)

    report_type = _normalize_report_type(incoming_payload.get("report_type"))
    now_ts = int(time.time())
    current_ts = _to_int(incoming_payload.get("timestamp") or now_ts, default=now_ts)
    current_ts = max(0, min(current_ts, now_ts + INVENTORY_MAX_CLOCK_SKEW_SECONDS))
    last_seen_at = _to_int(incoming_payload.get("last_seen_at") or current_ts, default=current_ts)
    last_seen_at = max(0, min(last_seen_at, now_ts + INVENTORY_MAX_CLOCK_SKEW_SECONDS))

    software = incoming_payload.get("software_inventory")
    if isinstance(software, dict):
        items = software.get("items")
        if isinstance(items, list) and len(items) > INVENTORY_SOFTWARE_MAX_ITEMS:
            raise InventoryPayloadError(
                f"software_inventory.items exceeds the server limit ({len(items)} > {INVENTORY_SOFTWARE_MAX_ITEMS})"
            )
    if report_type != "full_snapshot":
        for field in ("hardware_passport", "last_full_snapshot_at", "software_inventory", "storage", "os_info", "windows_accounts"):
            incoming_payload.pop(field, None)
    report_fingerprint = _inventory_report_fingerprint(incoming_payload)
    incoming_payload["report_type"] = report_type
    incoming_payload["timestamp"] = current_ts

    mac_key = _normalize_text(incoming_payload.get("mac_address"))
    if not mac_key:
        raise InventoryPayloadError("mac_address is required")

    app_store = _get_inventory_app_store()
    current_data = None if app_store is not None else _load_inventory_snapshot()
    if app_store is not None:
        previous_record = app_store.get_host(mac_key) if report_type == "heartbeat" else None
    else:
        matching_keys = [key for key in current_data if _normalize_mac(key) == _normalize_mac(mac_key)]
        runtime = incoming_payload.get("agent_runtime")
        claimed = isinstance(runtime, dict) and bool({"inventory_agent_id", "inventory_hardware_hash"} & runtime.keys())
        registered = any(isinstance(current_data[key], dict) and current_data[key].get("inventory_identity") for key in matching_keys)
        if len(matching_keys) > 1 and (claimed or registered):
            raise IdentityConflict("Inventory identity conflict")
        previous_record = current_data.get(matching_keys[0]) if matching_keys and (claimed or registered) else current_data.get(mac_key)

    previous_persisted_ts = (
        _to_int(previous_record.get("timestamp"), default=0)
        if isinstance(previous_record, dict)
        else 0
    )
    previous_last_seen_at = (
        _to_int(previous_record.get("last_seen_at"), default=0)
        if isinstance(previous_record, dict)
        else 0
    )
    if previous_persisted_ts > 0 and current_ts < previous_persisted_ts:
        return {
            "success": True,
            "deferred": False,
            "stale_ignored": True,
            "message": "Out-of-order inventory report ignored",
            "retry_after_sec": 0,
        }

    if previous_record and previous_record.get("inventory_identity") and current_ts < previous_last_seen_at:
        return {
            "success": True, "deferred": False, "stale_ignored": True,
            "message": "Out-of-order inventory report ignored", "retry_after_sec": 0,
        }
    if app_store is None or report_type == "heartbeat":
        inventory_identity.validate(previous_record or {}, incoming_payload)
    effective_last_seen_at = max(last_seen_at, previous_last_seen_at)

    if report_type == "heartbeat" and app_store is not None and isinstance(previous_record, dict):
        refresh_completed = _profile_refresh_completed(previous_record, incoming_payload)
        previous_runtime = previous_record.get("agent_runtime")
        if (
            isinstance(previous_runtime, dict)
            and previous_runtime.get("profile_refresh_pending") is True
            and not refresh_completed
        ):
            incoming_payload.pop("user_profile_sizes", None)
            runtime = incoming_payload.get("agent_runtime")
            if isinstance(runtime, dict):
                incoming_payload["agent_runtime"] = {**runtime, "profile_refresh_pending": True}
        if (
            previous_persisted_ts > 0
            and (current_ts - previous_persisted_ts) < INVENTORY_HEARTBEAT_DEFER_WINDOW_SECONDS
            and not refresh_completed
            and not inventory_health.channel_changed(previous_runtime, incoming_payload.get("agent_runtime"), now_ts)
        ):
            retry_after_sec = max(1, INVENTORY_HEARTBEAT_DEFER_WINDOW_SECONDS - max(0, current_ts - previous_persisted_ts))
            runtime_identity = incoming_payload.get("agent_runtime")
            identity_args = {"identity_report": incoming_payload} if (
                previous_record.get("inventory_identity")
                or isinstance(runtime_identity, dict) and ({"inventory_agent_id", "inventory_hardware_hash"} & runtime_identity.keys())
            ) else {}
            touched = _touch_inventory_host_presence(
                mac_address=mac_key,
                last_seen_at=effective_last_seen_at,
                report_type=report_type,
                hostname=incoming_payload.get("hostname"),
                user_login=incoming_payload.get("user_login") or incoming_payload.get("current_user"),
                user_full_name=incoming_payload.get("user_full_name"),
                ip_primary=incoming_payload.get("ip_primary"),
                **identity_args,
            )
            if touched:
                return {
                    "success": True,
                    "deferred": True,
                    "message": "Inventory heartbeat deferred",
                    "retry_after_sec": retry_after_sec,
                }

    token = None
    if report_type == "full_snapshot":
        runtime = incoming_payload.get("agent_runtime")
        token = runtime.get("inventory_refresh_id") if isinstance(runtime, dict) else None
        if isinstance(token, str) and re.fullmatch(r"[0-9a-f]{32}", token) and app_store is not None:
            try:
                if inventory_refresh.pending_token(app_store, incoming_payload) != token:
                    token = None
            except Exception as exc:
                logger.warning("Inventory refresh validation unavailable: %s", type(exc).__name__)
                token = None
        else:
            token = None

    accepted = {}

    def build_merged_record(fresh_previous_record):
        """Merge against the newest persisted state known at the point of use.

        For app-db ingest this callback runs inside ``upsert_host_merged`` after
        the host row lock, so concurrent reports cannot overwrite sections that
        another writer committed after an unlocked pre-read. For the legacy JSON
        fallback it is invoked with the already loaded local snapshot.
        """
        fresh_previous = fresh_previous_record if isinstance(fresh_previous_record, dict) else None
        fresh_persisted_ts = _to_int(fresh_previous.get("timestamp"), default=0) if fresh_previous else 0
        if fresh_persisted_ts > 0 and current_ts < fresh_persisted_ts:
            return None
        fresh_last_seen_at = _to_int(fresh_previous.get("last_seen_at"), default=0) if fresh_previous else 0
        if fresh_previous and fresh_previous.get("inventory_identity") and current_ts < fresh_last_seen_at:
            return None
        inventory_identity.validate(fresh_previous or {}, incoming_payload)
        merged_last_seen_at = max(last_seen_at, fresh_last_seen_at)

        applied_reports: list[dict[str, Any]] = []
        seen_report_keys: set[tuple[int, str]] = set()
        if fresh_previous:
            raw_applied = fresh_previous.get("_applied_reports")
            for item in list(raw_applied or []) if isinstance(raw_applied, list) else []:
                if not isinstance(item, dict):
                    continue
                applied_ts = _to_int(item.get("timestamp"), default=0)
                digest = _normalize_text(item.get("fingerprint"))
                key = (applied_ts, digest)
                if applied_ts > 0 and digest and key not in seen_report_keys:
                    seen_report_keys.add(key)
                    applied_reports.append({"timestamp": applied_ts, "fingerprint": digest})
        if (current_ts, report_fingerprint) in seen_report_keys:
            # A delayed retry is byte-for-byte the same report, not a state transition.
            # It must not roll back a newer same-second report merely because the
            # report clock has second resolution.
            return None

        merged = _merge_payload(fresh_previous, incoming_payload)
        merged["report_type"] = report_type
        merged["timestamp"] = current_ts
        merged["last_seen_at"] = merged_last_seen_at
        merged["resource_history"] = inventory_health.observe(fresh_previous, incoming_payload, current_ts)
        if report_type == "full_snapshot":
            # A missing or disabled collector must not leave old account findings active.
            if incoming_payload.get("windows_accounts") is None:
                merged.pop("windows_accounts", None)
            collection = inventory_health.full_collection(incoming_payload.get("agent_runtime"), current_ts)
            if collection is None:
                merged.pop("last_full_collection", None)
            else:
                merged["last_full_collection"] = collection
            software = incoming_payload.get("software_inventory")
            if isinstance(software, dict):
                inventory_software_history.apply(fresh_previous, merged, software, now_ts + INVENTORY_MAX_CLOCK_SKEW_SECONDS)
            if isinstance(incoming_payload.get("storage"), list):
                merged["storage"] = inventory_smart.observe(fresh_previous, incoming_payload["storage"], current_ts)
            if token:
                merged["last_inventory_refresh_id"] = token
            else:
                merged_runtime = merged.get("agent_runtime")
                if isinstance(merged_runtime, dict):
                    merged["agent_runtime"] = {key: value for key, value in merged_runtime.items() if key != "inventory_refresh_id"}
        applied_reports.append({"timestamp": current_ts, "fingerprint": report_fingerprint})
        merged["_applied_reports"] = applied_reports[-32:]

        change_events: List[Dict[str, Any]] = []
        if report_type == "full_snapshot":
            merged["last_full_snapshot_at"] = current_ts
            _add_hardware_change_event(change_events, fresh_previous, merged, current_ts)
        accepted.update(merged)
        return merged, change_events

    if app_store is not None:
        save_result = app_store.upsert_host_merged(
            incoming_payload,
            build_merged_record,
        )
        new_change_events = []
    else:
        merge_result = build_merged_record(previous_record)
        if merge_result is None:
            save_result = False
            merged = {}
            new_change_events = []
        else:
            merged, new_change_events = merge_result
            save_result = _save_inventory_host(
                merged,
                current_data=current_data,
                change_events=None,
                identity_report=incoming_payload,
            )

    if save_result is False:
        return {
            "success": True,
            "deferred": False,
            "stale_ignored": True,
            "message": "Out-of-order inventory report ignored",
            "retry_after_sec": 0,
        }
    if save_result is not True:
        logger.error("Failed to save inventory snapshot")
        raise RuntimeError("Failed to save data")

    merged = accepted
    if token and app_store is not None:
        try:
            inventory_refresh.complete_refresh(app_store, mac_key, token, incoming_payload.get("hostname"), int(time.time()))
        except Exception as exc:
            logger.warning("Inventory refresh completion unavailable: %s", type(exc).__name__)

    if report_type == "full_snapshot" and app_store is not None:
        try:
            inventory_tasks.process_full(
                app_store,
                {**merged, "ops_health": incoming_payload.get("ops_health"),
                 "ram_used_percent": incoming_payload.get("ram_used_percent")},
                now_ts,
            )
        except Exception as exc:
            logger.warning("Inventory incident processing unavailable: %s", type(exc).__name__)

    if app_store is not None:
        try:
            app_store.prune_change_events(int(time.time()) - HISTORY_RETENTION_DAYS * 24 * 60 * 60)
        except Exception:
            logger.warning("Inventory change-event retention prune failed", exc_info=True)
    else:
        changes = _prune_old_changes(_load_changes(), current_ts)
        if new_change_events:
            changes.extend(new_change_events)
        if not _save_change_events(changes):
            logger.warning("Failed to save inventory change history")

    return {
        "success": True,
        "deferred": False,
        "message": "Inventory updated successfully",
        "retry_after_sec": 0,
    }


def inventory_refresh_ack(payload: Dict[str, Any], background_tasks=None) -> Dict[str, str]:
    runtime = payload.get("agent_runtime")
    if (
        payload.get("report_type") != "heartbeat"
        or not isinstance(runtime, dict)
        or runtime.get("inventory_refresh_supported") is not True
    ):
        return {}
    try:
        store = _get_inventory_app_store()
        if store is not None:
            store.check_identity(payload)
        ack = inventory_refresh.refresh_ack(store, payload) if store is not None else {}
        if background_tasks is not None and ack.get("inventory_refresh_id"):
            background_tasks.add_task(inventory_refresh.record_offer, store.database_url, payload.get("mac_address"),
                                      payload.get("hostname"), ack["inventory_refresh_id"])
        return ack
    except Exception as exc:
        logger.warning("Inventory refresh ACK unavailable: %s", type(exc).__name__)
        return {}


__all__ = [
    "CHANGES_FILE",
    "CHANGES_WINDOW_DAYS",
    "HISTORY_RETENTION_DAYS",
    "INVENTORY_FILE",
    "INVENTORY_HEARTBEAT_DEFER_WINDOW_SECONDS",
    "ONLINE_MAX_AGE_SECONDS",
    "OUTLOOK_ALLOWED_STATUS",
    "InventoryPayload",
    "STALE_MAX_AGE_SECONDS",
    "_add_hardware_change_event",
    "_api_key_fingerprint",
    "_append_change_events",
    "_build_changes_index",
    "_build_hardware_signature",
    "_build_signature_diff",
    "_dedupe_strings",
    "_enrich_outlook_fields",
    "_enrich_status",
    "_ensure_identity_fields",
    "_ensure_runtime_fields",
    "_event_host_key",
    "_extract_first_ipv4",
    "_extract_mac_candidates",
    "_get_inventory_host",
    "_inventory_database_url",
    "_bound_agent_name_for_key",
    "_bound_identity_matches",
    "_is_valid_agent_api_key",
    "_load_agent_api_keys",
    "_load_bound_agent_keys",
    "_load_changes",
    "_load_inventory_snapshot",
    "_merge_payload",
    "_model_dump",
    "_normalize_mac",
    "_normalize_outlook_payload",
    "_normalize_person_name",
    "_normalize_report_type",
    "_normalize_text",
    "_prune_old_changes",
    "_save_change_events",
    "_save_inventory_host",
    "_to_float",
    "_to_int",
    "_touch_inventory_host_presence",
    "build_inventory_dedupe_key",
    "configure_runtime_hooks",
    "process_inventory_payload",
]
