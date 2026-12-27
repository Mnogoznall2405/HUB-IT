"""Native mobile push token storage and Firebase Cloud Messaging sender."""
from __future__ import annotations

import base64
import hashlib
import json
import logging
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError

from backend.appdb.db import app_session, ensure_app_schema_initialized, is_app_database_configured
from backend.appdb.models import AppNativePushToken
from backend.config import config

logger = logging.getLogger(__name__)

FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging"
FCM_TOKEN_URI = "https://oauth2.googleapis.com/token"
FCM_ANDROID_CHANNEL_IDS = {
    "chat": "hubit_chat",
    "chat_ai": "hubit_chat_ai",
    "tasks": "hubit_tasks",
    "docflow": "hubit_tasks",
    "hub": "hubit_tasks",
    "announcements": "hubit_tasks",
    "mail": "hubit_mail",
    "system": "hubit_system",
}
FCM_ANDROID_FALLBACK_CHANNEL_ID = "hubit_default"
FCM_CHAT_CATEGORY_ID = "hubit_chat_message"
FCM_MAIL_CATEGORY_ID = "hubit_mail_message"
FCM_ANDROID_PACKAGE_NAME = "ru.zsgp.hubit.mobile"
FCM_ANDROID_TTL_SECONDS = {
    "chat": 24 * 60 * 60,
    "tasks": 7 * 24 * 60 * 60,
    "docflow": 7 * 24 * 60 * 60,
    "mail": 3 * 24 * 60 * 60,
    "system": 24 * 60 * 60,
}


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _normalize_text(value: Any) -> str:
    return str(value or "").strip()


def _hash_token(token: str) -> str:
    return hashlib.sha256(_normalize_text(token).encode("utf-8")).hexdigest()


def _base64url_json(payload: dict[str, Any]) -> str:
    raw = json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _base64url_bytes(payload: bytes) -> str:
    return base64.urlsafe_b64encode(payload).decode("ascii").rstrip("=")


def _json_loads(raw: str | bytes, fallback: Any = None) -> Any:
    try:
        return json.loads(raw.decode("utf-8") if isinstance(raw, bytes) else str(raw or ""))
    except Exception:
        return fallback


def _string_data(payload: dict[str, Any]) -> dict[str, str]:
    result: dict[str, str] = {}
    for key, value in (payload or {}).items():
        normalized_key = _normalize_text(key)
        if not normalized_key or value is None:
            continue
        if isinstance(value, (dict, list)):
            result[normalized_key] = json.dumps(value, ensure_ascii=False, default=str)
        else:
            result[normalized_key] = _normalize_text(value)
    return result


def _android_notification_tag(*, logical_channel: str, data: dict[str, str], fallback: str) -> str:
    """Use a stable Android drawer tag only when a newer event supersedes the older one."""
    entity_type = _normalize_text(data.get("entity_type")).lower()
    entity_id = _normalize_text(data.get("entity_id"))
    if logical_channel in {"tasks", "hub"} and entity_type == "task" and entity_id:
        return f"tasks:{entity_id}"[:255]
    if logical_channel == "announcements" and entity_type == "announcement" and entity_id:
        return f"announcements:{entity_id}"[:255]
    return (_normalize_text(fallback) or logical_channel or "hubit")[:255]


class FcmServiceError(Exception):
    """Service-level FCM failure (OAuth token fetch, credentials): not the device token's fault."""


def _fcm_error_codes(response_body: str) -> tuple[str, str, str]:
    """Return (status, FcmError errorCode, message) from an FCM v1 error body."""
    parsed = _json_loads(response_body, {})
    error = parsed.get("error") if isinstance(parsed, dict) else None
    if not isinstance(error, dict):
        return "", "", ""
    status = _normalize_text(error.get("status")).upper()
    message = _normalize_text(error.get("message"))
    error_code = ""
    for detail in error.get("details") or []:
        if isinstance(detail, dict) and _normalize_text(detail.get("errorCode")):
            error_code = _normalize_text(detail.get("errorCode")).upper()
            break
    return status, error_code, message


def _fcm_response_invalidates_token(http_code: int, response_body: str) -> bool:
    """True only when an FCM *send* response says this specific device token is invalid."""
    status, error_code, message = _fcm_error_codes(response_body)
    if error_code == "UNREGISTERED" or status == "NOT_FOUND":
        return True
    if http_code == 404:
        return True
    if http_code == 400 and (status == "INVALID_ARGUMENT" or error_code == "INVALID_ARGUMENT"):
        # INVALID_ARGUMENT can also mean a malformed payload: only the token field counts.
        return "message.token" in response_body or "registration token" in message.lower()
    return False


@dataclass
class NativePushSendResult:
    sent: int = 0
    disabled: int = 0
    failed: int = 0
    tokens: int = 0


class NativePushService:
    """Store FCM tokens and send native Android notifications."""

    def __init__(self) -> None:
        self._access_token: str = ""
        self._access_token_expires_at: float = 0.0
        self._access_token_lock = threading.Lock()
        self._service_account_error_lock = threading.Lock()
        self._service_account_error_path = ""
        self._service_account_error_logged_at = 0.0

    def _service_account(self) -> dict[str, Any] | None:
        raw_json = _normalize_text(config.fcm_push.service_account_json)
        if raw_json:
            parsed = _json_loads(raw_json, None)
            return parsed if isinstance(parsed, dict) else None

        raw_file = _normalize_text(config.fcm_push.service_account_file)
        if raw_file:
            try:
                raw = Path(raw_file).read_text(encoding="utf-8")
            except Exception as exc:
                now = time.monotonic()
                with self._service_account_error_lock:
                    if (self._service_account_error_path != raw_file or
                            now - self._service_account_error_logged_at >= 300):
                        self._service_account_error_path = raw_file
                        self._service_account_error_logged_at = now
                        logger.warning("FCM service account file unavailable: %s", type(exc).__name__)
                return None
            with self._service_account_error_lock:
                self._service_account_error_path = ""
                self._service_account_error_logged_at = 0.0
            parsed = _json_loads(raw, None)
            return parsed if isinstance(parsed, dict) else None

        return None

    def _project_id(self, service_account: Optional[dict[str, Any]] = None) -> str:
        configured = _normalize_text(config.fcm_push.project_id)
        if configured:
            return configured
        if service_account:
            return _normalize_text(service_account.get("project_id"))
        return ""

    @property
    def configured(self) -> bool:
        service_account = self._service_account()
        return bool(service_account and self._project_id(service_account))

    @property
    def storage_available(self) -> bool:
        return is_app_database_configured()

    def get_runtime_status(self) -> dict[str, Any]:
        service_account = self._service_account()
        configured = bool(service_account and self._project_id(service_account))
        storage_available = self.storage_available
        return {
            "enabled": bool(configured and storage_available),
            "configured": configured,
            "storage_available": bool(storage_available),
            "project_id_present": bool(self._project_id(service_account)),
            "service_account_present": bool(service_account),
        }

    def upsert_token(
        self,
        *,
        user_id: int,
        token: str,
        platform: str = "android",
        device_id: Optional[str] = None,
        device_label: Optional[str] = None,
        app_version: Optional[str] = None,
    ) -> dict[str, Any]:
        normalized_token = _normalize_text(token)
        if not normalized_token:
            raise ValueError("FCM token is required")
        if not self.storage_available:
            raise RuntimeError("APP_DATABASE_URL is required for native push tokens")

        ensure_app_schema_initialized()
        token_hash = _hash_token(normalized_token)
        normalized_user_id = int(user_id)
        normalized_platform = _normalize_text(platform).lower() or "android"
        normalized_device_id = _normalize_text(device_id) or None
        normalized_device_label = _normalize_text(device_label) or None
        normalized_app_version = _normalize_text(app_version) or None
        now = _utc_now()

        # Конкурирующие регистрации одного токена не защищены select-then-insert
        # (autoflush=False): проигравший гонку получает IntegrityError на коммите —
        # повтор проходит по пути update уже существующей строки.
        for attempt in range(2):
            try:
                with app_session() as session:
                    row = session.execute(
                        select(AppNativePushToken).where(AppNativePushToken.token_hash == token_hash)
                    ).scalar_one_or_none()
                    if row is None:
                        row = AppNativePushToken(
                            user_id=normalized_user_id,
                            provider="fcm",
                            platform=normalized_platform,
                            token_hash=token_hash,
                            token_text=normalized_token,
                            created_at=now,
                            updated_at=now,
                        )
                        session.add(row)

                    row.user_id = normalized_user_id
                    row.provider = "fcm"
                    row.platform = normalized_platform
                    row.token_hash = token_hash
                    row.token_text = normalized_token
                    row.device_id = normalized_device_id
                    row.device_label = normalized_device_label
                    row.app_version = normalized_app_version
                    row.is_active = True
                    row.failure_count = 0
                    row.updated_at = now
                    row.last_seen_at = now
                    row.revoked_at = None
                    row.last_error_at = None
                    row.last_error_text = None

                    if normalized_device_id:
                        # Одно устройство — одна активная регистрация: протухшие
                        # токены прежнего аккаунта на этом же device_id гасим тоже,
                        # иначе его уведомления продолжают приходить после выхода.
                        stale_tokens = list(
                            session.execute(
                                select(AppNativePushToken).where(
                                    AppNativePushToken.provider == "fcm",
                                    AppNativePushToken.platform == normalized_platform,
                                    AppNativePushToken.device_id == normalized_device_id,
                                    AppNativePushToken.token_hash != token_hash,
                                    AppNativePushToken.is_active.is_(True),
                                )
                            ).scalars()
                        )
                        for stale_token in stale_tokens:
                            stale_token.is_active = False
                            stale_token.revoked_at = now
                            stale_token.updated_at = now
                            stale_token.last_error_text = "Superseded by newer native push token on the same device"

                    return {
                        "ok": True,
                        "registered": True,
                        "push_enabled": bool(self.configured),
                        "configured": bool(self.configured),
                    }
            except IntegrityError:
                if attempt:
                    raise
        raise RuntimeError("native push token upsert failed")

    def delete_token(self, *, user_id: int, token: str) -> dict[str, Any]:
        normalized_token = _normalize_text(token)
        if not normalized_token:
            return {"ok": True, "registered": False, "removed": False, "push_enabled": bool(self.configured)}
        if not self.storage_available:
            return {"ok": True, "registered": False, "removed": False, "push_enabled": bool(self.configured)}

        ensure_app_schema_initialized()
        token_hash = _hash_token(normalized_token)
        removed = False
        now = _utc_now()
        with app_session() as session:
            row = session.execute(
                select(AppNativePushToken).where(
                    AppNativePushToken.user_id == int(user_id),
                    AppNativePushToken.token_hash == token_hash,
                    AppNativePushToken.provider == "fcm",
                )
            ).scalar_one_or_none()
            if row is not None:
                row.is_active = False
                row.revoked_at = now
                row.updated_at = now
                removed = True

        return {
            "ok": True,
            "registered": False,
            "removed": bool(removed),
            "push_enabled": bool(self.configured),
        }

    def revoke_device_tokens(self, *, user_id: int, device_id: str) -> dict[str, Any]:
        """Deactivate all active push tokens the user registered on one device.

        Called from ``/auth/logout`` for mobile clients: revoking only the
        session/refresh token leaves ``native_push_tokens`` rows active, so the
        device keeps receiving pushes of a logged-out account (shared phone).
        """
        normalized_device_id = _normalize_text(device_id)
        removed = 0
        if not normalized_device_id or not self.storage_available:
            return {"ok": True, "removed": 0}
        ensure_app_schema_initialized()
        now = _utc_now()
        with app_session() as session:
            rows = list(
                session.execute(
                    select(AppNativePushToken).where(
                        AppNativePushToken.user_id == int(user_id),
                        AppNativePushToken.device_id == normalized_device_id,
                        AppNativePushToken.provider == "fcm",
                        AppNativePushToken.is_active.is_(True),
                    )
                ).scalars()
            )
            for row in rows:
                row.is_active = False
                row.revoked_at = now
                row.updated_at = now
                removed += 1
        return {"ok": True, "removed": removed}

    def _active_tokens(self, *, user_id: int) -> list[AppNativePushToken]:
        if not self.storage_available:
            return []
        ensure_app_schema_initialized()
        with app_session() as session:
            return list(
                session.execute(
                    select(AppNativePushToken).where(
                        AppNativePushToken.user_id == int(user_id),
                        AppNativePushToken.provider == "fcm",
                        AppNativePushToken.is_active.is_(True),
                    )
                ).scalars()
            )

    def _build_access_jwt(self, service_account: dict[str, Any]) -> str:
        client_email = _normalize_text(service_account.get("client_email"))
        private_key_pem = _normalize_text(service_account.get("private_key")).replace("\\n", "\n")
        token_uri = _normalize_text(service_account.get("token_uri")) or FCM_TOKEN_URI
        private_key_id = _normalize_text(service_account.get("private_key_id"))
        if not client_email or not private_key_pem:
            raise RuntimeError("FCM service account is incomplete")

        now = int(time.time())
        header = {"alg": "RS256", "typ": "JWT"}
        if private_key_id:
            header["kid"] = private_key_id
        claims = {
            "iss": client_email,
            "scope": FCM_SCOPE,
            "aud": token_uri,
            "iat": now,
            "exp": now + 3600,
        }
        signing_input = f"{_base64url_json(header)}.{_base64url_json(claims)}".encode("ascii")
        private_key = serialization.load_pem_private_key(private_key_pem.encode("utf-8"), password=None)
        signature = private_key.sign(signing_input, padding.PKCS1v15(), hashes.SHA256())
        return f"{signing_input.decode('ascii')}.{_base64url_bytes(signature)}"

    def _get_access_token(self, service_account: dict[str, Any]) -> str:
        with self._access_token_lock:
            return self._get_access_token_locked(service_account)

    def _get_access_token_locked(self, service_account: dict[str, Any]) -> str:
        now = time.time()
        if self._access_token and self._access_token_expires_at > (now + 300):
            return self._access_token

        token_uri = _normalize_text(service_account.get("token_uri")) or FCM_TOKEN_URI
        assertion = self._build_access_jwt(service_account)
        body = urllib.parse.urlencode({
            "grant_type": "urn:ietf:params:oauth:grant-type:jwt-bearer",
            "assertion": assertion,
        }).encode("utf-8")
        request = urllib.request.Request(
            token_uri,
            data=body,
            headers={"Content-Type": "application/x-www-form-urlencoded"},
            method="POST",
        )
        with urllib.request.urlopen(request, timeout=10) as response:  # nosec B310 - Google OAuth endpoint from config/service account.
            payload = _json_loads(response.read(), {})
        access_token = _normalize_text(payload.get("access_token"))
        expires_in = int(payload.get("expires_in") or 3600)
        if not access_token:
            raise RuntimeError("FCM access token response is empty")
        self._access_token = access_token
        self._access_token_expires_at = now + max(60, expires_in)
        return self._access_token

    def _send_fcm_message(
        self,
        *,
        service_account: dict[str, Any],
        project_id: str,
        token: str,
        title: str,
        body: str,
        data: dict[str, Any],
        tag: str,
        notification_count: int | None = None,
        platform: str = "android",
        native_channel: Optional[str] = None,
    ) -> None:
        try:
            access_token = self._get_access_token(service_account)
        except Exception as exc:
            # Bad service-account key, clock skew, OAuth outage: a service-level failure.
            # Must never be mistaken for an invalid device token (HTTPError 400/404 below).
            reason = type(exc).__name__
            if isinstance(exc, urllib.error.HTTPError):
                oauth_error = ""
                try:
                    parsed = _json_loads(exc.read(), {})
                    oauth_error = _normalize_text(parsed.get("error")) if isinstance(parsed, dict) else ""
                except Exception:
                    oauth_error = ""
                reason = f"HTTP {int(getattr(exc, 'code', 0) or 0)} {oauth_error}".strip()
            raise FcmServiceError(f"FCM access token unavailable: {reason}") from None
        endpoint = f"https://fcm.googleapis.com/v1/projects/{urllib.parse.quote(project_id)}/messages:send"
        string_data = _string_data(data)
        logical_channel = _normalize_text(string_data.get("channel")).lower() or "system"
        native_channel_key = _normalize_text(native_channel).lower()
        if native_channel_key:
            channel_id = FCM_ANDROID_CHANNEL_IDS.get(native_channel_key, native_channel_key)
        else:
            channel_id = FCM_ANDROID_CHANNEL_IDS.get(logical_channel, FCM_ANDROID_FALLBACK_CHANNEL_ID)
        canonical_channel = {
            "hubit_chat": "chat",
            "hubit_chat_ai": "chat",
            "hubit_tasks": "tasks",
            "hubit_mail": "mail",
        }.get(channel_id, "system")
        ttl_seconds = FCM_ANDROID_TTL_SECONDS[canonical_channel]
        collapse_key = f"hubit-{canonical_channel}"
        resolved_tag = _android_notification_tag(
            logical_channel=logical_channel,
            data=string_data,
            fallback=tag,
        )
        title_text = _normalize_text(title) or "HUB-IT"
        body_text = _normalize_text(body) or "Open HUB-IT to view details."
        string_data["channelId"] = channel_id
        string_data["tag"] = resolved_tag
        string_data["ttlSeconds"] = str(ttl_seconds)
        string_data["collapseKey"] = collapse_key
        string_data["title"] = title_text
        # Expo data-only notifications read the visible body from `message`, not `body`.
        string_data["message"] = body_text
        # A mixed FCM payload is rendered by Android in the background, bypassing
        # Expo's actions. Only offer inline mail reply for a fully scoped message.
        actionable_mail = logical_channel == "mail" and all(
            string_data.get(key) for key in ("recipient_user_id", "mailbox_id", "message_id")
        )
        if logical_channel == "chat":
            string_data["categoryId"] = FCM_CHAT_CATEGORY_ID
        elif actionable_mail:
            string_data["categoryId"] = FCM_MAIL_CATEGORY_ID
            if notification_count is not None:
                string_data["badge"] = str(min(999, max(0, int(notification_count))))
        android_config = {
            "priority": "HIGH",
            "ttl": f"{ttl_seconds}s",
            "collapse_key": collapse_key,
            "restricted_package_name": FCM_ANDROID_PACKAGE_NAME,
        }
        message_payload: dict[str, Any] = {
            "token": token,
            "data": string_data,
            "android": android_config,
        }
        if logical_channel != "chat" and not actionable_mail:
            android_notification = {
                "channel_id": channel_id,
                "visibility": "PRIVATE",
                "tag": resolved_tag,
            }
            if notification_count is not None:
                android_notification["notification_count"] = min(999, max(0, int(notification_count)))
            message_payload["notification"] = {
                "title": title_text,
                "body": body_text,
            }
            android_config["notification"] = android_notification
        if platform == "ios":
            # Expo Notifications reads remote iOS notification data from
            # userInfo["body"]. Keep reply routing scoped to this recipient.
            aps: dict[str, Any] = {
                "alert": {"title": title_text, "body": body_text},
                "sound": "default",
            }
            if logical_channel == "chat" or actionable_mail:
                aps["category"] = string_data["categoryId"]
            if notification_count is not None:
                aps["badge"] = min(999, max(0, int(notification_count)))
            message_payload = {
                "token": token,
                "apns": {
                    "headers": {
                        "apns-push-type": "alert",
                        "apns-priority": "10",
                        "apns-expiration": str(int(time.time()) + ttl_seconds),
                    },
                    "payload": {"aps": aps, "body": string_data},
                },
            }
        message = {"message": message_payload}
        raw_payload = json.dumps(message, ensure_ascii=False, default=str).encode("utf-8")
        request = urllib.request.Request(
            endpoint,
            data=raw_payload,
            headers={
                "Authorization": f"Bearer {access_token}",
                "Content-Type": "application/json; charset=utf-8",
            },
            method="POST",
        )
        with urllib.request.urlopen(request, timeout=10) as response:  # nosec B310 - Google FCM endpoint.
            response.read()

    def _mark_failed(self, token_id: int, *, disabled: bool, error_text: str) -> None:
        now = _utc_now()
        with app_session() as session:
            row = session.get(AppNativePushToken, int(token_id))
            if row is None:
                return
            row.failure_count = int(row.failure_count or 0) + 1
            row.last_error_at = now
            row.last_error_text = _normalize_text(error_text)[:2000]
            row.updated_at = now
            if disabled:
                row.is_active = False
                row.revoked_at = now

    def _mark_sent(self, token_id: int) -> None:
        now = _utc_now()
        with app_session() as session:
            row = session.get(AppNativePushToken, int(token_id))
            if row is None:
                return
            row.failure_count = 0
            row.last_seen_at = now
            row.last_push_at = now
            row.last_error_at = None
            row.last_error_text = None
            row.updated_at = now

    def send_notification(
        self,
        *,
        recipient_user_id: int,
        title: str,
        body: str,
        channel: str = "system",
        route: str = "/",
        tag: str = "",
        data: Optional[dict[str, Any]] = None,
        app_badge_count: Optional[int] = None,
        native_channel: Optional[str] = None,
        **_: Any,
    ) -> NativePushSendResult:
        tokens = self._active_tokens(user_id=int(recipient_user_id))
        result = NativePushSendResult(tokens=len(tokens))
        if not tokens or not self.configured:
            return result

        service_account = self._service_account()
        if not service_account:
            return result
        project_id = self._project_id(service_account)
        if not project_id:
            return result

        payload_data = {
            **({} if not isinstance(data, dict) else data),
            "route": _normalize_text(route) or "/",
            "channel": _normalize_text(channel) or "system",
            "recipient_user_id": str(int(recipient_user_id)),
        }

        for token_row in tokens:
            try:
                self._send_fcm_message(
                    service_account=service_account,
                    project_id=project_id,
                    token=token_row.token_text,
                    platform=getattr(token_row, "platform", "android"),
                    title=title,
                    body=body,
                    data=payload_data,
                    tag=tag,
                    notification_count=app_badge_count,
                    native_channel=native_channel,
                )
                self._mark_sent(int(token_row.id))
                result.sent += 1
            except FcmServiceError as exc:
                # Service-level problem: leave every device token untouched, retry on next send.
                logger.warning("NATIVE_PUSH_SERVICE_ERROR user_id=%s error=%s", int(recipient_user_id), exc)
                result.failed += 1
            except urllib.error.HTTPError as exc:
                response_body = ""
                try:
                    response_body = exc.read().decode("utf-8", errors="replace")
                except Exception:
                    response_body = _normalize_text(exc)
                disabled = _fcm_response_invalidates_token(int(getattr(exc, "code", 0) or 0), response_body)
                self._mark_failed(int(token_row.id), disabled=disabled, error_text=response_body or _normalize_text(exc))
                if disabled:
                    result.disabled += 1
                else:
                    result.failed += 1
            except Exception as exc:
                self._mark_failed(int(token_row.id), disabled=False, error_text=_normalize_text(exc))
                result.failed += 1

        logger.info(
            "NATIVE_PUSH_SEND user_id=%s channel=%s tokens=%s sent=%s disabled=%s failed=%s route=%s",
            int(recipient_user_id),
            _normalize_text(channel) or "system",
            int(result.tokens),
            int(result.sent),
            int(result.disabled),
            int(result.failed),
            _normalize_text(route) or "/",
        )
        return result


native_push_service = NativePushService()
