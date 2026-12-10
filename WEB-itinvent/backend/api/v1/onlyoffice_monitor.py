"""Intake + status endpoints for ONLYOFFICE Document Server infrastructure monitoring.

The DS-host probe authenticates with a shared bearer token (ONLYOFFICE_MONITOR_TOKEN);
status reading requires the monitoring permission, same as the network monitoring module.

Security contract: the bearer token is verified BEFORE the request body is read, and
the body is size-capped — an unauthenticated caller can never make the server buffer
or parse a large JSON document (see utils/upload_limits for the rationale).
"""
from __future__ import annotations

import hmac
from typing import Optional

from fastapi import APIRouter, Depends, Header, HTTPException, Request
from fastapi.concurrency import run_in_threadpool

from backend.api.deps import require_permission
from backend.services.authorization_service import PERM_MONITORING_READ
from backend.services.onlyoffice_monitor_service import ingest_enabled, monitor_token, onlyoffice_monitor_service
from backend.utils.upload_limits import read_json_body_limited

router = APIRouter()

# Probe payloads are small metric dictionaries; anything beyond this is abuse.
_INGEST_MAX_BYTES = 256 * 1024


@router.post("/ingest")
async def ingest_probe_payload(
    request: Request,
    authorization: Optional[str] = Header(default=None),
):
    if not ingest_enabled():
        # Not configured: accept-and-drop keeps the probe quiet instead of error-looping.
        return {"ok": True, "stored": False, "reason": "disabled"}
    presented = ""
    if authorization and authorization.lower().startswith("bearer "):
        presented = authorization[7:].strip()
    expected = monitor_token()
    if not presented or not hmac.compare_digest(presented.encode("utf-8"), expected.encode("utf-8")):
        raise HTTPException(status_code=403, detail="Invalid monitor token")
    payload = await read_json_body_limited(request, max_bytes=_INGEST_MAX_BYTES)
    if not isinstance(payload, dict):
        raise HTTPException(status_code=422, detail="Monitor payload must be a JSON object")
    try:
        result = await run_in_threadpool(onlyoffice_monitor_service.ingest, payload)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return {"ok": True, **result}


@router.get("/status", dependencies=[Depends(require_permission(PERM_MONITORING_READ))])
async def read_monitor_status():
    return await run_in_threadpool(onlyoffice_monitor_service.get_status)


def _check_monitor_token(authorization: Optional[str]) -> None:
    presented = ""
    if authorization and authorization.lower().startswith("bearer "):
        presented = authorization[7:].strip()
    expected = monitor_token()
    if not ingest_enabled() or not presented or not hmac.compare_digest(presented.encode("utf-8"), expected.encode("utf-8")):
        raise HTTPException(status_code=403, detail="Invalid monitor token")


@router.get("/artifact-acks")
async def read_artifact_acks(authorization: Optional[str] = Header(default=None)):
    """Acknowledged save artifacts for the DS-host janitor: key prefix + byte-exact content hash.

    Machine-to-machine endpoint guarded by the same shared bearer token as the probe ingest;
    the manifest contains no user data, only hashes and opaque keys.
    """
    _check_monitor_token(authorization)
    from backend.services.my_files_artifact_ack_service import list_artifact_acks, reconcile_artifact_acks
    from backend.services.my_files_service import my_files_service

    def _collect() -> dict:
        database_url = my_files_service._database_url_or_raise()
        # Lazy reconciliation: acknowledgement writes lost to a crash are rebuilt before
        # the manifest is served, so the janitor always sees the best current proof of
        # durable persistence without needing a separate scheduler. The scan is bounded
        # and the writes idempotent, so a fetch-driven reconcile stays cheap.
        try:
            reconcile_artifact_acks(database_url)
        except Exception:
            # Best-effort healing: the already committed ack rows remain servable and
            # the janitor's byte-exact check means a missing heal only delays deletion.
            import logging
            logging.getLogger(__name__).exception("onlyoffice.monitor.artifact_reconcile_failed")
        from datetime import datetime, timezone
        # generated_at bounds the evidence lifetime: the janitor refuses stale
        # manifests, so a dead fetcher or a broken portal fails closed within hours.
        from backend.services.my_files_artifact_ack_service import open_office_session_keys

        return {
            "generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "items": list_artifact_acks(database_url),
            # Defence in depth beyond the row-level exclusion: the janitor re-checks
            # this list at deletion time, so an artefact of a session that reopened
            # after the manifest was built is still never collected.
            "open_session_keys": open_office_session_keys(database_url),
        }

    return await run_in_threadpool(_collect)
