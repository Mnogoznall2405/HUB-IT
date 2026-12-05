"""
User settings API endpoints.
"""
from __future__ import annotations

import json
import logging
from typing import Literal, Optional

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field

from backend.api.deps import get_current_active_user, get_current_admin_user
from backend.models.auth import User
from backend.services.app_settings_service import app_settings_service
from backend.assistant_gateway.weboperations import WebOperationsUnavailable, usage_statistics
from backend.services.env_settings_service import env_settings_service
from backend.services.settings_service import settings_service
from backend.services.app_push_service import app_push_service
from backend.services.app_push_outbox_service import app_push_outbox_service
from backend.services.native_push_service import native_push_service
from backend.services.notification_preferences_service import notification_preferences_service
from backend.services.user_service import user_service


router = APIRouter()
logger = logging.getLogger(__name__)


class UserSettingsResponse(BaseModel):
    pinned_database: Optional[str] = None
    theme_mode: str = "system"
    font_family: str = "Aptos"
    font_scale: float = 1.0
    dashboard_sections: list[str] = Field(
        default_factory=lambda: ["attention", "tasks", "communication", "news"]
    )
    dashboard_mobile_sections: list[str] = Field(default_factory=lambda: ["urgent", "announcements", "tasks"])
    mobile_bottom_nav_items: list[str] = Field(
        default_factory=lambda: ["/dashboard", "/tasks", "/chat", "/mail"]
    )
    database_branch_filters: dict[str, str] = Field(default_factory=dict)


class UserSettingsPatchRequest(BaseModel):
    pinned_database: Optional[str] = None
    theme_mode: Optional[str] = None
    font_family: Optional[str] = None
    font_scale: Optional[float] = Field(default=None, ge=0.9, le=1.2)
    dashboard_sections: Optional[list[str]] = None
    dashboard_mobile_sections: Optional[list[str]] = None
    mobile_bottom_nav_items: Optional[list[str]] = None
    database_branch_filters: Optional[dict[str, str]] = None


class EnvSettingItemPatch(BaseModel):
    key: str
    value: Optional[str] = None


class EnvSettingsPatchRequest(BaseModel):
    items: dict[str, Optional[str]] | list[EnvSettingItemPatch]


class EnvSettingsResponse(BaseModel):
    updated: int = 0
    items: list[dict] = Field(default_factory=list)
    deployment_targets: list[dict] = Field(default_factory=list)
    apply_plan: list[dict] = Field(default_factory=list)
    recent_changes: list[dict] = Field(default_factory=list)


class AppSettingsControllerUser(BaseModel):
    id: int
    username: str
    full_name: str
    role: str


class AssistantWebSettings(BaseModel):
    enabled: bool = False
    webfetch_enabled: bool = False
    audit_enabled: bool = True
    provider: Literal["exa"] = "exa"
    timeout_seconds: int = Field(default=25, ge=5, le=60)
    max_response_bytes: int = Field(default=256 * 1024, ge=64 * 1024, le=1024 * 1024)
    per_user_hourly_limit: int = Field(default=30, ge=1, le=500)
    global_hourly_limit: int = Field(default=200, ge=1, le=10000)
    per_user_monthly_limit: int = Field(default=300, ge=1, le=10000)
    global_monthly_limit: int = Field(default=5000, ge=1, le=100000)
    estimated_search_cost_usd: float = Field(default=0.007, ge=0.0, le=1.0)
    monthly_budget_usd: float = Field(default=50.0, ge=0.0, le=100000.0)
    blocked_host_suffixes: list[str] = Field(default_factory=list, max_length=100)


class AssistantWebUserUsage(BaseModel):
    user_id: int
    username: Optional[str] = None
    full_name: Optional[str] = None
    tool: str
    operations: int = 0
    estimated_cost_usd: float = 0.0
    provider_errors: int = 0
    succeeded: int = 0
    failed: int = 0
    cancelled: int = 0
    response_too_large: int = 0


class AssistantWebUsageResponse(BaseModel):
    monthly_operations: int = 0
    hourly_operations: int = 0
    estimated_cost_usd: float = 0.0
    provider_errors: int = 0
    succeeded_operations: int = 0
    failed_operations: int = 0
    cancelled_operations: int = 0
    response_too_large_operations: int = 0
    users: list[AssistantWebUserUsage] = Field(default_factory=list)


class AppSettingsResponse(BaseModel):
    transfer_act_reminder_controller_username: Optional[str] = None
    admin_login_allowed_ips: list[str] = Field(default_factory=list)
    support_chat_username: Optional[str] = None
    assistant_web: AssistantWebSettings = Field(default_factory=AssistantWebSettings)
    available_controllers: list[AppSettingsControllerUser] = Field(default_factory=list)
    resolved_controller: Optional[AppSettingsControllerUser] = None
    resolved_controller_source: Literal["configured", "fallback", "none"] = "none"
    fallback_used: bool = False
    warning: Optional[str] = None


class AppSettingsPatchRequest(BaseModel):
    transfer_act_reminder_controller_username: Optional[str] = None
    admin_login_allowed_ips: Optional[list[str]] = None
    support_chat_username: Optional[str] = None
    assistant_web: Optional[AssistantWebSettings] = None


class NotificationPushConfigResponse(BaseModel):
    enabled: bool = False
    vapid_public_key: Optional[str] = None
    requires_installed_pwa: bool = True
    icon_url: Optional[str] = None
    badge_url: Optional[str] = None


class NotificationPushSubscriptionPayload(BaseModel):
    endpoint: str = Field(..., min_length=1)
    p256dh_key: str = Field(..., min_length=1)
    auth_key: str = Field(..., min_length=1)
    expiration_time: Optional[int] = None
    platform: Optional[str] = None
    browser_family: Optional[str] = None
    install_mode: Optional[str] = None


class NotificationPushDeletePayload(BaseModel):
    endpoint: str = Field(..., min_length=1)


class NotificationPushSubscriptionStatusResponse(BaseModel):
    ok: bool = True
    subscribed: bool = False
    push_enabled: bool = False
    removed: bool = False


class NativePushTokenPayload(BaseModel):
    token: str = Field(..., min_length=1, max_length=4096)
    platform: str = Field(default="android", max_length=32)
    device_id: Optional[str] = Field(default=None, max_length=128)
    device_label: Optional[str] = Field(default=None, max_length=255)
    app_version: Optional[str] = Field(default=None, max_length=64)


class NativePushTokenDeletePayload(BaseModel):
    token: str = Field(..., min_length=1, max_length=4096)


class NativePushTokenStatusResponse(BaseModel):
    ok: bool = True
    registered: bool = False
    push_enabled: bool = False
    configured: bool = False
    removed: bool = False


class NativePushRuntimeStatusResponse(BaseModel):
    enabled: bool = False
    configured: bool = False
    storage_available: bool = False
    project_id_present: bool = False
    service_account_present: bool = False
    outbox_enabled: bool = False
    outbox_queued: int = 0
    outbox_ready: int = 0
    outbox_processing: int = 0
    outbox_failed: int = 0
    outbox_oldest_queued_age_sec: float = 0.0


class NotificationPushDebugPayload(BaseModel):
    stage: str = Field(..., min_length=2, max_length=120)
    detail: dict = Field(default_factory=dict)


class NotificationPreferencesResponse(BaseModel):
    user_id: int
    channels: dict[str, bool] = Field(default_factory=dict)
    quiet_hours: dict[str, object] = Field(default_factory=dict)


class NotificationPreferencesPatchRequest(BaseModel):
    mail: Optional[bool] = None
    tasks: Optional[bool] = None
    docflow: Optional[bool] = None
    task_email: Optional[bool] = None
    announcements: Optional[bool] = None
    my_files: Optional[bool] = None
    chat: Optional[bool] = None
    chat_direct: Optional[bool] = None
    chat_group: Optional[bool] = None
    chat_task: Optional[bool] = None
    chat_ai: Optional[bool] = None
    chat_sound: Optional[bool] = None
    quiet_hours_enabled: Optional[bool] = None
    quiet_hours_start: Optional[str] = Field(default=None, pattern=r"^(?:[01]\d|2[0-3]):[0-5]\d$")
    quiet_hours_end: Optional[str] = Field(default=None, pattern=r"^(?:[01]\d|2[0-3]):[0-5]\d$")
    quiet_hours_timezone: Optional[str] = Field(default=None, min_length=1, max_length=80)


@router.get("/me", response_model=UserSettingsResponse)
async def get_my_settings(
    current_user: User = Depends(get_current_active_user),
):
    settings = await run_in_threadpool(settings_service.get_user_settings, current_user.id)
    return UserSettingsResponse(**settings)


@router.patch("/me", response_model=UserSettingsResponse)
async def update_my_settings(
    payload: UserSettingsPatchRequest,
    current_user: User = Depends(get_current_active_user),
):
    payload_data = payload.model_dump(exclude_unset=True) if hasattr(payload, "model_dump") else payload.dict(exclude_unset=True)
    updated = await run_in_threadpool(settings_service.update_user_settings, current_user.id,
        payload_data)
    return UserSettingsResponse(**updated)


@router.get("/notifications/push-config", response_model=NotificationPushConfigResponse)
async def get_notification_push_config(
    current_user: User = Depends(get_current_active_user),
):
    _ = current_user
    return NotificationPushConfigResponse(**app_push_service.get_public_config())


@router.put("/notifications/push-subscription", response_model=NotificationPushSubscriptionStatusResponse)
async def put_notification_push_subscription(
    payload: NotificationPushSubscriptionPayload,
    request: Request,
    current_user: User = Depends(get_current_active_user),
):
    user_agent = request.headers.get("user-agent") or None
    data = await run_in_threadpool(
        app_push_service.upsert_subscription,
        current_user_id=int(current_user.id),
        endpoint=payload.endpoint,
        p256dh_key=payload.p256dh_key,
        auth_key=payload.auth_key,
        expiration_time=payload.expiration_time,
        user_agent=user_agent,
        platform=payload.platform,
        browser_family=payload.browser_family,
        install_mode=payload.install_mode,
    )
    return NotificationPushSubscriptionStatusResponse(**data)


@router.delete("/notifications/push-subscription", response_model=NotificationPushSubscriptionStatusResponse)
async def delete_notification_push_subscription(
    payload: NotificationPushDeletePayload,
    current_user: User = Depends(get_current_active_user),
):
    data = await run_in_threadpool(
        app_push_service.delete_subscription,
        current_user_id=int(current_user.id),
        endpoint=payload.endpoint,
    )
    return NotificationPushSubscriptionStatusResponse(**data)


@router.post("/notifications/push-debug")
async def post_notification_push_debug(
    payload: NotificationPushDebugPayload,
    request: Request,
    current_user: User = Depends(get_current_active_user),
):
    stage = str(payload.stage or "").strip() or "unknown"
    detail = payload.detail if isinstance(payload.detail, dict) else {}
    logger.info(
        "PUSH_DEBUG user_id=%s username=%s ip=%s stage=%s detail=%s ua=%s",
        int(current_user.id),
        str(current_user.username or "").strip(),
        str(getattr(request.client, "host", "") or "").strip(),
        stage,
        json.dumps(detail, ensure_ascii=False, sort_keys=True, default=str),
        str(request.headers.get("user-agent") or "").strip(),
    )
    return {"ok": True}


@router.get("/notifications/native-push-status", response_model=NativePushRuntimeStatusResponse)
async def get_native_push_status(
    current_user: User = Depends(get_current_active_user),
):
    _ = current_user
    payload = await run_in_threadpool(native_push_service.get_runtime_status)
    try:
        outbox = await run_in_threadpool(app_push_outbox_service.get_backlog_snapshot)
    except Exception:
        logger.warning("Failed to read app push outbox status", exc_info=True)
        outbox = {}
    payload.update(
        {
            "outbox_enabled": bool(outbox.get("enabled", False)),
            "outbox_queued": int(outbox.get("queued", 0) or 0),
            "outbox_ready": int(outbox.get("ready", 0) or 0),
            "outbox_processing": int(outbox.get("processing", 0) or 0),
            "outbox_failed": int(outbox.get("failed", 0) or 0),
            "outbox_oldest_queued_age_sec": float(outbox.get("oldest_queued_age_sec", 0.0) or 0.0),
        }
    )
    return NativePushRuntimeStatusResponse(**payload)


@router.put("/notifications/native-push-token", response_model=NativePushTokenStatusResponse)
async def put_native_push_token(
    payload: NativePushTokenPayload,
    request: Request,
    current_user: User = Depends(get_current_active_user),
):
    try:
        data = await run_in_threadpool(
            native_push_service.upsert_token,
            user_id=int(current_user.id),
            token=payload.token,
            platform=payload.platform,
            device_id=payload.device_id,
            device_label=payload.device_label or request.headers.get("user-agent") or None,
            app_version=payload.app_version,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    return NativePushTokenStatusResponse(**data)


@router.delete("/notifications/native-push-token", response_model=NativePushTokenStatusResponse)
async def delete_native_push_token(
    payload: NativePushTokenDeletePayload,
    current_user: User = Depends(get_current_active_user),
):
    data = await run_in_threadpool(
        native_push_service.delete_token,
        user_id=int(current_user.id),
        token=payload.token,
    )
    return NativePushTokenStatusResponse(**data)


@router.get("/notifications/preferences", response_model=NotificationPreferencesResponse)
async def get_notification_preferences(
    current_user: User = Depends(get_current_active_user),
):
    data = await run_in_threadpool(notification_preferences_service.get_preferences, user_id=int(current_user.id))
    return NotificationPreferencesResponse(**data)


@router.patch("/notifications/preferences", response_model=NotificationPreferencesResponse)
async def patch_notification_preferences(
    payload: NotificationPreferencesPatchRequest,
    current_user: User = Depends(get_current_active_user),
):
    payload_data = payload.model_dump(exclude_unset=True) if hasattr(payload, "model_dump") else payload.dict(exclude_unset=True)
    try:
        data = await run_in_threadpool(
            notification_preferences_service.update_preferences,
            user_id=int(current_user.id),
            patch=payload_data or {},
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return NotificationPreferencesResponse(**data)


@router.get("/app/assistant-web/usage", response_model=AssistantWebUsageResponse)
async def get_assistant_web_usage(
    current_user: User = Depends(get_current_admin_user),
):
    _ = current_user
    try:
        def load_usage():
            stats = usage_statistics()
            identities = {}
            try:
                user_rows = user_service.list_users()
            except Exception as exc:
                logger.warning("assistant web usage identity enrichment unavailable: %s", type(exc).__name__)
                user_rows = []
            for row in user_rows:
                try:
                    identities[int(row.get("id") or 0)] = row
                except (TypeError, ValueError):
                    continue
            for item in stats.get("users") or []:
                identity = identities.get(int(item.get("user_id") or 0)) or {}
                item["username"] = identity.get("username")
                item["full_name"] = identity.get("full_name")
            return stats

        return AssistantWebUsageResponse(**(await run_in_threadpool(load_usage)))
    except WebOperationsUnavailable as exc:
        raise HTTPException(status_code=503, detail="Assistant web usage store unavailable") from exc


@router.get("/app", response_model=AppSettingsResponse)
async def get_app_settings(
    current_user: User = Depends(get_current_admin_user),
):
    _ = current_user
    return AppSettingsResponse(**(await run_in_threadpool(app_settings_service.resolve_transfer_act_reminder_controller)))


@router.patch("/app", response_model=AppSettingsResponse)
async def update_app_settings(
    payload: AppSettingsPatchRequest,
    current_user: User = Depends(get_current_admin_user),
):
    _ = current_user
    payload_data = payload.model_dump(exclude_unset=True) if hasattr(payload, "model_dump") else payload.dict(exclude_unset=True)
    try:
        await run_in_threadpool(app_settings_service.update_settings, payload_data)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return AppSettingsResponse(**(await run_in_threadpool(app_settings_service.resolve_transfer_act_reminder_controller)))


@router.get("/env", response_model=EnvSettingsResponse)
async def get_env_settings(
    current_user: User = Depends(get_current_admin_user),
):
    return EnvSettingsResponse(**(await run_in_threadpool(env_settings_service.get_snapshot)))


@router.patch("/env", response_model=EnvSettingsResponse)
async def update_env_settings(
    payload: EnvSettingsPatchRequest,
    current_user: User = Depends(get_current_admin_user),
):
    raw_items = payload.items
    if isinstance(raw_items, list):
        updates = {
            str(item.key).strip(): item.value
            for item in raw_items
            if str(item.key).strip()
        }
    else:
        updates = {
            str(key).strip(): value
            for key, value in raw_items.items()
            if str(key).strip()
        }
    return EnvSettingsResponse(**(await run_in_threadpool(env_settings_service.update_variables, updates,
        actor_user_id=current_user.id,
        actor_username=current_user.username)))
