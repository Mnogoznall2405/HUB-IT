"""Inventory identity policy; persisted identity is owned by the server."""
from __future__ import annotations

import re
from typing import Any


class InventoryPayloadError(ValueError):
    """The report itself is unusable and must not be retried."""


class IdentityConflict(InventoryPayloadError):
    pass


def serial(value: Any) -> str | None:
    text = str(value or "").strip().casefold()
    compact = re.sub(r"[^a-z0-9]", "", text)
    if (
        not compact
        or len(text) > 512
        or len(set(compact)) == 1
        or compact in {
            "unknown", "none", "null", "na", "notapplicable", "notavailable",
            "systemserialnumber", "tobefilledbyoem", "defaultstring",
            "systemmanufacturer", "serialnumber", "unavailable",
            "invalid", "notspecified", "oem", "123456789", "0123456789",
        }
    ):
        return None
    return text


def _anchor(value: Any) -> str:
    if not isinstance(value, str):
        return ""
    value = value.strip()
    if not re.fullmatch(r"[0-9a-fA-F:.\-]+", value):
        return ""
    result = re.sub(r"[:.\-]", "", value).upper()
    if len(result) != 12 or result == "000000000000" or int(result[:2], 16) & 1:
        return ""
    return result


def validate(previous: dict, incoming: dict) -> dict | None:
    raw_old = previous.get("inventory_identity")
    if raw_old is not None and not isinstance(raw_old, dict):
        raise IdentityConflict("Inventory identity conflict")
    old = raw_old or {}
    runtime = incoming.get("agent_runtime")
    runtime = runtime if isinstance(runtime, dict) else {}
    if not old and "inventory_agent_id" not in runtime and "inventory_hardware_hash" not in runtime:
        return None

    uid = runtime.get("inventory_agent_id")
    hardware = runtime.get("inventory_hardware_hash")
    hostname = incoming.get("hostname")
    anchor = _anchor(incoming.get("mac_address"))
    observed = runtime.get("observed_mac_address")
    if (
        not isinstance(uid, str)
        or not re.fullmatch(r"[0-9a-f]{12}4[0-9a-f]{3}[89ab][0-9a-f]{15}", uid)
        or ("inventory_hardware_hash" in runtime and
            (not isinstance(hardware, str) or not re.fullmatch(r"[0-9a-f]{64}", hardware)))
        or not isinstance(hostname, str)
        or not hostname.strip()
        or len(hostname.strip()) > 255
        or not anchor
        or ("observed_mac_address" in runtime and
            (not isinstance(observed, str) or (observed != "" and not _anchor(observed))))
    ):
        raise IdentityConflict("Inventory identity conflict")

    hostname = hostname.strip()
    heartbeat = str(incoming.get("report_type") or "").strip().casefold() == "heartbeat"
    old_name = str(previous.get("hostname") or "").strip()
    old_serial = serial(old.get("serial")) or serial(previous.get("system_serial"))
    current_serial = serial(incoming.get("system_serial"))
    old_hash = old.get("hardware_hash")
    if previous and _anchor(previous.get("mac_address")) != anchor:
        raise IdentityConflict("Inventory identity conflict")
    if old_serial and current_serial and old_serial != current_serial:
        raise IdentityConflict("Inventory identity conflict")
    if old:
        if old.get("id") != uid or (old_hash and old_hash != hardware):
            raise IdentityConflict("Inventory identity conflict")
    elif (heartbeat
          or (previous and old_name.casefold() != hostname.casefold())
          or (previous and old_serial and not current_serial)):
        raise IdentityConflict("Inventory identity conflict")

    renames = list(old.get("renames") or [])[-16:]
    if old and old_name.casefold() != hostname.casefold():
        hash_match = bool(old_hash and hardware and old_hash == hardware)
        serial_match = not old_hash and not hardware and old_serial and old_serial == current_serial
        if heartbeat or not old_name or not (hash_match or serial_match):
            raise IdentityConflict("Inventory identity conflict")
        try:
            changed_at = int(incoming.get("timestamp") or 0)
        except (TypeError, ValueError, OverflowError):
            raise IdentityConflict("Inventory identity conflict") from None
        renames = (renames + [{"from": old_name, "to": hostname, "at": changed_at}])[-16:]

    return {
        "id": uid,
        "hardware_hash": old_hash or hardware,
        "serial": old_serial or current_serial,
        "renames": renames,
    }
