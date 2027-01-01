"""App-database-backed inventory storage helpers."""
from __future__ import annotations

import hashlib
import json
import logging
import re
import time
from datetime import datetime, timezone
from typing import Any, Optional

from sqlalchemy import and_, case, delete, func, or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from backend.appdb.db import app_session, ensure_app_schema_initialized
from backend.appdb.models import (
    AppInventoryChangeEvent,
    AppInventoryHost,
    AppInventoryHostSqlContext,
    AppInventoryOutlookFile,
    AppInventorySoftwareItem,
    AppInventoryUserProfile,
    AppJsonDocument,
)
from backend.services import inventory_identity

logger = logging.getLogger(__name__)


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _normalize_mac(value: Any) -> str:
    return str(value or "").replace("-", "").replace(":", "").replace(".", "").strip().upper()


def _payload_host_key(payload: dict[str, Any]) -> str:
    normalized_mac = _normalize_mac(payload.get("mac_address"))
    if normalized_mac:
        return normalized_mac
    return str(payload.get("hostname") or "").strip().lower()


def _check_identity_owner(session: Session, uid: str, key: str, *, register: bool) -> bool:
    name = f"inventory-identity-{uid}.json"
    doc = session.get(AppJsonDocument, name, with_for_update=register)
    if doc is None:
        if not register:
            return False
        session.add(AppJsonDocument(file_name=name, kind="dict", payload_json=json.dumps({"mac": key}), updated_at=_utcnow()))
        session.flush()
        return True
    try:
        matches = json.loads(doc.payload_json) == {"mac": key}
    except (ValueError, TypeError):
        matches = False
    if not matches:
        raise inventory_identity.IdentityConflict("Inventory identity conflict")
    return True


def _normalize_text(value: Any) -> str:
    return str(value or "").replace("\x00", "").strip()


def _to_int(value: Any, default: int = 0) -> int:
    try:
        return int(value)
    except Exception:
        return default


def _merge_resource_history(previous: Any, incoming: Any, timestamp: int) -> list[dict[str, Any]]:
    by_hour: dict[int, dict[str, Any]] = {}
    for rows in (previous, incoming):
        if not isinstance(rows, list):
            continue
        for point in rows:
            if not isinstance(point, dict) or type(point.get("at")) is not int:
                continue
            if not timestamp - 8 * 24 * 3600 < point["at"] <= timestamp:
                continue
            hour = point["at"] // 3600
            if hour not in by_hour or point["at"] > by_hour[hour]["at"]:
                by_hour[hour] = point
    return [by_hour[hour] for hour in sorted(by_hour)][-192:]


def _first_value(raw: dict[str, Any], *keys: str) -> Any:
    for key in keys:
        if key in raw:
            return raw.get(key)
    return None


def _normalize_profile_rows(payload: dict[str, Any]) -> list[dict[str, Any]]:
    raw_sizes = payload.get("user_profile_sizes") if isinstance(payload.get("user_profile_sizes"), dict) else {}
    raw_profiles = raw_sizes.get("profiles") if isinstance(raw_sizes.get("profiles"), list) else []
    rows: list[dict[str, Any]] = []
    for raw in raw_profiles:
        if not isinstance(raw, dict):
            continue
        user_name = _normalize_text(_first_value(raw, "user_name", "userName"))
        profile_path = _normalize_text(_first_value(raw, "profile_path", "profilePath"))
        if not user_name and not profile_path:
            continue
        rows.append(
            {
                "user_name": user_name or None,
                "profile_path": profile_path or None,
                "total_size_bytes": max(0, _to_int(_first_value(raw, "total_size_bytes", "totalSizeBytes"), 0)),
                "files_count": max(0, _to_int(_first_value(raw, "files_count", "filesCount"), 0)),
                "dirs_count": max(0, _to_int(_first_value(raw, "dirs_count", "dirsCount"), 0)),
                "errors_count": max(0, _to_int(_first_value(raw, "errors_count", "errorsCount"), 0)),
                "partial": bool(raw.get("partial")),
            }
        )
    return rows


def _normalize_outlook_file_rows(payload: dict[str, Any]) -> list[dict[str, Any]]:
    outlook = payload.get("outlook") if isinstance(payload.get("outlook"), dict) else {}
    candidates: list[tuple[str, dict[str, Any]]] = []
    active_store = outlook.get("active_store") if isinstance(outlook.get("active_store"), dict) else None
    if active_store:
        candidates.append(("active", active_store))
    active_stores = outlook.get("active_stores") if isinstance(outlook.get("active_stores"), list) else []
    for raw in active_stores:
        if isinstance(raw, dict):
            candidates.append(("active", raw))
    active_candidate = outlook.get("active_candidate") if isinstance(outlook.get("active_candidate"), dict) else None
    if active_candidate:
        candidates.append(("candidate", active_candidate))
    archives = outlook.get("archives") if isinstance(outlook.get("archives"), list) else []
    for raw in archives:
        if isinstance(raw, dict):
            candidates.append(("archive", raw))

    rows: list[dict[str, Any]] = []
    seen: set[tuple[str, str]] = set()
    for kind, raw in candidates:
        path = _normalize_text(raw.get("path"))
        if not path:
            continue
        key = (kind, path.lower())
        if key in seen:
            continue
        seen.add(key)
        rows.append(
            {
                "kind": kind,
                "file_path": path,
                "file_type": _normalize_text(raw.get("type")).lower() or None,
                "size_bytes": max(0, _to_int(raw.get("size_bytes"), 0)),
                "last_modified_at": _to_int(raw.get("last_modified_at"), 0) or None,
            }
        )
    return rows


def _json_scalar(value: Any) -> str | None:
    if value is None:
        return None
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _decode_json_scalar(value: Any) -> Any:
    if value in (None, ""):
        return None
    try:
        return json.loads(str(value))
    except Exception:
        return None


def _software_projection(payload: dict[str, Any]) -> tuple[list[dict[str, Any]], str | None, int]:
    software = payload.get("software_inventory") if isinstance(payload.get("software_inventory"), dict) else {}
    raw_items = [item for item in list(software.get("items") or []) if isinstance(item, dict)]
    rows: list[dict[str, Any]] = []
    collected_at_json = (
        json.dumps(software.get("collected_at"), ensure_ascii=False, separators=(",", ":"))
        if "collected_at" in software
        else None
    )
    for item in raw_items:
        name = _normalize_text(item.get("display_name"))
        if not name:
            continue
        key = name.lower()
        rows.append(
            {
                "display_name": name,
                "display_name_key": key,
                "display_name_hash": hashlib.sha256(key.encode("utf-8")).hexdigest(),
                "display_version": _normalize_text(item.get("display_version")) or None,
                "publisher": _normalize_text(item.get("publisher")) or None,
                "install_date": _normalize_text(item.get("install_date")) or None,
            }
        )
    return rows, collected_at_json, len(raw_items)


def _chunks(values: list[str], size: int = 500):
    for start in range(0, len(values), size):
        yield values[start:start + size]


def _software_fingerprint(rows: list[dict[str, Any]]) -> str:
    canonical = sorted(
        (
            _normalize_text(row.get("display_name")),
            _normalize_text(row.get("display_name_key")),
            _normalize_text(row.get("display_version")),
            _normalize_text(row.get("publisher")),
            _normalize_text(row.get("install_date")),
        )
        for row in rows
    )
    encoded = json.dumps(canonical, ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


def _escape_like_contains(value: str) -> str:
    escaped = str(value or "").replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return f"%{escaped}%"


_HOST_PAYLOAD_COLUMNS = (
    AppInventoryHost.mac_address,
    AppInventoryHost.hostname,
    AppInventoryHost.user_login,
    AppInventoryHost.user_full_name,
    AppInventoryHost.ip_primary,
    AppInventoryHost.report_type,
    AppInventoryHost.last_seen_at,
    AppInventoryHost.last_full_snapshot_at,
    AppInventoryHost.payload_json,
    AppInventoryHost.hidden_at,
    AppInventoryHost.hidden_by,
    AppInventoryHost.hidden_reason,
)
_HOST_PAYLOAD_KEYS = (
    "mac_address",
    "hostname",
    "user_login",
    "user_full_name",
    "ip_primary",
    "report_type",
    "last_seen_at",
    "last_full_snapshot_at",
    "payload_json",
    "hidden_at",
    "hidden_by",
    "hidden_reason",
)
_CONTEXT_PAYLOAD_COLUMNS = (
    AppInventoryHostSqlContext.mac_address,
    AppInventoryHostSqlContext.hostname,
    AppInventoryHostSqlContext.db_id,
    AppInventoryHostSqlContext.branch_no,
    AppInventoryHostSqlContext.branch_name,
    AppInventoryHostSqlContext.location_name,
    AppInventoryHostSqlContext.employee_name,
    AppInventoryHostSqlContext.inventory_inv_no,
    AppInventoryHostSqlContext.inventory_model_name,
    AppInventoryHostSqlContext.ip_address,
)


def _bound_context_condition():
    """Строка контекста считается привязкой только при заполненном inv_no карточки ITINVENT."""
    column = AppInventoryHostSqlContext.inventory_inv_no
    return and_(column.isnot(None), column != "")


def _has_context_alias_tie(rows) -> bool:
    """A different SQL plan can reorder equal timestamps and change the winning alias."""
    seen_macs, seen_names = set(), set()
    for row in rows:
        mac = _normalize_mac(row.mac_address)
        name = _normalize_text(row.hostname).lower()
        if mac:
            key = (row.updated_at, row.db_id, mac)
            if key in seen_macs:
                return True
            seen_macs.add(key)
        if name:
            key = (row.updated_at, row.db_id, name)
            if key in seen_names:
                return True
            seen_names.add(key)
    return False


# Ключ — имя поля в обновлении (как в inventory_binding), значение — атрибут ORM.
_CONTEXT_BATCH_FIELDS = {
    "hostname": "hostname",
    "branch_no": "branch_no",
    "branch_name": "branch_name",
    "location_name": "location_name",
    "employee_name": "employee_name",
    "model_name": "inventory_model_name",
    "ip_address": "ip_address",
}


class AppInventoryStore:
    """Inventory snapshot/change store backed by app-db tables."""

    def __init__(self, *, database_url: str | None = None) -> None:
        self._database_url = ensure_app_schema_initialized(database_url) if database_url else None

    @property
    def database_url(self) -> str | None:
        return self._database_url

    @staticmethod
    def _decode_json(payload_json: str, default: Any) -> Any:
        try:
            return json.loads(str(payload_json or "null"))
        except Exception:
            return default

    @classmethod
    def _payload_from_values(
        cls,
        *,
        mac_address: Any,
        hostname: Any,
        user_login: Any,
        user_full_name: Any,
        ip_primary: Any,
        report_type: Any,
        last_seen_at: Any,
        last_full_snapshot_at: Any,
        payload_json: Any,
        hidden_at: Any,
        hidden_by: Any,
        hidden_reason: Any,
    ) -> dict[str, Any]:
        """Общий построитель payload: ORM-строка и Core-выборка колонок дают одинаковый результат."""
        payload = cls._decode_json(payload_json, {})
        if not isinstance(payload, dict):
            payload = {}

        # The primary key is the canonical host identity even when the machine
        # reported no MAC. Keep it explicit: refolding a hostname as a MAC is not
        # identity-preserving, but legacy consumers may still read mac_address.
        payload["host_key"] = str(mac_address or "")
        if not payload.get("mac_address"):
            payload["mac_address"] = str(mac_address or "")
        if hostname is not None:
            payload["hostname"] = str(hostname)
        if user_login is not None:
            payload["user_login"] = str(user_login)
        if user_full_name is not None:
            payload["user_full_name"] = str(user_full_name)
        if ip_primary is not None:
            payload["ip_primary"] = str(ip_primary)
        if report_type is not None:
            payload["report_type"] = str(report_type)
        if last_seen_at is not None:
            payload["last_seen_at"] = int(last_seen_at)
        if last_full_snapshot_at is not None:
            payload["last_full_snapshot_at"] = int(last_full_snapshot_at)
        normalized_hidden_at = int(hidden_at) if hidden_at not in (None, "") else None
        payload["hidden_at"] = normalized_hidden_at
        payload["hidden_by"] = str(hidden_by or "").strip() or None
        payload["hidden_reason"] = str(hidden_reason or "").strip() or None
        payload["is_hidden"] = normalized_hidden_at is not None
        return payload

    @classmethod
    def _row_payload(cls, row: AppInventoryHost) -> dict[str, Any]:
        return cls._payload_from_values(
            mac_address=row.mac_address,
            hostname=row.hostname,
            user_login=row.user_login,
            user_full_name=row.user_full_name,
            ip_primary=row.ip_primary,
            report_type=row.report_type,
            last_seen_at=row.last_seen_at,
            last_full_snapshot_at=row.last_full_snapshot_at,
            payload_json=row.payload_json,
            hidden_at=getattr(row, "hidden_at", None),
            hidden_by=getattr(row, "hidden_by", None),
            hidden_reason=getattr(row, "hidden_reason", None),
        )

    def list_host_payloads(self, host_keys: set[str] | list[str]) -> dict[str, dict[str, Any]]:
        """Targeted payload fetch for a few known hosts (merge-candidate checks).

        Unlike ``list_hosts`` this inflates no ORM rows and selects only the two
        columns needed, so callers that must inspect a handful of payloads do not
        pay the full projection cost. Keys are canonical inventory host keys.
        """
        keys = [str(key or "").strip() for key in host_keys if str(key or "").strip()]
        if not keys:
            return {}
        out: dict[str, dict[str, Any]] = {}
        with app_session(self._database_url) as session:
            for key_chunk in _chunks(keys):
                rows = session.execute(
                    select(AppInventoryHost.mac_address, AppInventoryHost.payload_json).where(
                        AppInventoryHost.mac_address.in_(key_chunk)
                    )
                ).all()
                for mac_address, payload_json in rows:
                    try:
                        payload = json.loads(payload_json or "{}")
                    except Exception:
                        payload = {}
                    if isinstance(payload, dict):
                        payload.setdefault("mac_address", str(mac_address or "").strip())
                        out[str(mac_address or "").strip()] = payload
        return out

    def get_host(self, mac_address: str) -> Optional[dict[str, Any]]:
        host_key = _normalize_mac(mac_address)
        if not host_key:
            return None
        with app_session(self._database_url) as session:
            row = session.get(AppInventoryHost, host_key)
            if row is None:
                return None
            return self._row_payload(row)

    def list_hosts(
        self,
        host_keys: set[str] | list[str] | None = None,
        *,
        include_hidden: bool = False,
        hidden_only: bool = False,
    ) -> list[dict[str, Any]]:
        with app_session(self._database_url) as session:
            # Core-выборка колонок без ORM-сущностей на строку (горячий путь списка).
            rows_by_key: dict[str, Any] = {}

            def load_keys(keys: list[str]) -> None:
                for key_chunk in _chunks(keys):
                    stmt = select(*_HOST_PAYLOAD_COLUMNS).order_by(AppInventoryHost.mac_address.asc())
                    stmt = stmt.where(AppInventoryHost.mac_address.in_(key_chunk))
                    if hidden_only:
                        stmt = stmt.where(AppInventoryHost.hidden_at.is_not(None))
                    elif not include_hidden:
                        stmt = stmt.where(AppInventoryHost.hidden_at.is_(None))
                    for row in session.execute(stmt).all():
                        rows_by_key.setdefault(str(row[0] or ""), row)

            if host_keys is None:
                stmt = select(*_HOST_PAYLOAD_COLUMNS).order_by(AppInventoryHost.mac_address.asc())
                if hidden_only:
                    stmt = stmt.where(AppInventoryHost.hidden_at.is_not(None))
                elif not include_hidden:
                    stmt = stmt.where(AppInventoryHost.hidden_at.is_(None))
                rows = session.execute(stmt).all()
            else:
                input_keys: list[str] = []
                seen_inputs: set[str] = set()
                for item in host_keys:
                    raw = str(item or "").strip()
                    if raw and raw not in seen_inputs:
                        seen_inputs.add(raw)
                        input_keys.append(raw)
                if not input_keys:
                    return []

                # Exact keys win before any compatibility normalization. This is
                # security-critical: a canonical MAC key and a hostname-only key
                # can collide after case folding (for example AABBCCDDEEFF vs
                # aabbccddeeff), but they are different host identities. Existence
                # is checked without hidden filtering: a hidden exact identity must
                # block fallback to a different colliding machine rather than be
                # reinterpreted as a legacy spelling.
                existing_exact_keys: set[str] = set()
                for key_chunk in _chunks(input_keys):
                    existing_exact_keys.update(
                        str(item or "")
                        for item in session.scalars(
                            select(AppInventoryHost.mac_address).where(AppInventoryHost.mac_address.in_(key_chunk))
                        ).all()
                    )
                load_keys(input_keys)
                resolved_keys: list[str] = []
                missing_inputs: list[str] = []
                for raw in input_keys:
                    if raw in rows_by_key:
                        resolved_keys.append(raw)
                    else:
                        missing_inputs.append(raw)

                # Compatibility fallback for caller-supplied legacy MAC spellings
                # (AA-BB-...) and uppercase hostnames. It runs only when exact
                # lookup found no row, and each input resolves to at most one row.
                fallback_candidates: list[str] = []
                candidates_by_input: list[tuple[str, list[str]]] = []
                for raw in missing_inputs:
                    if raw in existing_exact_keys:
                        continue
                    candidates: list[str] = []
                    for candidate in (_normalize_mac(raw), raw.lower()):
                        if candidate and candidate != raw and candidate not in candidates:
                            candidates.append(candidate)
                    if candidates:
                        candidates_by_input.append((raw, candidates))
                        for candidate in candidates:
                            if candidate not in fallback_candidates:
                                fallback_candidates.append(candidate)
                if fallback_candidates:
                    load_keys(fallback_candidates)
                    for _raw, candidates in candidates_by_input:
                        for candidate in candidates:
                            if candidate in rows_by_key:
                                resolved_keys.append(candidate)
                                break

                rows = [
                    rows_by_key[key]
                    for key in sorted(set(resolved_keys))
                    if key in rows_by_key
                ]
            return [self._payload_from_values(**dict(zip(_HOST_PAYLOAD_KEYS, row))) for row in rows]

    def portable_matches(self, hosts: list[dict[str, Any]], needle: str) -> list[dict[str, Any]]:
        visible = {host['mac_address']: host for host in hosts}
        items = []
        with app_session(self._database_url) as session:
            for keys in _chunks(sorted(visible)):
                rows = session.execute(select(AppInventoryHost.mac_address, AppInventoryHost.payload_json).where(
                    AppInventoryHost.mac_address.in_(keys), AppInventoryHost.hidden_at.is_(None),
                    AppInventoryHost.payload_json.contains('"portable":'),
                ))
                for key, raw in rows:
                    payload = self._decode_json(raw, {})
                    software = payload.get('software_inventory') if isinstance(payload, dict) else None
                    portable = software.get('portable') if isinstance(software, dict) else None
                    programs = portable.get('items') if isinstance(portable, dict) else None
                    host = visible[key]
                    for item in programs if isinstance(programs, list) else ():
                        if not isinstance(item, dict) or needle not in _normalize_text(item.get('display_name')).lower():
                            continue
                        items.append({**item, 'scope': 'portable', 'mac_address': key, 'hostname': host.get('hostname'),
                                      'user_login': host.get('user_login'), 'collected_at': software.get('collected_at')})
        return items

    def software_projection(
        self,
        host_keys: set[str] | list[str],
        needle: str | None = None,
        *,
        exact: bool = False,
    ) -> dict[str, list[dict[str, Any]]]:
        """Return visible host software metadata and matching installs without parsing indexed payloads.

        Rows written before the projection existed keep the legacy payload fallback. Once the
        projection metadata is present, the item rows are the authoritative write-through copy.
        """
        normalized_keys = sorted({str(item or "").strip() for item in host_keys or [] if str(item or "").strip()})
        if not normalized_keys:
            return {"hosts": [], "items": []}
        needle_key = _normalize_text(needle).lower() if needle is not None else None
        host_columns = (
            AppInventoryHost.mac_address,
            AppInventoryHost.hostname,
            AppInventoryHost.user_login,
            AppInventoryHost.user_full_name,
            AppInventoryHost.software_indexed_at,
            AppInventoryHost.software_collected_at_json,
            AppInventoryHost.software_item_count,
            AppInventoryHost.updated_at,
        )
        host_keys_order = (
            "mac_address",
            "hostname",
            "user_login",
            "user_full_name",
            "software_indexed_at",
            "software_collected_at_json",
            "software_item_count",
            "updated_at",
        )
        with app_session(self._database_url) as session:
            rows = []
            for key_chunk in _chunks(normalized_keys):
                rows.extend(
                    session.execute(
                        select(*host_columns)
                        .where(AppInventoryHost.mac_address.in_(key_chunk), AppInventoryHost.hidden_at.is_(None))
                        .order_by(AppInventoryHost.mac_address.asc())
                    ).all()
                )
            rows.sort(key=lambda row: str(row[0] or ""))
            hosts: dict[str, dict[str, Any]] = {}
            fallback_keys: list[str] = []
            indexed_keys: list[str] = []
            for row in rows:
                values = dict(zip(host_keys_order, row))
                mac_value = str(values["mac_address"] or "").strip()
                indexed_at = values["software_indexed_at"]
                updated_at = values["updated_at"]
                stale_after_external_write = (
                    indexed_at is not None
                    and updated_at is not None
                    and updated_at > indexed_at
                )
                indexed = indexed_at is not None and not stale_after_external_write
                item_count = int(values["software_item_count"] or 0) if indexed else 0
                collected_at = _decode_json_scalar(values["software_collected_at_json"])
                hosts[mac_value] = {
                    "mac_address": mac_value,
                    "hostname": _normalize_text(values["hostname"]),
                    "user_login": _normalize_text(values["user_login"]),
                    "user_full_name": _normalize_text(values["user_full_name"]),
                    "software_indexed": indexed,
                    "software_item_count": item_count,
                    "software_collected_at": collected_at,
                    "has_software_inventory": bool(item_count) or values["software_collected_at_json"] is not None,
                }
                if indexed:
                    indexed_keys.append(mac_value)
                else:
                    fallback_keys.append(mac_value)

            items: list[dict[str, Any]] = []
            if needle_key is not None and indexed_keys:
                item_rows = []
                for key_chunk in _chunks(indexed_keys):
                    stmt = select(AppInventorySoftwareItem).where(AppInventorySoftwareItem.mac_address.in_(key_chunk))
                    if exact:
                        stmt = stmt.where(
                            AppInventorySoftwareItem.display_name_hash == hashlib.sha256(needle_key.encode("utf-8")).hexdigest(),
                            AppInventorySoftwareItem.display_name_key == needle_key,
                        )
                    else:
                        stmt = stmt.where(
                            AppInventorySoftwareItem.display_name_key.like(
                                _escape_like_contains(needle_key),
                                escape="\\",
                            )
                        )
                    item_rows.extend(
                        session.scalars(
                            stmt.order_by(AppInventorySoftwareItem.mac_address.asc(), AppInventorySoftwareItem.id.asc())
                        ).all()
                    )
                item_rows.sort(key=lambda row: (str(row.mac_address or ""), int(row.id or 0)))
                for row in item_rows:
                    host = hosts.get(str(row.mac_address or "").strip()) or {}
                    items.append(
                        {
                            "mac_address": str(row.mac_address or "").strip(),
                            "hostname": _normalize_text(host.get("hostname")),
                            "user_login": _normalize_text(host.get("user_login")),
                            "display_name": _normalize_text(row.display_name),
                            "display_version": _normalize_text(row.display_version),
                            "publisher": _normalize_text(row.publisher),
                            "install_date": _normalize_text(row.install_date),
                            "collected_at": host.get("software_collected_at"),
                        }
                    )

            if fallback_keys:
                fallback_rows = []
                for key_chunk in _chunks(fallback_keys):
                    fallback_rows.extend(
                        session.execute(
                            select(*_HOST_PAYLOAD_COLUMNS).where(
                                AppInventoryHost.mac_address.in_(key_chunk),
                                AppInventoryHost.hidden_at.is_(None),
                            )
                        ).all()
                    )
                for row in fallback_rows:
                    payload = self._payload_from_values(**dict(zip(_HOST_PAYLOAD_KEYS, row)))
                    mac_value = str(row[0] or "").strip()
                    host = hosts.get(mac_value)
                    if host is None:
                        continue
                    software = payload.get("software_inventory") if isinstance(payload.get("software_inventory"), dict) else {}
                    raw_items = [item for item in list(software.get("items") or []) if isinstance(item, dict)]
                    host["software_item_count"] = len(raw_items)
                    host["software_collected_at"] = software.get("collected_at")
                    host["has_software_inventory"] = bool(raw_items) or "collected_at" in software
                    if needle_key is None:
                        continue
                    for item in raw_items:
                        name = _normalize_text(item.get("display_name"))
                        key = name.lower()
                        matched = key == needle_key if exact else needle_key in key
                        if not name or not matched:
                            continue
                        items.append(
                            {
                                "mac_address": mac_value,
                                "hostname": _normalize_text(payload.get("hostname")),
                                "user_login": _normalize_text(payload.get("user_login")),
                                "display_name": name,
                                "display_version": _normalize_text(item.get("display_version")),
                                "publisher": _normalize_text(item.get("publisher")),
                                "install_date": _normalize_text(item.get("install_date")),
                                "collected_at": software.get("collected_at"),
                            }
                        )

            return {"hosts": list(hosts.values()), "items": items}

    @staticmethod
    def _folded_search_expr(column):
        """lower() + ё→е: зеркало _fold_search_text для SQL LIKE-паттернов."""
        return func.replace(func.lower(column), "ё", "е")

    def search_host_keys(
        self,
        query: str,
        search_fields: set[str],
        db_ids: list[str] | None = None,
        include_payload: bool = False,
    ) -> set[str] | None:
        """Возвращает mac-ключи хостов по индексным LIKE-колонкам.

        Запрос разбивается на токены по пробелам (фолдинг: lower + ё→е) и
        трактуется как AND: ключи по каждому токену пересекаются — пересечение
        надмножеств остаётся надмножеством AND-ответа, точность даёт
        Python-фильтр на стороне API.
        """
        tokens = [
            token
            for token in re.split(r"\s+", _normalize_text(query).lower().replace("ё", "е"))
            if token
        ]
        if not tokens:
            return None
        fields = set(search_fields or set())
        if "network" in fields:
            return None
        with app_session(self._database_url) as session:
            result: set[str] | None = None
            for token in tokens:
                token_keys = self._search_token_host_keys(session, token, fields, include_payload)
                if token_keys is None:
                    return None
                result = token_keys if result is None else (result & token_keys)
                if not result:
                    return set()
        result = result or set()
        if db_ids:
            scoped = self.list_mac_addresses_for_db_ids(db_ids)
            if scoped:
                result = {item for item in result if item in scoped}
            else:
                return set()
        return result

    def _search_token_host_keys(
        self,
        session,
        token: str,
        fields: set[str],
        include_payload: bool,
    ) -> set[str] | None:
        # SQLite lower() — только ASCII: LIKE по кириллице надёжно не сматчится,
        # поэтому честно просим полный скан вместо пустого кандидат-набора.
        if session.bind.dialect.name == "sqlite" and any(ord(ch) > 127 for ch in token):
            return None
        folded = self._folded_search_expr
        pattern = f"%{token}%"
        escaped_pattern = (
            f"%{token.replace(chr(92), chr(92) * 2)}%"
            if "\\" in token
            else pattern
        )
        keys: set[str] = set()
        host_conditions = []
        if "identity" in fields:
            host_conditions.extend(
                [
                    folded(AppInventoryHost.hostname).like(pattern),
                    folded(AppInventoryHost.mac_address).like(pattern),
                    folded(AppInventoryHost.ip_primary).like(pattern),
                ]
            )
            # MAC без разделителей: 'aabbccddeeff' матчит 'AA:BB:CC:DD:EE:FF'.
            if len(token) >= 4 and re.fullmatch(r"[0-9a-f]+", token):
                host_conditions.append(
                    func.replace(
                        func.replace(func.lower(AppInventoryHost.mac_address), ":", ""),
                        "-",
                        "",
                    ).like(pattern)
                )
        if "user" in fields:
            host_conditions.extend(
                [
                    folded(AppInventoryHost.user_login).like(pattern),
                    folded(AppInventoryHost.user_full_name).like(pattern),
                ]
            )
        payload_scan_needed = False
        if include_payload:
            if fields & {"profiles", "outlook"}:
                # Folder names и производные outlook-пути пока не нормализованы полностью.
                payload_scan_needed = True
            elif "identity" in fields and re.fullmatch(r"[0-9a-f:.]+", token):
                # В identity payload_json нужен только для альтернативных ip_list;
                # hostname/MAC/ip_primary уже имеют indexed host columns.
                payload_scan_needed = True
        if payload_scan_needed:
            host_conditions.append(folded(AppInventoryHost.payload_json).like(pattern))
            if escaped_pattern != pattern:
                host_conditions.append(func.lower(AppInventoryHost.payload_json).like(escaped_pattern))
        if host_conditions:
            keys.update(
                str(item or "")
                for item in session.scalars(
                    select(AppInventoryHost.mac_address).where(or_(*host_conditions))
                ).all()
            )
        if "profiles" in fields:
            keys.update(
                str(item or "")
                for item in session.scalars(
                    select(AppInventoryUserProfile.mac_address).where(
                        or_(
                            folded(AppInventoryUserProfile.user_name).like(pattern),
                            folded(AppInventoryUserProfile.profile_path).like(pattern),
                        )
                    )
                ).all()
            )
        if "outlook" in fields:
            keys.update(
                str(item or "")
                for item in session.scalars(
                    select(AppInventoryOutlookFile.mac_address).where(
                        or_(
                            folded(AppInventoryOutlookFile.file_path).like(pattern),
                            folded(AppInventoryOutlookFile.file_type).like(pattern),
                            folded(AppInventoryOutlookFile.kind).like(pattern),
                        )
                    )
                ).all()
            )
        if "location" in fields or "database" in fields or "user" in fields:
            context_conditions = []
            if "location" in fields:
                context_conditions.extend(
                    [
                        folded(AppInventoryHostSqlContext.branch_name).like(pattern),
                        folded(AppInventoryHostSqlContext.location_name).like(pattern),
                    ]
                )
            if "database" in fields:
                context_conditions.append(folded(AppInventoryHostSqlContext.db_id).like(pattern))
            if "user" in fields:
                context_conditions.append(folded(AppInventoryHostSqlContext.employee_name).like(pattern))
            if context_conditions:
                keys.update(
                    str(item or "")
                    for item in session.scalars(
                        select(AppInventoryHostSqlContext.mac_address).where(or_(*context_conditions))
                    ).all()
                )
        return {item for item in keys if item}

    def list_mac_addresses_for_db_ids(
        self,
        db_ids: list[str],
        *,
        branch: str | None = None,
    ) -> set[str]:
        """Return MAC addresses linked to ITINVENT SQL contexts for the given databases."""
        normalized_db_ids = [_normalize_text(item) for item in db_ids or [] if _normalize_text(item)]
        if not normalized_db_ids:
            return set()
        branch_value = _normalize_text(branch).lower()
        with app_session(self._database_url) as session:
            stmt = select(AppInventoryHostSqlContext.mac_address).where(
                AppInventoryHostSqlContext.db_id.in_(normalized_db_ids),
                _bound_context_condition(),
            )
            if branch_value:
                stmt = stmt.where(func.lower(AppInventoryHostSqlContext.branch_name) == branch_value)
            rows = session.scalars(stmt.distinct()).all()
        return {str(item or "").strip() for item in rows if str(item or "").strip()}

    def list_unassigned_host_keys(self, db_ids: list[str] | None = None) -> set[str]:
        """Return host MACs that have no SQL context in the given databases."""
        normalized_db_ids = [_normalize_text(item) for item in db_ids or [] if _normalize_text(item)] if db_ids is not None else None
        with app_session(self._database_url) as session:
            ctx_macs = select(AppInventoryHostSqlContext.mac_address).where(
                AppInventoryHostSqlContext.mac_address != "",
                _bound_context_condition(),
            )
            ctx_hostnames = select(func.lower(AppInventoryHostSqlContext.hostname)).where(
                AppInventoryHostSqlContext.hostname != "",
                _bound_context_condition(),
            )
            if normalized_db_ids:
                ctx_macs = ctx_macs.where(AppInventoryHostSqlContext.db_id.in_(normalized_db_ids))
                ctx_hostnames = ctx_hostnames.where(AppInventoryHostSqlContext.db_id.in_(normalized_db_ids))
            stmt = select(AppInventoryHost.mac_address).where(
                AppInventoryHost.mac_address.notin_(ctx_macs),
                or_(
                    AppInventoryHost.hostname.is_(None),
                    func.lower(AppInventoryHost.hostname).notin_(ctx_hostnames),
                ),
            )
            rows = session.scalars(stmt).all()
        return {str(item or "").strip() for item in rows if str(item or "").strip()}

    def list_host_keys_for_context(
        self,
        db_ids: list[str],
        *,
        branch_name: str | None = None,
    ) -> set[str]:
        """Return host MACs having an SQL context in the given databases (optionally by branch)."""
        normalized_db_ids = [_normalize_text(item) for item in db_ids or [] if _normalize_text(item)]
        if not normalized_db_ids:
            return set()
        branch_value = _normalize_text(branch_name).lower()
        with app_session(self._database_url) as session:
            ctx_stmt = select(
                AppInventoryHostSqlContext.mac_address,
                AppInventoryHostSqlContext.hostname,
            ).where(
                AppInventoryHostSqlContext.db_id.in_(normalized_db_ids),
                _bound_context_condition(),
            )
            # SQLite lower() — только ASCII: кириллическая ветка не сматчится,
            # поэтому там отдаём всех по db_ids (Python-фильтр сузит по ветке).
            if branch_value and session.bind.dialect.name != "sqlite":
                ctx_stmt = ctx_stmt.where(
                    func.lower(AppInventoryHostSqlContext.branch_name) == branch_value
                )
            ctx_rows = session.execute(ctx_stmt.distinct()).all()
            ctx_macs = {str(item[0] or "").strip() for item in ctx_rows}
            ctx_macs.discard("")
            ctx_hostnames = {str(item[1] or "").strip() for item in ctx_rows}
            ctx_hostnames.discard("")
            ctx_hostnames_lower = {item.lower() for item in ctx_hostnames}
            conditions = []
            if ctx_macs:
                conditions.append(AppInventoryHost.mac_address.in_(ctx_macs))
            if ctx_hostnames:
                conditions.append(
                    or_(
                        func.lower(AppInventoryHost.hostname).in_(ctx_hostnames_lower),
                        AppInventoryHost.hostname.in_(ctx_hostnames),
                    )
                )
            if not conditions:
                return set()
            stmt = select(AppInventoryHost.mac_address).where(or_(*conditions))
            rows = session.scalars(stmt).all()
        return {str(item or "").strip() for item in rows if str(item or "").strip()}

    def list_host_keys_by_status(
        self,
        status_value: str,
        *,
        now_ts: int,
        online_max_age_seconds: int,
        stale_max_age_seconds: int,
    ) -> set[str]:
        """Return host MACs whose last_seen_at matches the computed status bucket."""
        value = _normalize_text(status_value).lower()
        online_cutoff = int(now_ts) - int(online_max_age_seconds)
        stale_cutoff = int(now_ts) - int(stale_max_age_seconds)
        if value == "online":
            cond = AppInventoryHost.last_seen_at >= online_cutoff
        elif value == "stale":
            cond = and_(
                AppInventoryHost.last_seen_at >= stale_cutoff,
                AppInventoryHost.last_seen_at < online_cutoff,
            )
        elif value == "offline":
            cond = and_(
                AppInventoryHost.last_seen_at > 0,
                AppInventoryHost.last_seen_at < stale_cutoff,
            )
        elif value == "unknown":
            cond = or_(
                AppInventoryHost.last_seen_at.is_(None),
                AppInventoryHost.last_seen_at <= 0,
            )
        else:
            return set()
        # NULL-колонку включаем всегда: payload.timestamp может дать любой статус,
        # финальную проверку делает Python-фильтр по обогащённой записи.
        stmt = select(AppInventoryHost.mac_address).where(
            or_(cond, AppInventoryHost.last_seen_at.is_(None))
        )
        with app_session(self._database_url) as session:
            rows = session.scalars(stmt).all()
        return {str(item or "").strip() for item in rows if str(item or "").strip()}

    def list_changed_host_keys(self, since_ts: int) -> set[str]:
        """Return host MACs that have change events with detected_at >= since_ts."""
        with app_session(self._database_url) as session:
            rows = session.execute(
                select(AppInventoryChangeEvent.mac_address, AppInventoryChangeEvent.hostname)
                .where(AppInventoryChangeEvent.detected_at >= int(since_ts))
                .distinct()
            ).all()
            event_macs = {_normalize_mac(str(item[0] or "")) for item in rows}
            event_macs.discard("")
            event_hosts_raw = {str(item[1] or "").strip() for item in rows if not item[0]}
            event_hosts_raw.discard("")
            event_hosts_lower = {item.lower() for item in event_hosts_raw}
            conditions = []
            if event_macs:
                conditions.append(AppInventoryHost.mac_address.in_(event_macs))
            if event_hosts_raw:
                conditions.append(
                    or_(
                        func.lower(AppInventoryHost.hostname).in_(event_hosts_lower),
                        AppInventoryHost.hostname.in_(event_hosts_raw),
                    )
                )
            if not conditions:
                return set()
            stmt = select(AppInventoryHost.mac_address).where(or_(*conditions))
            matched = session.scalars(stmt).all()
        return {str(item or "").strip() for item in matched if str(item or "").strip()}

    def data_version_probe(self) -> tuple:
        """Light fingerprint of inventory tables for caching/ETag validation."""
        with app_session(self._database_url) as session:
            host_max, host_count, hidden_count = session.execute(
                select(
                    func.max(AppInventoryHost.updated_at),
                    func.count(),
                    func.count(AppInventoryHost.hidden_at),
                ).select_from(AppInventoryHost)
            ).one()
            ctx_max, ctx_count = session.execute(
                select(
                    func.max(AppInventoryHostSqlContext.updated_at),
                    func.count(),
                ).select_from(AppInventoryHostSqlContext)
            ).one()
            ev_max, ev_count = session.execute(
                select(
                    func.max(AppInventoryChangeEvent.detected_at),
                    func.count(),
                ).select_from(AppInventoryChangeEvent)
            ).one()
        return (
            str(host_max or ""),
            int(host_count or 0),
            int(hidden_count or 0),
            str(ctx_max or ""),
            int(ctx_count or 0),
            int(ev_max or 0),
            int(ev_count or 0),
        )

    def content_version_probe(self) -> tuple:
        """Отпечаток содержимого инвентаря для кэша списка и ETag.

        Heartbeat (report_type='heartbeat') пишет updated_at почти постоянно при 5000+ хостах,
        поэтому такие записи в max(updated_at) не входят: их влияние на список (last_seen_at, статус)
        ограничивается TTL кэша в inventory.py.
        """
        with app_session(self._database_url) as session:
            content_max, host_count, hidden_count, hidden_max = session.execute(
                select(
                    func.max(
                        case(
                            (
                                or_(AppInventoryHost.report_type.is_(None), AppInventoryHost.report_type != "heartbeat"),
                                AppInventoryHost.updated_at,
                            ),
                        )
                    ),
                    func.count(),
                    func.count(AppInventoryHost.hidden_at),
                    func.max(AppInventoryHost.hidden_at),
                ).select_from(AppInventoryHost)
            ).one()
            ctx_max, ctx_count = session.execute(
                select(
                    func.max(AppInventoryHostSqlContext.updated_at),
                    func.count(),
                ).select_from(AppInventoryHostSqlContext)
            ).one()
            ev_max, ev_count = session.execute(
                select(
                    func.max(AppInventoryChangeEvent.detected_at),
                    func.count(),
                ).select_from(AppInventoryChangeEvent)
            ).one()
        return (
            str(content_max or ""),
            int(host_count or 0),
            int(hidden_count or 0),
            int(hidden_max or 0),
            str(ctx_max or ""),
            int(ctx_count or 0),
            int(ev_max or 0),
            int(ev_count or 0),
        )

    def get_sql_context(self, *, mac_address: str, hostname: str, db_id: str) -> Optional[dict[str, Any]]:
        normalized_mac = _normalize_mac(mac_address)
        normalized_hostname = _normalize_text(hostname).lower()
        normalized_db_id = _normalize_text(db_id)
        if not normalized_db_id or (not normalized_mac and not normalized_hostname):
            return None
        with app_session(self._database_url) as session:
            stmt = select(AppInventoryHostSqlContext).where(AppInventoryHostSqlContext.db_id == normalized_db_id)
            if normalized_mac:
                stmt = stmt.where(AppInventoryHostSqlContext.mac_address == normalized_mac)
            else:
                stmt = stmt.where(AppInventoryHostSqlContext.hostname == normalized_hostname)
            row = session.scalars(stmt.order_by(AppInventoryHostSqlContext.updated_at.desc())).first()
            if row is None:
                return None
            return {
                "branch_no": row.branch_no,
                "branch_name": row.branch_name,
                "location_name": row.location_name,
                "employee_name": row.employee_name,
                "inv_no": row.inventory_inv_no,
                "model_name": row.inventory_model_name,
                "ip_address": row.ip_address,
            }

    def list_sql_contexts(
        self,
        *,
        hosts: list[dict[str, Any]],
        db_ids: list[str],
    ) -> dict[tuple[str, str, str], dict[str, Any]]:
        normalized_db_ids = [_normalize_text(item) for item in db_ids or [] if _normalize_text(item)]
        if not hosts or not normalized_db_ids:
            return {}

        macs: set[str] = set()
        hostnames: set[str] = set()
        for host in hosts:
            if not isinstance(host, dict):
                continue
            mac = _normalize_mac(host.get("mac_address"))
            hostname = _normalize_text(host.get("hostname")).lower()
            if mac:
                macs.add(mac)
            if hostname:
                hostnames.add(hostname)
        if not macs and not hostnames:
            return {}

        # PostgreSQL can use the MAC and hostname indexes for a page. For fleet-sized
        # lists and SQLite, keep the original catalogue query and Python set lookup.
        with app_session(self._database_url) as session:
            stmt = (
                select(*_CONTEXT_PAYLOAD_COLUMNS)
                .where(AppInventoryHostSqlContext.db_id.in_(normalized_db_ids))
                .where(_bound_context_condition())
                .order_by(AppInventoryHostSqlContext.updated_at.desc())
            )
            if len(hosts) <= 500 and session.get_bind().dialect.name == "postgresql":
                filters = []
                for column, keys in (
                    (AppInventoryHostSqlContext.mac_address, macs),
                    (AppInventoryHostSqlContext.hostname, hostnames),
                ):
                    # Invalid text cannot match a PostgreSQL value or be sent as a parameter.
                    valid = [key for key in keys if not re.search(r"[\x00\ud800-\udfff]", key)]
                    if valid:
                        filters.append(column.in_(valid))
                if not filters:
                    return {}
                narrowed = stmt.add_columns(AppInventoryHostSqlContext.updated_at).where(or_(*filters))
                fetched = session.execute(narrowed).all()
                if _has_context_alias_tie(fetched):
                    fetched = session.execute(stmt).all()
            else:
                fetched = session.execute(stmt).all()
        rows = [
            row
            for row in fetched
            if (row.mac_address and row.mac_address in macs) or (row.hostname and row.hostname in hostnames)
        ]

        contexts: dict[tuple[str, str, str], dict[str, Any]] = {}
        for row in rows:
            mac = _normalize_mac(row.mac_address)
            hostname = _normalize_text(row.hostname).lower()
            db_id = _normalize_text(row.db_id)
            if not db_id:
                continue
            payload = {
                "branch_no": row.branch_no,
                "branch_name": row.branch_name,
                "location_name": row.location_name,
                "employee_name": row.employee_name,
                "inv_no": row.inventory_inv_no,
                "model_name": row.inventory_model_name,
                "ip_address": row.ip_address,
            }
            for key in (
                (mac, hostname, db_id),
                (mac, "", db_id),
                ("", hostname, db_id),
            ):
                if (key[0] or key[1]) and key not in contexts:
                    contexts[key] = payload
        return contexts

    def list_host_identity_rows(self) -> list[dict[str, Any]]:
        """Лёгкие identity/metadata rows без payload_json для visibility resolution."""
        with app_session(self._database_url) as session:
            rows = session.execute(
                select(
                    AppInventoryHost.mac_address,
                    AppInventoryHost.hostname,
                    AppInventoryHost.last_seen_at,
                    AppInventoryHost.hidden_at,
                ).order_by(AppInventoryHost.mac_address.asc())
            ).all()
        return [
            {
                "mac_address": str(mac or "").strip(),
                "hostname": str(hostname or "").strip(),
                "last_seen_at": int(last_seen_at or 0),
                "hidden_at": int(hidden_at or 0) if hidden_at is not None else None,
            }
            for mac, hostname, last_seen_at, hidden_at in rows
            if str(mac or "").strip()
        ]

    def list_bound_context_rows(self) -> list[dict[str, Any]]:
        with app_session(self._database_url) as session:
            rows = session.scalars(
                select(AppInventoryHostSqlContext).where(_bound_context_condition())
            ).all()
            return [
                {
                    "id": int(row.id),
                    "mac_address": _normalize_mac(row.mac_address),
                    "hostname": _normalize_text(row.hostname).lower(),
                    "db_id": _normalize_text(row.db_id),
                    "inv_no": _normalize_text(row.inventory_inv_no),
                    "branch_no": _normalize_text(row.branch_no),
                    "branch_name": _normalize_text(row.branch_name),
                    "location_name": _normalize_text(row.location_name),
                    "employee_name": _normalize_text(row.employee_name),
                    "model_name": _normalize_text(row.inventory_model_name),
                    "ip_address": _normalize_text(row.ip_address),
                }
                for row in rows
            ]

    def apply_sql_context_updates(self, updates: list[dict[str, Any]], *, batch_size: int = 200) -> int:
        """Пакетное обновление полей привязок; update содержит id и поля из _CONTEXT_BATCH_FIELDS."""
        items = [item for item in updates or [] if item.get("id") is not None]
        now = _utcnow()
        total = 0
        step = max(1, int(batch_size))
        for start in range(0, len(items), step):
            chunk = items[start:start + step]
            with app_session(self._database_url) as session:
                rows = {
                    row.id: row
                    for row in session.scalars(
                        select(AppInventoryHostSqlContext).where(
                            AppInventoryHostSqlContext.id.in_([int(item["id"]) for item in chunk])
                        )
                    ).all()
                }
                for item in chunk:
                    row = rows.get(int(item["id"]))
                    if row is None:
                        continue
                    for column, value in item.items():
                        attribute = _CONTEXT_BATCH_FIELDS.get(column)
                        if attribute is None:
                            continue
                        text_value = _normalize_text(value)
                        if column == "hostname":
                            text_value = text_value.lower()
                        setattr(row, attribute, text_value or None)
                    row.updated_at = now
                    total += 1
        return total

    def clear_sql_context_bindings(self, ids: list[int], *, batch_size: int = 200) -> int:
        """Снимает привязку: карточка исчезла. Строка остаётся, inv_no и поля очищаются."""
        unique_ids = sorted({int(item) for item in ids or []})
        now = _utcnow()
        total = 0
        step = max(1, int(batch_size))
        for start in range(0, len(unique_ids), step):
            chunk = unique_ids[start:start + step]
            with app_session(self._database_url) as session:
                for row in session.scalars(
                    select(AppInventoryHostSqlContext).where(AppInventoryHostSqlContext.id.in_(chunk))
                ).all():
                    row.inventory_inv_no = None
                    row.branch_no = None
                    row.branch_name = None
                    row.location_name = None
                    row.employee_name = None
                    row.inventory_model_name = None
                    row.ip_address = None
                    row.updated_at = now
                    total += 1
        return total

    def bind_sql_context_row(
        self,
        *,
        mac_address: str,
        hostname: str,
        db_id: str,
        context: dict[str, Any],
    ) -> bool:
        """Создаёт или обновляет привязку по MAC+БД (для хостов без MAC — по hostname+БД).

        Имя хоста обновляется в существующей строке; лишние строки того же MAC+БД удаляются.
        """
        normalized_mac = _normalize_mac(mac_address)
        normalized_hostname = _normalize_text(hostname).lower()
        normalized_db_id = _normalize_text(db_id)
        inv_no = _normalize_text(context.get("inv_no") or context.get("inventory_inv_no"))
        if not normalized_db_id or not inv_no or (not normalized_mac and not normalized_hostname):
            return False
        now = _utcnow()
        with app_session(self._database_url) as session:
            stmt = select(AppInventoryHostSqlContext).where(
                AppInventoryHostSqlContext.db_id == normalized_db_id,
                AppInventoryHostSqlContext.mac_address == normalized_mac,
            )
            if not normalized_mac:
                stmt = stmt.where(AppInventoryHostSqlContext.hostname == normalized_hostname)
            rows = session.scalars(
                stmt.order_by(AppInventoryHostSqlContext.updated_at.desc(), AppInventoryHostSqlContext.id.desc())
            ).all()
            if rows:
                row = rows[0]
                for extra in rows[1:]:
                    session.delete(extra)
                # Удаления уходят в БД до переименования, иначе возможен конфликт уникального ключа.
                session.flush()
            else:
                row = AppInventoryHostSqlContext(
                    mac_address=normalized_mac,
                    hostname=normalized_hostname,
                    db_id=normalized_db_id,
                )
                session.add(row)
            row.hostname = normalized_hostname
            row.branch_no = _normalize_text(context.get("branch_no")) or None
            row.branch_name = _normalize_text(context.get("branch_name")) or None
            row.location_name = _normalize_text(context.get("location_name")) or None
            row.employee_name = _normalize_text(context.get("employee_name")) or None
            row.inventory_inv_no = inv_no
            row.inventory_model_name = _normalize_text(context.get("model_name") or context.get("inventory_model_name")) or None
            row.ip_address = _normalize_text(context.get("ip_address")) or None
            row.updated_at = now
        return True

    def upsert_sql_context(self, *, mac_address: str, hostname: str, db_id: str, context: dict[str, Any]) -> None:
        normalized_mac = _normalize_mac(mac_address)
        normalized_hostname = _normalize_text(hostname).lower()
        normalized_db_id = _normalize_text(db_id)
        if not normalized_db_id or (not normalized_mac and not normalized_hostname) or not isinstance(context, dict):
            return
        now = _utcnow()
        with app_session(self._database_url) as session:
            row = session.scalars(
                select(AppInventoryHostSqlContext).where(
                    AppInventoryHostSqlContext.mac_address == normalized_mac,
                    AppInventoryHostSqlContext.hostname == normalized_hostname,
                    AppInventoryHostSqlContext.db_id == normalized_db_id,
                )
            ).first()
            if row is None:
                row = AppInventoryHostSqlContext(
                    mac_address=normalized_mac,
                    hostname=normalized_hostname,
                    db_id=normalized_db_id,
                )
                session.add(row)
            row.branch_no = _normalize_text(context.get("branch_no")) or None
            row.branch_name = _normalize_text(context.get("branch_name")) or None
            row.location_name = _normalize_text(context.get("location_name")) or None
            row.employee_name = _normalize_text(context.get("employee_name")) or None
            row.inventory_inv_no = _normalize_text(context.get("inv_no") or context.get("inventory_inv_no")) or None
            row.inventory_model_name = _normalize_text(context.get("model_name") or context.get("inventory_model_name")) or None
            row.ip_address = _normalize_text(context.get("ip_address")) or None
            row.updated_at = now

    def check_identity(self, payload: dict[str, Any]) -> dict[str, Any]:
        """Return the same snapshot whose ownership was checked, without a second read."""
        host_key = _payload_host_key(payload)
        with app_session(self._database_url) as session:
            row = session.get(AppInventoryHost, host_key)
            previous = self._row_payload(row) if row is not None else {}
            claim = inventory_identity.validate(previous, payload)
            if claim:
                exists = _check_identity_owner(session, claim["id"], host_key, register=False)
                if previous.get("inventory_identity") and not exists:
                    raise inventory_identity.IdentityConflict("Inventory identity conflict")
            return previous

    def upsert_host(self, payload: dict[str, Any], change_events: list[dict[str, Any]] | None = None, *,
                    identity_report: dict[str, Any] | None = None) -> bool:
        """Store an already merged snapshot and its change events in one transaction."""
        host_key = _payload_host_key(payload)
        if not host_key:
            return False
        stored_payload = dict(payload)
        now = _utcnow()
        with app_session(self._database_url) as session:
            row = session.get(AppInventoryHost, host_key, with_for_update=True)
            return self._upsert_host_locked(session, row, host_key, stored_payload, change_events, now, identity_report)

    def upsert_host_merged(
        self,
        incoming_payload: dict[str, Any],
        merge_builder,
    ) -> bool:
        """Build and store the merged snapshot while the host row is locked.

        ``merge_builder`` receives the payload read after ``SELECT ... FOR UPDATE``.
        It must return ``(merged_payload, change_events)`` or ``None`` when the
        incoming report became stale against that fresh persisted state. Keeping
        the merge here prevents concurrent writers from losing sections that were
        committed after an unlocked pre-read.
        """
        host_key = _payload_host_key(incoming_payload)
        if not host_key:
            return False
        now = _utcnow()
        # The first insert of a host has no row to lock. If a concurrent writer
        # wins that insert, retry once in a fresh transaction: the second attempt
        # locks the now-existing row and merges against its committed payload.
        for attempt in (1, 2):
            try:
                with app_session(self._database_url) as session:
                    row = session.get(AppInventoryHost, host_key, with_for_update=True)
                    persisted_payload = self._row_payload(row) if row is not None else {}
                    merge_result = merge_builder(dict(persisted_payload) if row is not None else None)
                    if merge_result is None:
                        return False
                    stored_payload, change_events = merge_result
                    if not isinstance(stored_payload, dict):
                        return False
                    return self._upsert_host_locked(
                        session,
                        row,
                        host_key,
                        dict(stored_payload),
                        change_events,
                        now,
                        identity_report=incoming_payload,
                    )
            except IntegrityError:
                if attempt == 2:
                    raise
        return False

    def _upsert_host_locked(
        self,
        session,
        row,
        host_key: str,
        stored_payload: dict[str, Any],
        change_events: list[dict[str, Any]] | None,
        now: datetime,
        identity_report: dict[str, Any] | None = None,
    ) -> bool:
        incoming_timestamp = _to_int(stored_payload.get("timestamp"), 0)
        if stored_payload.get("last_seen_at") in (None, "") and incoming_timestamp > 0:
            stored_payload["last_seen_at"] = incoming_timestamp
        persisted_payload = self._row_payload(row) if row is not None else {}
        if row is not None:
            persisted_timestamp = _to_int(persisted_payload.get("timestamp"), 0)
            if persisted_timestamp > 0 and incoming_timestamp > 0 and incoming_timestamp < persisted_timestamp:
                return False
            if persisted_payload.get("inventory_identity") and incoming_timestamp > 0 and incoming_timestamp < _to_int(row.last_seen_at, 0):
                return False
        claim = inventory_identity.validate(persisted_payload, identity_report if identity_report is not None else stored_payload)
        stored_payload.pop("inventory_identity", None)
        if claim is not None:
            if persisted_payload.get("inventory_identity") and not _check_identity_owner(session, claim["id"], host_key, register=False):
                raise inventory_identity.IdentityConflict("Inventory identity conflict")
            _check_identity_owner(session, claim["id"], host_key, register=True)
            stored_payload["inventory_identity"] = claim
        if stored_payload.get("report_type") == "heartbeat":
            for field in ("hardware_passport", "last_full_snapshot_at", "software_inventory"):
                if field in persisted_payload:
                    stored_payload[field] = persisted_payload[field]
                else:
                    stored_payload.pop(field, None)
        if row is None:
            row = AppInventoryHost(mac_address=host_key)
            session.add(row)
            stored_payload.pop("last_inventory_refresh_id", None)
            runtime = stored_payload.get("agent_runtime")
            if isinstance(runtime, dict):
                stored_payload["agent_runtime"] = {key: value for key, value in runtime.items() if key != "inventory_refresh_id"}
        else:
            new_runtime = stored_payload.get("agent_runtime")
            persisted_timestamp = _to_int(persisted_payload.get("timestamp"), 0)
            if persisted_timestamp > 0 and incoming_timestamp > 0 and incoming_timestamp < persisted_timestamp:
                return False

            completed_id = stored_payload.get("last_inventory_refresh_id")
            runtime_id = new_runtime.get("inventory_refresh_id") if isinstance(new_runtime, dict) else None
            proposed = stored_payload.get("report_type") == "full_snapshot" and completed_id and completed_id == runtime_id
            if proposed:
                from backend.services.inventory_refresh import _pending_token

                try:
                    with session.begin_nested():
                        control = session.get(AppJsonDocument, f"inventory-control-{host_key}.json", with_for_update=True)
                        state = json.loads(control.payload_json) if control is not None else {}
                        pending = _pending_token(state.get("refresh"), stored_payload.get("hostname"), int(time.time()))
                except Exception as exc:
                    logger.warning("Inventory refresh validation unavailable: %s", type(exc).__name__)
                    pending = None
                proposed = pending == completed_id
                if not proposed:
                    stored_payload["agent_runtime"] = {
                        key: value for key, value in new_runtime.items() if key != "inventory_refresh_id"
                    }
            if not proposed:
                if "last_inventory_refresh_id" in persisted_payload:
                    stored_payload["last_inventory_refresh_id"] = persisted_payload["last_inventory_refresh_id"]
                else:
                    stored_payload.pop("last_inventory_refresh_id", None)
            if "resource_history" in persisted_payload or "resource_history" in stored_payload:
                stored_payload["resource_history"] = _merge_resource_history(
                    persisted_payload.get("resource_history"), stored_payload.get("resource_history"), incoming_timestamp
                )

            persisted_last_seen_at = _to_int(row.last_seen_at, 0)
            incoming_last_seen_at = _to_int(stored_payload.get("last_seen_at"), 0)
            if persisted_last_seen_at > incoming_last_seen_at:
                stored_payload["last_seen_at"] = persisted_last_seen_at

            persisted_full_snapshot_at = _to_int(row.last_full_snapshot_at, 0)
            incoming_full_snapshot_at = _to_int(stored_payload.get("last_full_snapshot_at"), 0)
            if persisted_full_snapshot_at > incoming_full_snapshot_at:
                stored_payload["last_full_snapshot_at"] = persisted_full_snapshot_at

        row.hostname = str(stored_payload.get("hostname") or "").strip() or None
        row.user_login = str(stored_payload.get("user_login") or "").strip() or None
        row.user_full_name = str(stored_payload.get("user_full_name") or "").strip() or None
        row.ip_primary = str(stored_payload.get("ip_primary") or "").strip() or None
        row.report_type = str(stored_payload.get("report_type") or "full_snapshot").strip() or "full_snapshot"
        row.last_seen_at = (
            int(stored_payload.get("last_seen_at"))
            if stored_payload.get("last_seen_at") not in (None, "")
            else None
        )
        row.last_full_snapshot_at = (
            int(stored_payload.get("last_full_snapshot_at"))
            if stored_payload.get("last_full_snapshot_at") not in (None, "")
            else None
        )
        row.payload_json = json.dumps(stored_payload, ensure_ascii=False)
        row.updated_at = now
        # Soft-hide flags are operator-owned; agent ingest must not clear them.
        previous_software_fingerprint = getattr(row, "software_fingerprint", None)
        software_rows, software_collected_at_json, software_item_count = _software_projection(stored_payload)
        software_fingerprint = _software_fingerprint(software_rows)
        row.software_indexed_at = now
        row.software_collected_at_json = software_collected_at_json
        row.software_item_count = software_item_count
        row.software_fingerprint = software_fingerprint
        self._replace_search_indexes(
            session,
            host_key,
            stored_payload,
            now,
            software_rows=software_rows,
            software_fingerprint=software_fingerprint,
            previous_software_fingerprint=previous_software_fingerprint,
        )
        for event in sorted(change_events or [], key=lambda item: _to_int(item.get("detected_at"), 0)):
            if isinstance(event, dict):
                self._apply_change_event(session, event)
        return True

    def set_host_hidden(
        self,
        mac_address: str,
        *,
        hidden: bool,
        hidden_by: str | None = None,
        hidden_reason: str | None = None,
        hidden_at: int | None = None,
    ) -> Optional[dict[str, Any]]:
        host_key = _normalize_mac(mac_address)
        if not host_key:
            return None
        with app_session(self._database_url) as session:
            row = session.get(AppInventoryHost, host_key)
            if row is None:
                return None
            if hidden:
                row.hidden_at = int(hidden_at if hidden_at is not None else time.time())
                row.hidden_by = str(hidden_by or "").strip() or None
                row.hidden_reason = str(hidden_reason or "").strip() or None
            else:
                row.hidden_at = None
                row.hidden_by = None
                row.hidden_reason = None
            session.flush()
            return self._row_payload(row)

    def delete_host(self, mac_address: str) -> Optional[dict[str, Any]]:
        """Полностью удалить хост и связанные строки (профили, outlook,
        sql-контексты, события изменений). Агент может пересоздать хост
        следующим отчётом — для скрытия без удаления используется hidden."""
        host_key = _normalize_mac(mac_address)
        if not host_key:
            return None
        with app_session(self._database_url) as session:
            row = session.get(AppInventoryHost, host_key, with_for_update=True)
            if row is None:
                return None
            hostname = _normalize_text(row.hostname).lower()
            payload = self._row_payload(row)
            identity = payload.get("inventory_identity")
            if isinstance(identity, dict) and isinstance(identity.get("id"), str):
                owner = session.get(AppJsonDocument, f"inventory-identity-{identity['id']}.json", with_for_update=True)
                if owner is not None:
                    try:
                        matches = json.loads(owner.payload_json) == {"mac": host_key}
                    except (ValueError, TypeError):
                        matches = False
                    if matches:
                        session.delete(owner)
            session.execute(
                delete(AppInventoryUserProfile).where(AppInventoryUserProfile.mac_address == host_key)
            )
            session.execute(
                delete(AppInventoryOutlookFile).where(AppInventoryOutlookFile.mac_address == host_key)
            )
            session.execute(
                delete(AppInventorySoftwareItem).where(AppInventorySoftwareItem.mac_address == host_key)
            )
            ctx_filters = [AppInventoryHostSqlContext.mac_address == host_key]
            if hostname:
                ctx_filters.append(AppInventoryHostSqlContext.hostname == hostname)
            session.execute(delete(AppInventoryHostSqlContext).where(or_(*ctx_filters)))
            event_filters = [AppInventoryChangeEvent.mac_address == host_key]
            if hostname:
                event_filters.append(func.lower(AppInventoryChangeEvent.hostname) == hostname)
            session.execute(delete(AppInventoryChangeEvent).where(or_(*event_filters)))
            session.delete(row)
            return payload

    def touch_host_presence(
        self,
        mac_address: str,
        *,
        last_seen_at: int,
        report_type: str,
        hostname: str | None = None,
        user_login: str | None = None,
        user_full_name: str | None = None,
        ip_primary: str | None = None,
        identity_report: dict[str, Any] | None = None,
    ) -> bool:
        host_key = _normalize_mac(mac_address)
        if not host_key:
            return False
        now = _utcnow()
        with app_session(self._database_url) as session:
            row = session.get(AppInventoryHost, host_key, with_for_update=True)
            if row is None:
                return False
            previous = self._row_payload(row)
            if (previous.get("inventory_identity") and identity_report is not None
                and _to_int(identity_report.get("timestamp"), 0) < _to_int(row.last_seen_at, 0)):
                return False
            if identity_report is not None:
                claim = inventory_identity.validate(previous, identity_report)
                if claim is not None:
                    if not _check_identity_owner(session, claim["id"], host_key, register=False):
                        raise inventory_identity.IdentityConflict("Inventory identity conflict")
                    old_runtime = previous.get("agent_runtime") if isinstance(previous.get("agent_runtime"), dict) else {}
                    new_runtime = identity_report.get("agent_runtime") if isinstance(identity_report.get("agent_runtime"), dict) else {}
                    if (claim != previous.get("inventory_identity")
                        or _normalize_text(previous.get("hostname")) != _normalize_text(identity_report.get("hostname"))
                        or old_runtime.get("observed_mac_address") != new_runtime.get("observed_mac_address")):
                        return False
            elif previous.get("inventory_identity"):
                return False
            incoming_last_seen_at = int(last_seen_at)
            persisted_last_seen_at = _to_int(row.last_seen_at, 0)
            if persisted_last_seen_at > incoming_last_seen_at:
                return True
            row.last_seen_at = incoming_last_seen_at
            row.report_type = str(report_type or "heartbeat").strip() or "heartbeat"
            normalized_hostname = str(hostname or "").strip()
            normalized_user_login = str(user_login or "").strip()
            normalized_user_full_name = str(user_full_name or "").strip()
            normalized_ip_primary = str(ip_primary or "").strip()
            if normalized_hostname:
                row.hostname = normalized_hostname
            if normalized_user_login:
                row.user_login = normalized_user_login
            if normalized_user_full_name:
                row.user_full_name = normalized_user_full_name
            if normalized_ip_primary:
                row.ip_primary = normalized_ip_primary
            return True

    def list_change_event_index_rows(self, since_ts: int | None = None) -> list[dict[str, Any]]:
        """Lightweight change-event identity rows for aggregate scans.

        Aggregate callers need only event id/timestamp/host identity. Keeping the
        large diff/signature JSON out of this query avoids decoding megabytes of
        event payloads when only the bounded latest page is displayed.
        """
        with app_session(self._database_url) as session:
            stmt = select(
                AppInventoryChangeEvent.event_id,
                AppInventoryChangeEvent.detected_at,
                AppInventoryChangeEvent.mac_address,
                AppInventoryChangeEvent.hostname,
                AppInventoryChangeEvent.change_types_json,
            )
            if since_ts is not None:
                stmt = stmt.where(AppInventoryChangeEvent.detected_at >= int(since_ts))
            rows = session.execute(
                stmt.order_by(
                    AppInventoryChangeEvent.detected_at.desc(),
                    AppInventoryChangeEvent.event_id.desc(),
                )
            ).all()
        return [
            {
                "event_id": str(row[0] or ""),
                "detected_at": int(row[1] or 0),
                "mac_address": str(row[2] or ""),
                "hostname": str(row[3] or ""),
                "change_types": self._decode_json(row[4], []),
            }
            for row in rows
        ]

    def list_change_events(
        self,
        since_ts: int | None = None,
        *,
        host_mac: str | None = None,
        host_hostname: str | None = None,
        event_ids: list[str] | set[str] | None = None,
        limit: int | None = None,
    ) -> list[dict[str, Any]]:
        """События изменений; при host_mac/host_hostname — только события одного хоста (фильтр в SQL).

        host_mac — нормализованный MAC (HEX, верхний регистр). Без MAC — события без MAC по hostname (lower).
        Разделители MAC (':', '-', '.', пробел) убираются в SQL; полный набор символов нормализуется в API.
        """
        requested_event_ids: list[str] | None = None
        if event_ids is not None:
            requested_event_ids = []
            seen_event_ids: set[str] = set()
            for item in event_ids:
                event_id = str(item or "").strip()
                if event_id and event_id not in seen_event_ids:
                    seen_event_ids.add(event_id)
                    requested_event_ids.append(event_id)
            if not requested_event_ids:
                return []

        with app_session(self._database_url) as session:
            rows = []
            id_chunks: list[list[str] | None] = [None]
            if requested_event_ids is not None:
                id_chunks = list(_chunks(requested_event_ids))
            for id_chunk in id_chunks:
                stmt = select(AppInventoryChangeEvent)
                if since_ts is not None:
                    stmt = stmt.where(AppInventoryChangeEvent.detected_at >= int(since_ts))
                if id_chunk is not None:
                    stmt = stmt.where(AppInventoryChangeEvent.event_id.in_(id_chunk))
                if host_mac is not None or host_hostname is not None:
                    mac_sql = func.upper(
                        func.replace(
                            func.replace(
                                func.replace(
                                    func.replace(func.coalesce(AppInventoryChangeEvent.mac_address, ""), ":", ""),
                                    "-",
                                    "",
                                ),
                                ".",
                                "",
                            ),
                            " ",
                            "",
                        )
                    )
                    normalized_mac = str(host_mac or "").strip().upper()
                    if normalized_mac:
                        stmt = stmt.where(mac_sql == normalized_mac)
                    else:
                        stmt = stmt.where(
                            mac_sql == "",
                            func.lower(func.coalesce(AppInventoryChangeEvent.hostname, "")) == str(host_hostname or "").strip().lower(),
                        )
                rows.extend(
                    session.scalars(
                        stmt.order_by(
                            AppInventoryChangeEvent.detected_at.desc(),
                            AppInventoryChangeEvent.event_id.desc(),
                        )
                    ).all()
                )
            rows.sort(key=lambda row: (int(row.detected_at or 0), str(row.event_id or "")), reverse=True)
            if limit is not None:
                rows = rows[: max(1, int(limit))]

        result: list[dict[str, Any]] = []
        for row in rows:
            event = {
                "event_id": str(row.event_id),
                "detected_at": int(row.detected_at),
                "mac_address": str(row.mac_address or ""),
                "hostname": str(row.hostname or ""),
                "change_types": self._decode_json(row.change_types_json, []),
                "diff": self._decode_json(row.diff_json, {}),
                "report_type": str(row.report_type or "full_snapshot"),
                "before_signature": self._decode_json(row.before_json, {}),
                "after_signature": self._decode_json(row.after_json, {}),
            }
            result.append(event)
        return result

    @staticmethod
    def _apply_change_event(session: Session, event: dict[str, Any]) -> None:
        event_id = str(event.get("event_id") or "").strip()
        if not event_id:
            return
        row = session.get(AppInventoryChangeEvent, event_id)
        if row is None:
            row = AppInventoryChangeEvent(event_id=event_id)
            session.add(row)
        row.mac_address = str(event.get("mac_address") or "").strip() or None
        row.hostname = str(event.get("hostname") or "").strip() or None
        row.detected_at = int(event.get("detected_at") or 0)
        row.report_type = str(event.get("report_type") or "full_snapshot").strip() or "full_snapshot"
        row.change_types_json = json.dumps(event.get("change_types") or [], ensure_ascii=False)
        row.diff_json = json.dumps(event.get("diff") or {}, ensure_ascii=False)
        row.before_json = json.dumps(event.get("before_signature") or {}, ensure_ascii=False)
        row.after_json = json.dumps(event.get("after_signature") or {}, ensure_ascii=False)
        row.created_at = _utcnow()

    def append_change_event(self, event: dict[str, Any]) -> None:
        if not str(event.get("event_id") or "").strip():
            return
        with app_session(self._database_url) as session:
            self._apply_change_event(session, event)

    # Pruning runs on every agent write; deleting an unbounded backlog in one statement would hold a long
    # lock on the write path, so each call removes at most one batch and later calls finish the backlog.
    PRUNE_BATCH_SIZE = 2000

    def _prune_change_events_in_session(self, session, cutoff_ts: int, *, batch_size: int | None = None) -> int:
        limit = max(1, int(batch_size or self.PRUNE_BATCH_SIZE))
        stmt = (
            select(AppInventoryChangeEvent.event_id)
            .where(AppInventoryChangeEvent.detected_at < int(cutoff_ts))
            .order_by(AppInventoryChangeEvent.detected_at.asc())
            .limit(limit)
        )
        dialect_name = getattr(getattr(session, "bind", None), "dialect", None)
        if getattr(dialect_name, "name", "") in {"postgresql", "mysql", "mariadb"}:
            stmt = stmt.with_for_update(skip_locked=True)
        event_ids = session.scalars(stmt).all()
        if not event_ids:
            return 0
        session.execute(delete(AppInventoryChangeEvent).where(AppInventoryChangeEvent.event_id.in_(event_ids)))
        return len(event_ids)

    def prune_change_events(self, cutoff_ts: int, *, batch_size: int | None = None) -> int:
        with app_session(self._database_url) as session:
            return self._prune_change_events_in_session(session, cutoff_ts, batch_size=batch_size)

    def replace_from_legacy(self, snapshot: dict[str, Any], changes: list[dict[str, Any]]) -> None:
        with app_session(self._database_url) as session:
            session.execute(delete(AppInventoryHost))
            session.execute(delete(AppInventoryChangeEvent))
            session.execute(delete(AppInventoryUserProfile))
            session.execute(delete(AppInventoryOutlookFile))
            session.execute(delete(AppInventorySoftwareItem))
            session.execute(delete(AppInventoryHostSqlContext))

            now = _utcnow()
            for item in snapshot.values():
                if not isinstance(item, dict):
                    continue
                host_key = _payload_host_key(item)
                if not host_key:
                    continue
                software_rows, software_collected_at_json, software_item_count = _software_projection(item)
                session.add(
                    AppInventoryHost(
                        mac_address=host_key,
                        hostname=str(item.get("hostname") or "").strip() or None,
                        user_login=str(item.get("user_login") or "").strip() or None,
                        user_full_name=str(item.get("user_full_name") or "").strip() or None,
                        ip_primary=str(item.get("ip_primary") or "").strip() or None,
                        report_type=str(item.get("report_type") or "full_snapshot").strip() or "full_snapshot",
                        last_seen_at=int(item.get("last_seen_at")) if item.get("last_seen_at") not in (None, "") else None,
                        last_full_snapshot_at=int(item.get("last_full_snapshot_at")) if item.get("last_full_snapshot_at") not in (None, "") else None,
                        payload_json=json.dumps(item, ensure_ascii=False),
                        software_indexed_at=now,
                        software_collected_at_json=software_collected_at_json,
                        software_item_count=software_item_count,
                        software_fingerprint=_software_fingerprint(software_rows),
                        updated_at=now,
                    )
                )
                self._replace_search_indexes(session, host_key, item, now)

            for event in changes:
                event_id = str((event or {}).get("event_id") or "").strip()
                if not event_id:
                    continue
                session.add(
                    AppInventoryChangeEvent(
                        event_id=event_id,
                        mac_address=str((event or {}).get("mac_address") or "").strip() or None,
                        hostname=str((event or {}).get("hostname") or "").strip() or None,
                        detected_at=int((event or {}).get("detected_at") or 0),
                        report_type=str((event or {}).get("report_type") or "full_snapshot").strip() or "full_snapshot",
                        change_types_json=json.dumps((event or {}).get("change_types") or [], ensure_ascii=False),
                        diff_json=json.dumps((event or {}).get("diff") or {}, ensure_ascii=False),
                        before_json=json.dumps((event or {}).get("before_signature") or {}, ensure_ascii=False),
                        after_json=json.dumps((event or {}).get("after_signature") or {}, ensure_ascii=False),
                        created_at=now,
                    )
                )

    def _replace_search_indexes(
        self,
        session,
        host_key: str,
        payload: dict[str, Any],
        now: datetime,
        *,
        software_rows: list[dict[str, Any]] | None = None,
        software_fingerprint: str | None = None,
        previous_software_fingerprint: str | None = None,
    ) -> None:
        profile_rows = _normalize_profile_rows(payload)
        outlook_rows = _normalize_outlook_file_rows(payload)

        def profile_key(row: dict[str, Any]) -> tuple:
            return (
                row.get("user_name"),
                row.get("profile_path"),
                int(row.get("total_size_bytes") or 0),
                int(row.get("files_count") or 0),
                int(row.get("dirs_count") or 0),
                int(row.get("errors_count") or 0),
                bool(row.get("partial")),
            )

        def outlook_key(row: dict[str, Any]) -> tuple:
            return (
                row.get("kind"),
                row.get("file_path"),
                row.get("file_type"),
                int(row.get("size_bytes") or 0),
                row.get("last_modified_at"),
            )

        def ordered_projection_key(parts: tuple) -> str:
            return json.dumps(parts, ensure_ascii=False, separators=(",", ":"), default=str)

        existing_profile_keys = sorted(
            ordered_projection_key(profile_key(
                {
                    "user_name": row.user_name,
                    "profile_path": row.profile_path,
                    "total_size_bytes": row.total_size_bytes,
                    "files_count": row.files_count,
                    "dirs_count": row.dirs_count,
                    "errors_count": row.errors_count,
                    "partial": row.partial,
                }
            ))
            for row in session.scalars(
                select(AppInventoryUserProfile).where(AppInventoryUserProfile.mac_address == host_key)
            ).all()
        )
        existing_outlook_keys = sorted(
            ordered_projection_key(outlook_key(
                {
                    "kind": row.kind,
                    "file_path": row.file_path,
                    "file_type": row.file_type,
                    "size_bytes": row.size_bytes,
                    "last_modified_at": row.last_modified_at,
                }
            ))
            for row in session.scalars(
                select(AppInventoryOutlookFile).where(AppInventoryOutlookFile.mac_address == host_key)
            ).all()
        )
        desired_profile_keys = sorted(ordered_projection_key(profile_key(row)) for row in profile_rows)
        desired_outlook_keys = sorted(ordered_projection_key(outlook_key(row)) for row in outlook_rows)
        # Replacing deterministic projections on every report turns unchanged
        # heartbeat/full snapshots into delete+insert write amplification. Compare
        # with the actual indexed rows instead: unchanged data costs two small
        # indexed reads, while missing/stale rows from mixed-version writers still
        # self-heal because their row set does not match the desired derivative.
        replace_profiles = existing_profile_keys != desired_profile_keys
        replace_outlook = existing_outlook_keys != desired_outlook_keys
        if replace_profiles:
            session.execute(delete(AppInventoryUserProfile).where(AppInventoryUserProfile.mac_address == host_key))
        if replace_outlook:
            session.execute(delete(AppInventoryOutlookFile).where(AppInventoryOutlookFile.mac_address == host_key))

        if software_rows is None:
            software_rows, _collected_at_json, _item_count = _software_projection(payload)
        if software_fingerprint is None:
            software_fingerprint = _software_fingerprint(software_rows)
        if previous_software_fingerprint != software_fingerprint:
            session.execute(delete(AppInventorySoftwareItem).where(AppInventorySoftwareItem.mac_address == host_key))
            for row in software_rows:
                session.add(
                    AppInventorySoftwareItem(
                        mac_address=host_key,
                        display_name=row["display_name"],
                        display_name_key=row["display_name_key"],
                        display_name_hash=row["display_name_hash"],
                        display_version=row["display_version"],
                        publisher=row["publisher"],
                        install_date=row["install_date"],
                        updated_at=now,
                    )
                )
        if replace_profiles:
            for row in profile_rows:
                session.add(
                    AppInventoryUserProfile(
                        mac_address=host_key,
                        user_name=row["user_name"],
                        profile_path=row["profile_path"],
                        total_size_bytes=row["total_size_bytes"],
                        files_count=row["files_count"],
                        dirs_count=row["dirs_count"],
                        errors_count=row["errors_count"],
                        partial=row["partial"],
                        updated_at=now,
                    )
                )
        if replace_outlook:
            for row in outlook_rows:
                session.add(
                    AppInventoryOutlookFile(
                        mac_address=host_key,
                        kind=row["kind"],
                        file_path=row["file_path"],
                        file_type=row["file_type"],
                        size_bytes=row["size_bytes"],
                        last_modified_at=row["last_modified_at"],
                        updated_at=now,
                    )
                )
