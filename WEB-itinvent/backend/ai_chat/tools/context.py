from __future__ import annotations

import asyncio
import os
import time
from dataclasses import dataclass
from typing import Any, Callable, Optional

from backend.services.database_catalog import get_all_db_configs
from backend.config import config
from backend.services.settings_service import settings_service
from backend.services.user_db_selection_service import user_db_selection_service


# Cap on how many databases multi-DB admin search can fan-out to in one call.
# Prevents timeouts when admin has many databases configured.
AI_TOOL_MULTI_DB_MAX_TARGETS = max(1, int(os.environ.get("AI_TOOL_MULTI_DB_MAX_TARGETS", "5")))


ITINVENT_TOOL_DATABASE_CURRENT = "itinvent.database.current"
ITINVENT_TOOL_EQUIPMENT_SEARCH = "itinvent.equipment.search"
ITINVENT_TOOL_EQUIPMENT_SEARCH_UNIVERSAL = "itinvent.equipment.search_universal"
ITINVENT_TOOL_EQUIPMENT_GET_CARD = "itinvent.equipment.get_card"
ITINVENT_TOOL_EQUIPMENT_LIST_BY_BRANCH = "itinvent.equipment.list_by_branch"
ITINVENT_TOOL_EQUIPMENT_EXPORT = "itinvent.equipment.export"
ITINVENT_TOOL_EMPLOYEE_SEARCH = "itinvent.employee.search"
ITINVENT_TOOL_EMPLOYEE_LIST_EQUIPMENT = "itinvent.employee.list_equipment"
ITINVENT_TOOL_CONSUMABLES_SEARCH = "itinvent.consumables.search"
ITINVENT_TOOL_DIRECTORY_BRANCHES = "itinvent.directory.branches"
ITINVENT_TOOL_DIRECTORY_LOCATIONS = "itinvent.directory.locations"
ITINVENT_TOOL_DIRECTORY_EQUIPMENT_TYPES = "itinvent.directory.equipment_types"
ITINVENT_TOOL_DIRECTORY_STATUSES = "itinvent.directory.statuses"
ITINVENT_TOOL_EQUIPMENT_SEARCH_MULTI_DB = "itinvent.equipment.search_multi_db"
ITINVENT_TOOL_ANALYTICS_SUMMARY = "itinvent.analytics.summary"
ITINVENT_TOOL_ENTITY_RESOLVE = "itinvent.entity.resolve"
ITINVENT_TOOL_ACTION_TRANSFER_DRAFT = "itinvent.action.transfer_draft"
ITINVENT_TOOL_ACTION_CONSUMABLE_CONSUME_DRAFT = "itinvent.action.consumable_consume_draft"
ITINVENT_TOOL_ACTION_CONSUMABLE_QTY_DRAFT = "itinvent.action.consumable_qty_draft"
AI_TOOL_FILES_CREATE = "ai.files.create"
AI_TOOL_FILES_REPORT = "ai.files.report"
AI_TOOL_FILES_CONVERT_DOCUMENT = "ai.files.convert_document"
ASSISTANT_CARD_STATUS = "assistant.card_status"
# 1C Document Management personal assignments (read-only).
DOCFLOW_TASKS_SEARCH = "docflow.tasks.search"
DOCFLOW_TASKS_GET = "docflow.tasks.get"
OFFICE_TOOL_MAIL_SEARCH = "office.mail.search"
OFFICE_TOOL_MAIL_GET_MESSAGE = "office.mail.get_message"
OFFICE_TOOL_MAIL_CONTACTS_RESOLVE = "office.mail.contacts.resolve"
OFFICE_TOOL_TASKS_SEARCH = "office.tasks.search"
OFFICE_TOOL_TASKS_GET = "office.tasks.get"
OFFICE_TOOL_WORKDAY_SUMMARY = "office.workday.summary"
OFFICE_TOOL_ACTION_MAIL_SEND_DRAFT = "office.action.mail_send_draft"
OFFICE_TOOL_ACTION_MAIL_REPLY_DRAFT = "office.action.mail_reply_draft"
OFFICE_TOOL_ACTION_MAIL_FORWARD_DRAFT = "office.action.mail_forward_draft"
OFFICE_TOOL_ACTION_TASK_CREATE_DRAFT = "office.action.task_create_draft"

OFFICE_TOOL_ACTION_TASK_UPDATE_DRAFT = "office.action.task_update_draft"
OFFICE_TOOL_ACTION_TASK_COMMENT_DRAFT = "office.action.task_comment_draft"
OFFICE_TOOL_ACTION_TASK_STATUS_DRAFT = "office.action.task_status_draft"
OFFICE_TOOL_TASKS_PROJECTS = "office.tasks.projects"
OFFICE_TOOL_ANNOUNCEMENTS_LIST = "office.announcements.list"
OFFICE_TOOL_ANNOUNCEMENTS_GET = "office.announcements.get"
ITINVENT_TOOL_EQUIPMENT_HISTORY = "itinvent.equipment.history"
ITINVENT_TOOL_EQUIPMENT_ACTS = "itinvent.equipment.acts"
ITINVENT_TOOL_EQUIPMENT_MODELS_SEARCH = "itinvent.equipment.models_search"
ITINVENT_TOOL_DIRECTORY_VENDORS = "itinvent.directory.vendors"
ITINVENT_TOOL_DIRECTORY_DEPARTMENTS = "itinvent.directory.departments"
ITINVENT_TOOL_ACTION_STATUS_CHANGE_DRAFT = "itinvent.action.status_change_draft"
ITINVENT_TOOL_ACTION_LOCATION_CHANGE_DRAFT = "itinvent.action.location_change_draft"
ITINVENT_TOOL_ACTION_CARTRIDGE_REPLACEMENT_DRAFT = "itinvent.action.cartridge_replacement_draft"
ITINVENT_TOOL_ACTION_BATTERY_REPLACEMENT_DRAFT = "itinvent.action.battery_replacement_draft"
ITINVENT_TOOL_ACTION_COMPONENT_REPLACEMENT_DRAFT = "itinvent.action.component_replacement_draft"
ITINVENT_TOOL_ACTION_PC_CLEANING_DRAFT = "itinvent.action.pc_cleaning_draft"
ITINVENT_TOOL_USER_BY_NAME = "itinvent.user.by_name"
ITINVENT_TOOL_USER_FULL_CONTEXT = "itinvent.user.full_context"
KB_TOOL_ARTICLES_SEARCH = "kb.articles.search"
KB_TOOL_ARTICLES_GET = "kb.articles.get"
KB_TOOL_ATTACHMENT_GET_TEXT = "kb.attachments.get_text"
KB_TOOL_CATEGORIES_LIST = "kb.categories.list"
KB_TOOL_ATTACHMENT_SEND = "kb.attachments.send"
# Inventory agent data (computers.read): search hosts and open one host's health.
ITINVENT_TOOL_COMPUTERS_SEARCH = "itinvent.computers.search"
ITINVENT_TOOL_COMPUTERS_GET = "itinvent.computers.get"
ITINVENT_TOOL_COMPUTERS_SUMMARY = "itinvent.computers.summary"
ITINVENT_TOOL_COMPUTERS_COMPONENT_REVIEW = "itinvent.computers.component_review"
ITINVENT_TOOL_WORKS_STATISTICS = "itinvent.works.statistics"
MFU_TOOL_MAINTENANCE_STATISTICS = "mfu.maintenance.statistics"
# Self-service tools: answer only about the employee who asks (identity comes from
# the portal account, never from tool arguments).
SELF_TOOL_EQUIPMENT = "me.equipment"
SELF_TOOL_COMPUTER_HEALTH = "me.computer.health"
SELF_TOOL_ACCOUNT_STATUS = "me.account.status"
HELPDESK_TOOL_REQUEST_DRAFT = "helpdesk.request_draft"
SELF_TOOL_MAILBOX_QUOTA = "me.mailbox.quota"
SELF_TOOL_FILES_SEARCH = "me.files.search"
SELF_TOOL_FILES_READ = "me.files.read"
SELF_TOOL_FILES_ATTACH = "me.files.attach"
# Company directory (work contacts only) and org structure.
DIRECTORY_TOOL_PEOPLE_SEARCH = "directory.people.search"
DIRECTORY_TOOL_DEPARTMENT_GET = "directory.department.get"
# IT reports over inventory-agent, ITinvent, ZUP and mailbox-quota data.
ITINVENT_TOOL_COMPUTERS_CHANGES = "itinvent.computers.changes"
ITINVENT_TOOL_COMPUTERS_SOFTWARE = "itinvent.computers.software_search"
ITINVENT_TOOL_AUDIT_DISMISSED = "itinvent.audit.dismissed_with_equipment"
OFFICE_TOOL_MAILBOX_QUOTA_REPORT = "office.mailbox.quota_report"
ITINVENT_TOOL_ACTS_PENDING = "itinvent.acts.pending"
MFU_TOOL_LOW_TONER = "mfu.devices.low_toner"
# 1C warehouse (read-only).
WAREHOUSE_TOOL_BALANCES_SEARCH = "warehouse.balances.search"
WAREHOUSE_TOOL_IT_REQUESTS_SEARCH = "warehouse.it_requests.search"
WAREHOUSE_TOOL_IT_REQUEST_GET = "warehouse.it_requests.get"
SELF_TOOL_IT_REQUESTS = "me.it_requests"
VOICE_TOOL_MEETINGS_SEARCH = "voice.meetings.search"
VOICE_TOOL_MEETING_GET = "voice.meeting.get"
CHAT_TOOL_USERS_SEARCH = "chat.users.search"
CHAT_TOOL_CONVERSATIONS_SEARCH = "chat.conversations.search"
CHAT_TOOL_MESSAGES_SEARCH = "chat.messages.search"
CHAT_TOOL_MESSAGES_LIST = "chat.messages.list"
CHAT_TOOL_UNREAD_SUMMARY = "chat.unread.summary"
CHAT_TOOL_ACTION_MESSAGE_SEND_DRAFT = "chat.action.message_send_draft"
MFU_TOOL_DEVICES_LIST = "mfu.devices.list"
MFU_TOOL_DEVICE_STATUS = "mfu.device.status"
MFU_TOOL_PAGES_MONTHLY = "mfu.pages.monthly"
NETWORK_TOOL_SOCKET_SEARCH = "network.socket.search"
NETWORK_TOOL_BRANCH_OVERVIEW = "network.branch.overview"
NETWORK_TOOL_PORTS_SEARCH = "network.ports.search"
AD_TOOL_USER_PASSWORD_STATUS = "ad.user.password_status"
AD_TOOL_USERS_EXPIRING_SOON = "ad.users.expiring_soon"
AD_TOOL_MAILBOX_PASSWORD_STATUS = "ad.mailbox.password_status"
AD_TOOL_MAILBOXES_EXPIRING_SOON = "ad.mailboxes.expiring_soon"
AD_TOOL_USER_LOCKOUT_STATUS = "ad.user.lockout_status"
AD_TOOL_ACTION_UNLOCK_DRAFT = "ad.action.unlock_draft"
AD_TOOL_USER_GROUPS = "ad.user.groups"
AD_TOOL_USER_LOGON_HISTORY = "ad.user.logon_history"
NETWORK_TOOL_HOST_PING = "network.host.ping"
NETWORK_TOOL_DNS_LOOKUP = "network.dns.lookup"
NETWORK_TOOL_SSL_CHECK = "network.ssl.check"
NETWORK_TOOL_ACTION_WOL_DRAFT = "network.action.wol_draft"
NETWORK_TOOL_HOST_INFO = "network.host.info"
# Corporate form/blank templates catalog (read-only facade over KB template articles).
TEMPLATES_TOOL_LIST = "templates.list"
TEMPLATES_TOOL_SEARCH = "templates.search"
TEMPLATES_TOOL_GET = "templates.get"

# ── A5: server-side tool-effect classification ────────────────────────────
# One place, one taxonomy. `execute_bounded`/`run_allowed_tools` must never
# guess semantics from the tool_id string again.
TOOL_EFFECT_READ = "read"          # pure data lookup, no side effects
TOOL_EFFECT_ARTIFACT = "artifact" # creates a file/report artifact
TOOL_EFFECT_DELIVERY = "delivery" # sends/delivers content to the user
TOOL_EFFECT_ACTION = "action"     # draft/action card or data change
TOOL_EFFECT_META = "meta"         # orchestration (ai.request_tool_group)
TOOL_EFFECT_UNKNOWN = "unknown"   # NOT read — new tools land here by default

# Explicit per-id overrides for tools whose name does not carry ".action."
# but which still produce side effects (audited registry, 100 tools).
_TOOL_EFFECT_OVERRIDES: dict[str, str] = {
    "ai.request_tool_group": TOOL_EFFECT_META,
    "helpdesk.request_draft": TOOL_EFFECT_ACTION,
    "ai.files.create": TOOL_EFFECT_ARTIFACT,
    "ai.files.report": TOOL_EFFECT_ARTIFACT,
    "ai.files.convert_document": TOOL_EFFECT_ARTIFACT,
    "itinvent.equipment.export": TOOL_EFFECT_ARTIFACT,
    "kb.attachments.send": TOOL_EFFECT_DELIVERY,
    "me.files.attach": TOOL_EFFECT_DELIVERY,
    # Personal memory writes: owner-scoped notes in app.ai_user_memories.
    # The assistant MCP gateway allow-lists exactly these two ids when it
    # carves memory tools out of its read-only exposure gate.
    "memory.save": TOOL_EFFECT_ACTION,
    "memory.forget": TOOL_EFFECT_ACTION,
}

# P1-1 (cycle 3): exact audited allowlist — every registered read tool by id.
# A prefix match would silently promote new tools like `office.mail.delete`
# or `directory.people.modify` to read; only an id present HERE is read.
_TOOL_READ_TOOLS: frozenset[str] = frozenset({
    "ad.mailbox.password_status", "ad.mailboxes.expiring_soon",
    ASSISTANT_CARD_STATUS,
    "ad.user.groups", "ad.user.lockout_status", "ad.user.logon_history",
    "ad.user.password_status", "ad.users.expiring_soon",
    "chat.users.search", "chat.conversations.search",
    DOCFLOW_TASKS_SEARCH, DOCFLOW_TASKS_GET,
    CHAT_TOOL_MESSAGES_SEARCH, CHAT_TOOL_MESSAGES_LIST, CHAT_TOOL_UNREAD_SUMMARY,
    "directory.department.get", "directory.people.search",
    "itinvent.acts.pending", "itinvent.analytics.summary",
    "itinvent.audit.dismissed_with_equipment", "itinvent.computers.changes",
    "itinvent.computers.get", "itinvent.computers.search",
    ITINVENT_TOOL_COMPUTERS_SUMMARY, ITINVENT_TOOL_COMPUTERS_COMPONENT_REVIEW,
    ITINVENT_TOOL_WORKS_STATISTICS, MFU_TOOL_MAINTENANCE_STATISTICS,
    "itinvent.computers.software_search", "itinvent.consumables.search",
    "itinvent.database.current", "itinvent.directory.branches",
    "itinvent.directory.departments", "itinvent.directory.equipment_types",
    "itinvent.directory.locations", "itinvent.directory.statuses",
    "itinvent.directory.vendors", "itinvent.employee.list_equipment",
    "itinvent.employee.search", "itinvent.entity.resolve",
    "itinvent.equipment.acts", "itinvent.equipment.get_card",
    "itinvent.equipment.history", "itinvent.equipment.list_by_branch",
    "itinvent.equipment.models_search", "itinvent.equipment.search",
    "itinvent.equipment.search_multi_db", "itinvent.equipment.search_universal",
    "itinvent.user.by_name", "itinvent.user.full_context",
    "kb.articles.get", "kb.articles.search", "kb.attachments.get_text",
    "kb.categories.list",
    "me.account.status", "me.computer.health", "me.equipment",
    "memory.list", "memory.recall",
    "me.files.read", "me.files.search", "me.it_requests", "me.mailbox.quota",
    "mfu.device.status", "mfu.devices.list", "mfu.devices.low_toner",
    "mfu.pages.monthly",
    "network.branch.overview", "network.dns.lookup", "network.host.info",
    "network.host.ping", "network.ports.search", "network.socket.search",
    "network.ssl.check",
    "office.announcements.get", "office.announcements.list",
    "office.mail.contacts.resolve", "office.mail.get_message",
    "office.mail.search", "office.mailbox.quota_report",
    "office.tasks.get", "office.tasks.projects", "office.tasks.search",
    "office.workday.summary",
    "templates.get", "templates.list", "templates.search",
    "voice.meeting.get", "voice.meetings.search",
    "warehouse.balances.search", "warehouse.it_requests.get",
    "warehouse.it_requests.search",
})


def tool_effect(tool_id: Any) -> str:
    """Classify a registered tool's side-effect profile.

    ``unknown`` is returned for anything not explicitly classified — a new
    tool never silently inherits read-only status. ``me.files.attach`` and
    ``kb.attachments.send`` are deliveries, ``*.action.*``/``*_draft`` are
    action-prep, ``ai.files.*``/equipment export are artifacts.
    """
    tid = _normalize_text(tool_id)
    if not tid:
        return TOOL_EFFECT_UNKNOWN
    override = _TOOL_EFFECT_OVERRIDES.get(tid)
    if override:
        return override
    if ".action." in tid or tid.endswith("_draft"):
        return TOOL_EFFECT_ACTION
    if tid in _TOOL_READ_TOOLS:
        return TOOL_EFFECT_READ
    # Fail-closed: an unlisted id — even under a familiar prefix like
    # ``office.mail.delete`` — is UNKNOWN, never silently read.
    return TOOL_EFFECT_UNKNOWN


DEFAULT_ITINVENT_TOOL_IDS = [
    ITINVENT_TOOL_DATABASE_CURRENT,
    ITINVENT_TOOL_EQUIPMENT_SEARCH,
    ITINVENT_TOOL_EQUIPMENT_SEARCH_UNIVERSAL,
    ITINVENT_TOOL_EQUIPMENT_GET_CARD,
    ITINVENT_TOOL_EQUIPMENT_LIST_BY_BRANCH,
    ITINVENT_TOOL_EMPLOYEE_SEARCH,
    ITINVENT_TOOL_EMPLOYEE_LIST_EQUIPMENT,
    ITINVENT_TOOL_CONSUMABLES_SEARCH,
    ITINVENT_TOOL_DIRECTORY_BRANCHES,
    ITINVENT_TOOL_DIRECTORY_LOCATIONS,
    ITINVENT_TOOL_DIRECTORY_EQUIPMENT_TYPES,
    ITINVENT_TOOL_DIRECTORY_STATUSES,
    ITINVENT_TOOL_ANALYTICS_SUMMARY,
    ITINVENT_TOOL_EQUIPMENT_HISTORY,
    ITINVENT_TOOL_EQUIPMENT_ACTS,
    ITINVENT_TOOL_EQUIPMENT_MODELS_SEARCH,
    ITINVENT_TOOL_DIRECTORY_VENDORS,
    ITINVENT_TOOL_DIRECTORY_DEPARTMENTS,
    ITINVENT_TOOL_ENTITY_RESOLVE,
    ITINVENT_TOOL_ACTION_TRANSFER_DRAFT,
    ITINVENT_TOOL_ACTION_CONSUMABLE_CONSUME_DRAFT,
    ITINVENT_TOOL_ACTION_CONSUMABLE_QTY_DRAFT,
    ITINVENT_TOOL_ACTION_STATUS_CHANGE_DRAFT,
    ITINVENT_TOOL_ACTION_LOCATION_CHANGE_DRAFT,
    ITINVENT_TOOL_ACTION_CARTRIDGE_REPLACEMENT_DRAFT,
    ITINVENT_TOOL_ACTION_BATTERY_REPLACEMENT_DRAFT,
    ITINVENT_TOOL_ACTION_COMPONENT_REPLACEMENT_DRAFT,
    ITINVENT_TOOL_ACTION_PC_CLEANING_DRAFT,
    ITINVENT_TOOL_USER_BY_NAME,
    ITINVENT_TOOL_USER_FULL_CONTEXT,
    # Inventory agent hosts (read-only; also gated by computers.read per user)
    ITINVENT_TOOL_COMPUTERS_SEARCH,
    ITINVENT_TOOL_COMPUTERS_GET,
    # AD tools (password expiry, rotation status)
    AD_TOOL_USER_PASSWORD_STATUS,
    AD_TOOL_USERS_EXPIRING_SOON,
    AD_TOOL_MAILBOX_PASSWORD_STATUS,
    AD_TOOL_MAILBOXES_EXPIRING_SOON,
    AD_TOOL_USER_LOCKOUT_STATUS,
    AD_TOOL_ACTION_UNLOCK_DRAFT,
    AD_TOOL_USER_GROUPS,
    AD_TOOL_USER_LOGON_HISTORY,
    # MFU/printer tools
    MFU_TOOL_DEVICES_LIST,
    MFU_TOOL_DEVICE_STATUS,
    MFU_TOOL_PAGES_MONTHLY,
    # Network infrastructure tools
    NETWORK_TOOL_SOCKET_SEARCH,
    NETWORK_TOOL_BRANCH_OVERVIEW,
    NETWORK_TOOL_PORTS_SEARCH,
    NETWORK_TOOL_HOST_PING,
    NETWORK_TOOL_DNS_LOOKUP,
    NETWORK_TOOL_SSL_CHECK,
    NETWORK_TOOL_ACTION_WOL_DRAFT,
    NETWORK_TOOL_HOST_INFO,
]

AI_TOOL_MULTI_DB_MODE_SINGLE = "single"
AI_TOOL_MULTI_DB_MODE_ADMIN = "admin_multi_db"

AI_TOOL_GROUP_ITINVENT = "itinvent"
AI_TOOL_GROUP_OFFICE = "office"
AI_TOOL_GROUP_FILES = "files"
AI_TOOL_GROUP_MFU = "mfu"
AI_TOOL_GROUP_NETWORK = "network"
AI_TOOL_GROUP_AD = "ad"
AI_TOOL_GROUP_KB = "kb"
AI_TOOL_GROUP_CHAT = "chat"
AI_TOOL_GROUP_SELF = "self"
AI_TOOL_GROUP_DIRECTORY = "directory"
AI_TOOL_GROUP_WAREHOUSE = "warehouse"
AI_TOOL_GROUP_OTHER = "other"
AI_TOOL_GROUPS_ALL = (
    AI_TOOL_GROUP_ITINVENT,
    AI_TOOL_GROUP_OFFICE,
    AI_TOOL_GROUP_FILES,
    AI_TOOL_GROUP_MFU,
    AI_TOOL_GROUP_NETWORK,
    AI_TOOL_GROUP_AD,
    AI_TOOL_GROUP_KB,
    AI_TOOL_GROUP_CHAT,
    AI_TOOL_GROUP_SELF,
    AI_TOOL_GROUP_DIRECTORY,
    AI_TOOL_GROUP_WAREHOUSE,
    AI_TOOL_GROUP_OTHER,
)


def _normalize_text(value: object) -> str:
    return str(value or "").strip()


def get_tool_group(tool_id: object) -> str:
    normalized = _normalize_text(tool_id)
    if normalized.startswith("itinvent."):
        return AI_TOOL_GROUP_ITINVENT
    if normalized.startswith("office."):
        return AI_TOOL_GROUP_OFFICE
    if normalized in {AI_TOOL_FILES_CREATE, AI_TOOL_FILES_REPORT, AI_TOOL_FILES_CONVERT_DOCUMENT}:
        return AI_TOOL_GROUP_FILES
    if normalized.startswith("mfu."):
        return AI_TOOL_GROUP_MFU
    if normalized.startswith("network."):
        return AI_TOOL_GROUP_NETWORK
    if normalized.startswith("ad."):
        return AI_TOOL_GROUP_AD
    if normalized.startswith("kb."):
        return AI_TOOL_GROUP_KB
    if normalized.startswith("chat."):
        return AI_TOOL_GROUP_CHAT
    if normalized.startswith(("me.", "helpdesk.")):
        return AI_TOOL_GROUP_SELF
    if normalized.startswith("directory."):
        return AI_TOOL_GROUP_DIRECTORY
    if normalized.startswith("warehouse."):
        return AI_TOOL_GROUP_WAREHOUSE
    return AI_TOOL_GROUP_OTHER


def get_enabled_tool_groups(enabled_tool_ids: list[str]) -> set[str]:
    return {get_tool_group(tid) for tid in enabled_tool_ids if _normalize_text(tid)}


def get_available_database_options() -> list[dict[str, str]]:
    rows: list[dict[str, str]] = []
    seen_ids: set[str] = set()
    for item in list(get_all_db_configs() or []):
        database_id = _normalize_text(item.get("id"))
        if not database_id or database_id in seen_ids:
            continue
        seen_ids.add(database_id)
        rows.append(
            {
                "id": database_id,
                "name": _normalize_text(item.get("name")) or database_id,
            }
        )
    default_database_id = _normalize_text(getattr(config.database, "database", None))
    from backend.database.equipment_pg_context import equipment_backend
    if equipment_backend() == "sqlserver" and default_database_id and default_database_id not in seen_ids:
        rows.insert(
            0,
            {
                "id": default_database_id,
                "name": default_database_id,
            },
        )
    return rows


def get_available_database_ids() -> set[str]:
    return {item["id"] for item in get_available_database_options() if _normalize_text(item.get("id"))}


def normalize_database_id(value: object) -> str | None:
    normalized = _normalize_text(value)
    if not normalized:
        return None
    available_database_ids = get_available_database_ids()
    from backend.database.equipment_pg_context import equipment_backend
    if normalized not in available_database_ids and (available_database_ids or equipment_backend() != "sqlserver"):
        return None
    return normalized


def normalize_enabled_tools(value: Any) -> list[str]:
    seen: set[str] = set()
    result: list[str] = []
    for item in list(value or []):
        tool_id = _normalize_text(item)
        if not tool_id or tool_id in seen:
            continue
        seen.add(tool_id)
        result.append(tool_id)
    return result


def normalize_tool_settings(value: Any) -> dict[str, Any]:
    payload = value if isinstance(value, dict) else {}
    available_db_ids = get_available_database_ids()
    multi_db_mode = _normalize_text(payload.get("multi_db_mode")).lower() or AI_TOOL_MULTI_DB_MODE_SINGLE
    if multi_db_mode not in {AI_TOOL_MULTI_DB_MODE_SINGLE, AI_TOOL_MULTI_DB_MODE_ADMIN}:
        multi_db_mode = AI_TOOL_MULTI_DB_MODE_SINGLE
    allowed_databases: list[str] = []
    for item in list(payload.get("allowed_databases") or []):
        database_id = _normalize_text(item)
        if not database_id or database_id not in available_db_ids or database_id in allowed_databases:
            continue
        allowed_databases.append(database_id)
    if payload.get("allowed_databases") and not allowed_databases:
        multi_db_mode = AI_TOOL_MULTI_DB_MODE_SINGLE

    # max_tool_rounds: integer, range 1–12, default 6
    try:
        max_tool_rounds = int(payload.get("max_tool_rounds", 6))
    except (TypeError, ValueError):
        max_tool_rounds = 6
    max_tool_rounds = max(1, min(12, max_tool_rounds))

    # max_tool_calls_per_round: integer, range 1–5, default 3
    try:
        max_tool_calls_per_round = int(payload.get("max_tool_calls_per_round", 3))
    except (TypeError, ValueError):
        max_tool_calls_per_round = 3
    max_tool_calls_per_round = max(1, min(5, max_tool_calls_per_round))

    return {
        "multi_db_mode": multi_db_mode,
        "allowed_databases": allowed_databases,
        "max_tool_rounds": max_tool_rounds,
        "max_tool_calls_per_round": max_tool_calls_per_round,
    }


def resolve_effective_database_id(
    *,
    user_payload: dict[str, Any] | None,
    explicit_database_id: str | None = None,
) -> str | None:
    raw_explicit = _normalize_text(explicit_database_id)
    explicit = normalize_database_id(explicit_database_id)
    if raw_explicit and not explicit:
        # An explicitly requested but unknown/unconfigured database must fail
        # closed. Silently falling back would run inventory queries in the
        # wrong database while the user believes another one was selected.
        return None
    user = user_payload if isinstance(user_payload, dict) else {}
    role = _normalize_text(user.get("role")).lower()
    raw_assigned = _normalize_text(user.get("assigned_database")) or _normalize_text(
        user_db_selection_service.get_assigned_database(user.get("telegram_id"))
    )
    assigned_database = normalize_database_id(raw_assigned)
    if role != "admin" and raw_assigned:
        # Fail closed: a dangling assignment (renamed/removed DB) must not fall
        # through to explicit/pinned — that would hand the user another DB.
        return assigned_database
    if explicit:
        return explicit
    user_id = int(user.get("id") or 0)
    if user_id > 0:
        pinned_database = normalize_database_id(
            settings_service.get_user_settings(user_id).get("pinned_database")
        )
        if pinned_database:
            return pinned_database
    default_database = normalize_database_id(getattr(config.database, "database", None))
    if default_database:
        return default_database
    for item in get_available_database_options():
        database_id = _normalize_text(item.get("id"))
        if database_id:
            return database_id
    return None


class AiToolCancelledError(Exception):
    """Cooperative cancellation checkpoint reached inside a read-only tool."""


@dataclass(slots=True)
class AiToolExecutionContext:
    bot_id: str
    bot_title: str
    conversation_id: str
    run_id: str
    user_id: int
    user_payload: dict[str, Any]
    effective_database_id: str | None
    enabled_tools: list[str]
    tool_settings: dict[str, Any]
    allow_generated_artifacts: bool = True
    trigger_message_id: str = ""
    # Bot setting "send KB files": kb.attachments.send is refused when it is off.
    allow_kb_document_delivery: bool = False
    # Server-owned state; never populated from model arguments.
    draft_policy: Any = None
    # A5: per-run tool ceiling derived from the JEV intent mode.
    # ``None`` keeps the legacy ceiling (``enabled_tools``); an empty set
    # (CHAT mode) forbids every registry execution for this run, including
    # auto-pagination and group-expansion follow-ups. The field is set by
    # the orchestrator only — never from model output or tool results.
    run_allowed_tools: frozenset[str] | None = None
    # JEV intent mode for this run: "chat" | "read" | "act" | None.
    intent_mode: str | None = None
    # Counted in the run profile: model tool_calls refused by run_allowed_tools.
    mode_denied_calls: int = 0
    # Server-owned execution deadline in time.monotonic() units and an optional
    # cooperative cancellation token. They are never accepted from model/MCP
    # arguments; callers pass them through the trusted context only.
    deadline_monotonic: float | None = None
    cancellation_event: Any = None
    # Trusted async request loop of the MCP scope. Set only by the gateway
    # for tools whose service owns a single AsyncClient/semaphore bound to
    # the request event loop; never accepted from arguments.
    request_loop: asyncio.AbstractEventLoop | None = None
    # Bound to a verified assistant grant, absent outside MCP.
    describe_task_image: Callable | None = None

    @property
    def is_admin(self) -> bool:
        return _normalize_text(self.user_payload.get("role")).lower() == "admin"

    @property
    def multi_db_mode(self) -> str:
        return _normalize_text(self.tool_settings.get("multi_db_mode")).lower() or AI_TOOL_MULTI_DB_MODE_SINGLE

    @property
    def allowed_databases(self) -> list[str]:
        normalized = normalize_tool_settings(self.tool_settings)
        return list(normalized.get("allowed_databases") or [])

    def deadline_remaining_sec(self) -> float | None:
        """Remaining server-owned execution budget, or None when unbounded by caller."""
        if self.deadline_monotonic is None:
            return None
        return max(0.0, float(self.deadline_monotonic) - time.monotonic())

    def cancellation_requested(self) -> bool:
        event = self.cancellation_event
        if event is None:
            return False
        is_set = getattr(event, "is_set", None)
        try:
            return bool(is_set()) if callable(is_set) else bool(event)
        except Exception:
            return False

    def raise_if_cancelled(self) -> None:
        """Cooperative checkpoint for bounded scans/fan-out loops in read tools."""
        if self.cancellation_requested():
            raise AiToolCancelledError("Tool execution was cancelled")

    @property
    def max_tool_rounds(self) -> int:
        """Per-bot max tool rounds from tool_settings, with env fallback."""
        raw = self.tool_settings.get("max_tool_rounds") if self.tool_settings else None
        if raw is not None:
            try:
                value = int(raw)
                return max(1, min(12, value))
            except (TypeError, ValueError):
                pass
        env_value = os.environ.get("AI_TOOL_ROUND_LIMIT", "6")
        try:
            return max(1, min(12, int(env_value)))
        except (TypeError, ValueError):
            return 6

    @property
    def max_tool_calls_per_round(self) -> int:
        """Per-bot max tool calls per round from tool_settings, with env fallback."""
        raw = self.tool_settings.get("max_tool_calls_per_round") if self.tool_settings else None
        if raw is not None:
            try:
                value = int(raw)
                return max(1, min(5, value))
            except (TypeError, ValueError):
                pass
        env_value = os.environ.get("AI_TOOL_CALLS_PER_ROUND_LIMIT", "3")
        try:
            return max(1, min(5, int(env_value)))
        except (TypeError, ValueError):
            return 3

    def resolve_multi_db_targets(self) -> list[str]:
        if not self.is_admin or self.multi_db_mode != AI_TOOL_MULTI_DB_MODE_ADMIN:
            return []
        targets = [item for item in self.allowed_databases if item]
        if not targets and self.tool_settings.get("allowed_databases"):
            return []
        if not targets:
            targets = [item["id"] for item in get_available_database_options() if _normalize_text(item.get("id"))]
        # Cap fan-out: querying many databases in one tool call is slow and risks timeouts.
        if len(targets) > AI_TOOL_MULTI_DB_MAX_TARGETS:
            targets = targets[:AI_TOOL_MULTI_DB_MAX_TARGETS]
        return targets

    def resolve_tool_database_id(self, requested_database_id: object = None) -> str | None:
        raw_requested = _normalize_text(requested_database_id)
        requested = normalize_database_id(requested_database_id)
        current = normalize_database_id(self.effective_database_id)
        if raw_requested and not requested:
            return None
        if not requested:
            return current
        if not self.is_admin:
            return requested if current and requested == current else None
        if self.multi_db_mode == AI_TOOL_MULTI_DB_MODE_ADMIN:
            targets = set(self.resolve_multi_db_targets())
            return requested if requested in targets else None
        return requested if current and requested == current else None
