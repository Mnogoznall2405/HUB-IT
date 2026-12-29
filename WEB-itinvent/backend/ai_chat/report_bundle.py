# -*- coding: utf-8 -*-
"""Server-generated HUB report bundles for pinned mail draft cards.

One bundle is generated, frozen and encrypted server-side at draft creation; the
pending card carries only an opaque store key plus the non-secret manifest. Both
the download endpoint and the confirm-time send re-verify every binding — owner,
conversation, tab scope, database, permissions and branch scopes — before any
byte is served, so a changed scope, lost permission or tampered pin can never
deliver content the current user would no longer be allowed to see.
"""
from __future__ import annotations

import base64
import hashlib
import json
import re
from typing import Any
from uuid import uuid4

from backend.services.auth_runtime_store_service import auth_runtime_store_service

BUNDLE_NAMESPACE = "assistant-mail-reports-v1"
BUNDLE_TTL_SECONDS = 3600
MAX_BUNDLE_BYTES = 8 * 1024 * 1024
REPORT_FILE_NAMES = ("fleet.xlsx", "cleaning.xlsx", "support.docx")
_RUN_SHAPE = re.compile(r"mcpact-(\d+)-t[0-9a-f]{16}-[A-Za-z0-9_-]{16}\Z")

_REFUSAL = "Отчёты для письма недоступны. Проверьте права и повторите запрос позже."
_SCOPE_PERMISSIONS = (
    "chat.read",
    "chat.ai.use",
    "chat.ai.sandbox",
    "mail.access",
    "computers.read",
    "database.read",
)


def _refuse() -> None:
    raise ValueError(_REFUSAL)


def _normalize_text(value: object) -> str:
    return str(value or "").strip()


def _user_attr(user: Any, key: str, default: Any = None) -> Any:
    if isinstance(user, dict):
        return user.get(key, default)
    return getattr(user, key, default)


def _has_permission(user: Any, permission: str) -> bool:
    from backend.services.authorization_service import authorization_service

    return authorization_service.has_permission(
        _user_attr(user, "role"),
        permission,
        use_custom_permissions=bool(_user_attr(user, "use_custom_permissions")),
        custom_permissions=_user_attr(user, "custom_permissions") or [],
    )


def _require_permission(user: Any, permission: str) -> None:
    if not _has_permission(user, permission):
        raise PermissionError(f"Permission required: {permission}")


def _encode_scope(scope) -> object:
    """``None`` (unrestricted) stays distinct from an empty restriction set."""
    if scope is None:
        return None
    return sorted(scope)


def _scope_fingerprint(user: Any, database_id: str, names: list[str], scope: str = "selected") -> str:
    """Stable hash of everything that decides which rows the user may aggregate.

    Recomputed at download/confirm time and compared exactly: any permission or
    branch-scope change since generation makes the bundle undeliverable. Only the
    hash is ever stored on the card — never the scope itself.
    """
    from backend.ai_chat.report_scope import report_databases
    from backend.database.equipment_pg_context import equipment_backend
    from backend.services.it_object_branch_scope import branch_scope, computer_scope

    granted = sorted(permission for permission in _SCOPE_PERMISSIONS if _has_permission(user, permission))
    proof: dict[str, Any] = {
        "user_id": int(_user_attr(user, "id", 0) or 0),
        "database_id": _normalize_text(database_id),
        "granted": granted,
        "scope": scope,
    }
    targets = tuple(report_databases(user, database_id, scope))
    proof["databases"] = targets
    if equipment_backend() != "sqlserver":
        from backend.ai_chat.inventory_scope import catalog

        proof["pg_catalogs"] = {
            db: _encode_scope(catalog(db, report=scope == "all").scope) for db in targets
        }
    if any(name in ("fleet.xlsx", "support.docx") for name in names):
        proof["computer_scope"] = _encode_scope(computer_scope(user))
    if "cleaning.xlsx" in names:
        from backend.ai_chat.inventory_scope import bound
        from backend.ai_chat.tools.itinvent_works import permitted_branches

        proof["branches"] = {}
        for db in targets:
            with bound(db, report=scope == "all"):
                proof["branches"][db] = [
                    _encode_scope(branch_scope(user, db)), _encode_scope(permitted_branches(user, db)),
                ]
    canonical = json.dumps(proof, ensure_ascii=False, sort_keys=True, separators=(",", ":"), default=str)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def _generate_reports(user: Any, database_id: str, names: list[str], branch: str | None, days: int, scope: str = "selected") -> list[tuple[str, bytes]]:
    from backend.ai_chat import fleet_audit

    audit = None
    if any(name in ("fleet.xlsx", "support.docx") for name in names):
        # One inventory read serves both audit-derived reports of the bundle.
        audit = fleet_audit._current_audit(user, database_id, branch, scope)
    files: list[tuple[str, bytes]] = []
    for name in names:
        if name == "fleet.xlsx":
            data = fleet_audit._fleet_workbook_from_audit(audit, database_id, branch)
        elif name == "support.docx":
            data = fleet_audit._support_document_from_audit(audit, database_id, branch)
        elif name == "cleaning.xlsx":
            data = fleet_audit.cleaning_workbook(user, database_id, branch, days, scope)
        else:
            _refuse()
        if not isinstance(data, (bytes, bytearray)) or not bytes(data):
            _refuse()
        files.append((name, bytes(data)))
    if sum(len(data) for _name, data in files) > MAX_BUNDLE_BYTES:
        raise ValueError("Отчёты слишком велики для одного письма. Сократите период или филиал.")
    return files


def prepare_report_bundle(context, names, branch, days, scope="selected") -> dict:
    """Generate, encrypt and freeze one report bundle; return the card pin manifest.

    Raises ValueError with a safe user-facing message on any validation,
    generation, authorization or storage failure — never leaks internals.
    """
    from backend.ai_chat.tools.computers import portal_user_model
    from backend.ai_chat.tools.context import normalize_database_id
    from backend.assistant_gateway.mcp import _act_mail_send_draft_enabled
    from backend.assistant_gateway.grants import shared_actions_enabled
    from backend.services.secret_crypto_service import encrypt_secret

    if not isinstance(names, (list, tuple)) or not 1 <= len(names) <= 3:
        _refuse()
    ordered = [str(name) for name in names]
    if len(set(ordered)) != len(ordered) or any(name not in REPORT_FILE_NAMES for name in ordered):
        _refuse()
    branch_text = _normalize_text(branch) or None
    try:
        period = int(days or 90)
    except (TypeError, ValueError):
        _refuse()
    if not 1 <= period <= 3650:
        _refuse()
    if scope not in ("selected", "all"):
        _refuse()

    run_id = _normalize_text(getattr(context, "run_id", ""))
    match = _RUN_SHAPE.fullmatch(run_id)
    if not match:
        _refuse()
    if not _act_mail_send_draft_enabled():
        _refuse()
    if int(match.group(1)) == 0 and not shared_actions_enabled((context.user_payload or {}).get("permissions") or []):
        # Generation 0 is the shared runtime: its operator switch gates every write.
        _refuse()

    user = portal_user_model(context.user_payload)
    database_id = normalize_database_id(context.resolve_tool_database_id())
    if not database_id:
        _refuse()

    for permission in ("chat.read", "chat.ai.use", "chat.ai.sandbox", "mail.access"):
        _require_permission(user, permission)
    needs_computers = any(name in ("fleet.xlsx", "support.docx") for name in ordered)
    needs_database = "cleaning.xlsx" in ordered
    if needs_computers:
        _require_permission(user, "computers.read")
    if needs_database:
        _require_permission(user, "database.read")

    try:
        scope_digest = _scope_fingerprint(user, database_id, ordered, scope)
        files = _generate_reports(user, database_id, ordered, branch_text, period, scope)
        # A change in the catalog or permissions during rendering invalidates the whole bundle.
        if _scope_fingerprint(user, database_id, ordered, scope) != scope_digest:
            _refuse()
    except PermissionError:
        raise
    except ValueError as exc:
        if str(exc).startswith("Отчёты слишком велики"):
            # Our own bounded, user-actionable message; everything a generator
            # raises is sanitized below — internals never reach the model.
            raise
        _refuse()
    except Exception:
        _refuse()

    manifest = [
        {"file_name": name, "size": len(data), "sha256": hashlib.sha256(data).hexdigest()}
        for name, data in files
    ]
    binding = {
        "owner": int(getattr(context, "user_id", 0) or 0),
        "conversation_id": _normalize_text(getattr(context, "conversation_id", "")),
        "scope_prefix": run_id[:-16],
        "scope": scope,
        "database_id": database_id,
        "scope_digest": scope_digest,
        "branch": branch_text,
        "period_days": period if needs_database else None,
        "files": [
            {**entry, "data": base64.b64encode(data).decode("ascii")}
            for entry, (name, data) in zip(manifest, files)
        ],
    }
    if not binding["owner"] or not binding["conversation_id"]:
        _refuse()
    key = uuid4().hex
    context.raise_if_cancelled()
    if getattr(auth_runtime_store_service, "backend_name", "") != "app_db":
        # Report bytes only ever live in the shared application database: the
        # process-memory fallback is a dev convenience for leases, never for
        # frozen inventory content other workers must serve.
        _refuse()
    try:
        token = encrypt_secret(json.dumps(binding, ensure_ascii=False, separators=(",", ":")))
        acquired = auth_runtime_store_service.acquire_text_if_vacant(
            BUNDLE_NAMESPACE, key, token, ttl_seconds=BUNDLE_TTL_SECONDS
        )
    except Exception:
        _refuse()
    if not acquired:
        _refuse()
    return {
        "key": key,
        "database_id": database_id,
        "scope_digest": scope_digest,
        "scope": scope,
        "branch": branch_text,
        "period_days": period if needs_database else None,
        "files": manifest,
    }


def load_report_bundle(*, row, payload, current_user) -> list[tuple[str, bytes]]:
    """Re-verify every binding and return the exact frozen bytes, all files or none."""
    from backend.ai_chat.tools.context import normalize_database_id
    from backend.services.secret_crypto_service import decrypt_secret

    try:
        pin = payload.get("report_bundle") if isinstance(payload, dict) else None
        if not isinstance(pin, dict):
            _refuse()
        # New pinned send only: scoped run, exact owner, materialized message, no
        # replacement/history mixing and the delivery pin present.
        run_id = _normalize_text(getattr(row, "run_id", ""))
        if (not _RUN_SHAPE.fullmatch(run_id) or payload.get("pin_delivery") is not True
                or not _normalize_text(getattr(row, "message_id", ""))
                or int(getattr(row, "requester_user_id", 0) or 0) != int(_user_attr(current_user, "id", 0) or 0)
                or payload.get("attachment_parent_id") or "history_documents" in payload
                or payload.get("saved_document") or payload.get("additional_documents")
                or payload.get("requires_attachment")
                or payload.get("attachment_refs") or payload.get("generated_file_specs")):
            _refuse()
        # The tab scope pinned at build time must be exactly this run's scope —
        # a cross-tab or rescoped payload is corruption, never an approximation.
        if _normalize_text(payload.get("attachment_scope")) != run_id[:-16]:
            _refuse()
        key = _normalize_text(pin.get("key"))
        database_id = normalize_database_id(pin.get("database_id"))
        manifest = pin.get("files")
        if (not re.fullmatch(r"[0-9a-f]{32}", key or "") or not database_id
                or not isinstance(manifest, list) or not 1 <= len(manifest) <= 3
                or len({entry.get("file_name") for entry in manifest if isinstance(entry, dict)}) != len(manifest)):
            _refuse()

        # The re-executing user must still hold every right the content required,
        # and the database frozen at generation must still be exactly the database
        # their current portal state resolves to — a re-assignment or dangling pin
        # never serves content of a database the user no longer sees.
        from backend.assistant_gateway.mcp import _user_payload, resolve_effective_database_id

        names = [str(entry.get("file_name")) for entry in manifest]
        try:
            current_database_id = normalize_database_id(resolve_effective_database_id(user_payload=_user_payload(current_user)))
        except Exception:
            current_database_id = None
        if not current_database_id or current_database_id != database_id:
            _refuse()
        for permission in ("chat.read", "chat.ai.use", "chat.ai.sandbox", "mail.access"):
            _require_permission(current_user, permission)
        if any(name in ("fleet.xlsx", "support.docx") for name in names):
            _require_permission(current_user, "computers.read")
        if "cleaning.xlsx" in names:
            _require_permission(current_user, "database.read")
        # The operator switches gate every serving exactly like a fresh generation:
        # a frozen bundle never outlives the feature that produced it.
        from backend.assistant_gateway.mcp import _act_mail_send_draft_enabled
        from backend.assistant_gateway.grants import shared_actions_enabled

        if not _act_mail_send_draft_enabled():
            _refuse()
        if run_id.startswith("mcpact-0-") and not shared_actions_enabled(getattr(current_user, "permissions", None)):
            _refuse()
        # Pins written before the scope dimension omit it and are selected-scope
        # by construction; a scope can never change after pinning.
        pin_scope = _normalize_text(pin.get("scope")) or "selected"
        if pin_scope not in ("selected", "all"):
            _refuse()
        # The authenticated download path reaches this loader without a tool or confirmation.
        from backend.ai_chat.inventory_scope import action_scope
        with action_scope(current_user):
            if _scope_fingerprint(current_user, database_id, names, pin_scope) != _normalize_text(pin.get("scope_digest")):
                _refuse()

        if getattr(auth_runtime_store_service, "backend_name", "") != "app_db":
            _refuse()
        raw = auth_runtime_store_service.get_text(BUNDLE_NAMESPACE, key)
        if not raw:
            _refuse()
        binding = json.loads(decrypt_secret(raw) or "")
        if not isinstance(binding, dict):
            _refuse()
        # Binding and pin must describe exactly the same frozen bundle.
        expected = {
            "owner": int(_user_attr(current_user, "id", 0) or 0),
            "conversation_id": _normalize_text(getattr(row, "conversation_id", "")),
            "scope_prefix": run_id[:-16],
            "database_id": database_id,
            "scope_digest": _normalize_text(pin.get("scope_digest")),
            "branch": pin.get("branch") if pin.get("branch") else None,
            "period_days": pin.get("period_days"),
        }
        if pin.get("scope"):
            expected["scope"] = pin_scope
        for field, wanted in expected.items():
            if binding.get(field) != wanted:
                _refuse()
        stored_files = binding.get("files")
        if not isinstance(stored_files, list) or len(stored_files) != len(manifest):
            _refuse()
        files: list[tuple[str, bytes]] = []
        total = 0
        for entry, stored in zip(manifest, stored_files):
            if not isinstance(stored, dict):
                _refuse()
            for field in ("file_name", "size", "sha256"):
                if stored.get(field) != entry.get(field):
                    _refuse()
            try:
                data = base64.b64decode(str(stored.get("data") or ""), validate=True)
            except Exception:
                _refuse()
            if (len(data) != int(entry.get("size") or -1)
                    or hashlib.sha256(data).hexdigest() != _normalize_text(entry.get("sha256"))):
                _refuse()
            total += len(data)
            if total > MAX_BUNDLE_BYTES:
                _refuse()
            files.append((str(entry.get("file_name")), data))
        return files
    except PermissionError:
        raise
    except ValueError:
        raise
    except Exception:
        _refuse()


def report_download_links(entries) -> dict[str, str]:
    """Standalone-report download URLs for read-tool output, HUB MCP only.

    ``entries`` is a list of ``(filename, params)`` pairs; params are URL-encoded
    exactly as given — never substituted silently. The origin is the configured
    trusted HTTPS ``APP_PUBLIC_URL`` when present, otherwise a relative path.
    """
    import os
    import urllib.parse

    origin = str(os.environ.get("APP_PUBLIC_URL") or "").strip().rstrip("/")
    base = origin if origin.startswith("https://") else ""
    links: dict[str, str] = {}
    for name, params in entries:
        if name not in REPORT_FILE_NAMES:
            continue
        query = urllib.parse.urlencode({key: value for key, value in dict(params or {}).items() if value is not None})
        links[name] = f"{base}/api/v1/assistant/reports/{name}" + (f"?{query}" if query else "")
    return links
