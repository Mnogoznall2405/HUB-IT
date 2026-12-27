"""
Mail service for Exchange (EWS/NTLM) inbox access, sending and IT request templates.
"""
from __future__ import annotations

import base64
import hashlib
import logging
import os
import queue
import re
import sqlite3
import time
import warnings
from collections.abc import Collection
from contextlib import contextmanager
from contextvars import ContextVar, copy_context
from datetime import date, datetime, timezone
from pathlib import Path
from threading import RLock, Thread
from typing import Any, Optional
from urllib.parse import quote

from sqlalchemy import inspect

from backend.appdb.db import _postgres_dev_schema_auto_create_enabled, get_app_database_url, get_app_engine, initialize_app_schema, is_app_database_configured
from backend.appdb.sql_compat import SqlAlchemyCompatConnection
from backend.config import config
from backend.db_schema import schema_name
from local_store import get_local_store
from backend.services.secret_crypto_service import decrypt_secret, encrypt_secret
from backend.services.request_auth_context_service import get_request_session_id
from backend.services.session_auth_context_service import normalize_exchange_login, session_auth_context_service
from backend.services.mail_outgoing_html import (
    build_outgoing_html_body,
    normalize_outgoing_readable_text_colors,
    normalize_signature_html,
    normalize_signature_line_spacing,
    parse_outgoing_css_color,
    plain_text_to_html,
    signature_html_to_text,
    split_outgoing_html_for_signature,
    wrap_outgoing_html_fragment,
)
from backend.services.mail_exchange_transport import (
    ExchangeTransportError,
    build_ca_bundle_http_adapter,
    create_exchange_account,
    get_no_verify_http_adapter,
    resolve_exchange_http_adapter,
    resolve_tls_ca_bundle,
    suppress_insecure_request_warning,
)
from backend.services.mail_folder_tree import MailFolderTreeBuilder
from backend.services.mail_folder_mutations import MailFolderMutationError, MailFolderMutations
from backend.services.mail_message_actions import MailMessageActionError, MailMessageActions
from backend.services.mail_message_content import MailMessageContent, MailMessageContentError
from backend.services.mail_attachment_download import (
    ATTACHMENT_CONTENT_CACHE_MAX_ENTRY_BYTES,
    MailAttachmentDownload,
    MailAttachmentDownloadError,
    should_cache_attachment_payload,
)
from backend.services.mail_draft_lifecycle import MailDraftAttachmentsUnavailable, MailDraftLifecycle, MailDraftLifecycleError
from backend.services.mail_send_pipeline import MailSendPipeline, MailSendPipelineError
from backend.services.mail_conversation_finder import MailConversationFinder, MailConversationFinderError
from backend.services.mail_conversation_payloads import MailConversationPayloadBuilder
from backend.services.mail_message_listing import (
    MailMessageListBuilder,
    message_matches_filters,
    received_at_epoch,
)
from backend.services.mail_mailbox_model import (
    MailboxSelectionError,
    build_legacy_mailbox_seed,
    has_duplicate_mailbox_email,
    next_mailbox_sort_order,
    primary_mailbox_row,
    select_mailbox_row,
    serialize_mailbox_entry,
)
from backend.services.mail_mailbox_store import MailMailboxStore
from backend.services.mail_account_profile_resolver import (
    MailAccountProfileError,
    MailAccountProfileResolver,
)
from backend.services.mail_compose_orchestration import (
    ComposeValidationError,
    build_draft_upsert_plan,
    build_outbound_send_plan,
    build_recipient_set,
    parse_recipients,
    resolve_outbound_mailbox_id,
)
from backend.services.mail_metadata_store import MailMetadataStore
from backend.services.mail_send_idempotency import (
    MailSendIdempotencyClaim,
    MailSendIdempotencyStore,
    hash_mail_send_payload,
    mail_send_idempotency_enabled,
)
from backend.services.mail_message_serializer import (
    MailMessageSerializer,
    item_bcc_recipient_people,
    item_bcc_recipients,
    item_conversation_key,
    item_importance,
    item_message_id,
    item_recipient_people,
    item_recipients,
    item_sender,
    item_sender_person,
    normalize_subject_for_conversation,
    person_lookup_key,
    serialize_person,
)
from backend.services.mail_runtime_snapshot_service import mail_runtime_snapshot_service
from backend.services.mail_runtime_cache import (
    MailRuntimeCache,
    RuntimeCachePolicy,
    SingleflightGroup,
    cache_key,
    estimate_cache_value_size,
    singleflight_key,
)
from backend.services.mail_reference_codec import (
    ATTACHMENT_TOKEN_PREFIX,
    ATTACHMENT_TOKEN_PREFIX_LEGACY,
    ITEM_SCOPED_FOLDER,
    MailReferenceError,
    build_inline_attachment_src,
    decode_attachment_ref,
    decode_attachment_token,
    decode_folder_id,
    decode_message_id,
    decode_message_ref,
    encode_attachment_token,
    encode_folder_id,
    encode_message_id,
    extract_attachment_id_from_repr,
    extract_attachment_raw_id,
    is_item_scoped_folder,
    make_scoped_storage_key,
    normalize_attachment_content_id,
    normalize_attachment_id_candidate,
    referenced_inline_content_ids,
    resolve_mailbox_scope,
    split_scoped_storage_key,
)
from backend.services.mail_profile_model import (
    build_effective_mailbox_email,
    build_effective_mailbox_login,
    legacy_user_mailbox_auth_mode,
    mail_auth_mode_for_user,
    normalize_mailbox_auth_mode,
)
from backend.services.mail_template_model import (
    AttachmentLimitError,
    AttachmentLimits,
    TEMPLATE_FIELD_TYPES,
    TemplateValidationError,
    coerce_field_value,
    normalize_field_options,
    normalize_template_field,
    normalize_template_fields,
    render_template,
    validate_attachments_limits,
    validate_template_values,
    value_to_template_string,
)
from backend.services.mail_template_store import (
    MailTemplateStore,
    TemplateStoreError,
    parse_template_fields_json,
)
from backend.services.user_service import build_default_ldap_mailbox_email, user_service

logger = logging.getLogger(__name__)
_UNSET = object()
_MAIL_REQUEST_CONTEXT: ContextVar[dict[str, Any] | None] = ContextVar("mail_request_context", default=None)
_MAIL_REQUEST_METRICS: ContextVar[dict[str, Any] | None] = ContextVar("mail_request_metrics", default=None)
_EXCHANGE_HTTP_ADAPTER_LOCK = RLock()
_EXCHANGE_HTTP_DEFAULT_ADAPTER_CLS: Any = None
_EXCHANGE_HTTP_ADAPTER_SIGNATURE: tuple[Any, ...] | None = None


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _normalize_text(value: Any, default: str = "") -> str:
    text = str(value or "").strip()
    return text or default


_plain_text_to_html = plain_text_to_html
_parse_outgoing_css_color = parse_outgoing_css_color
_normalize_outgoing_readable_text_colors = normalize_outgoing_readable_text_colors
_normalize_signature_line_spacing = normalize_signature_line_spacing
_normalize_signature_html = normalize_signature_html
_signature_html_to_text = signature_html_to_text
_split_outgoing_html_for_signature = split_outgoing_html_for_signature
_wrap_outgoing_html_fragment = wrap_outgoing_html_fragment
_build_outgoing_html_body = build_outgoing_html_body


def _to_bool(value: Any, default: bool = False) -> bool:
    if value is None:
        return bool(default)
    return str(value).strip().lower() in {"1", "true", "yes", "on"}


_MAIL_VERIFY_TLS_TRUE = frozenset({"1", "true", "yes", "on"})
_MAIL_VERIFY_TLS_FALSE = frozenset({"0", "false", "no", "off"})


class MailTlsConfigurationError(RuntimeError):
    """Raised when MAIL_VERIFY_TLS is not a recognized boolean."""


def parse_mail_verify_tls(value: Any, *, default: bool = True) -> bool:
    if value is None:
        return bool(default)
    text = str(value).strip()
    if not text:
        return bool(default)
    lowered = text.lower()
    if lowered in _MAIL_VERIFY_TLS_TRUE:
        return True
    if lowered in _MAIL_VERIFY_TLS_FALSE:
        return False
    raise MailTlsConfigurationError(
        "Invalid MAIL_VERIFY_TLS="
        f"{text!r}; expected true/false/1/0/yes/no/on/off or empty"
    )


def _parse_date_filter(value: Any) -> date | None:
    raw = _normalize_text(value)
    if not raw:
        return None
    try:
        return datetime.strptime(raw, "%Y-%m-%d").date()
    except Exception:
        raise MailServiceError("Date filters must be in YYYY-MM-DD format")


def _parse_recipients(value: str | None) -> list[str]:
    return parse_recipients(value)


class MailServiceError(RuntimeError):
    """Domain error for mail service operations."""

    def __init__(self, message: str, *, code: str = "MAIL_ERROR", status_code: int = 400) -> None:
        super().__init__(message)
        self.code = str(code or "MAIL_ERROR")
        self.status_code = int(status_code or 400)


class MailPayloadTooLargeError(MailServiceError):
    """Payload is too large (attachments count/size limits)."""


class MailSchemaConfigurationError(RuntimeError):
    """Raised when production mail schema is not migration-ready."""


_MAIL_REQUIRED_COLUMNS = {
    "mail_it_templates": {
        "id",
        "code",
        "title",
        "category",
        "subject_template",
        "body_template_md",
        "required_fields_json",
        "is_active",
        "created_by_user_id",
        "created_by_username",
        "updated_by_user_id",
        "updated_by_username",
        "created_at",
        "updated_at",
    },
    "mail_messages_log": {
        "id",
        "user_id",
        "username",
        "direction",
        "folder_hint",
        "subject",
        "recipients_json",
        "sent_at",
        "status",
        "exchange_item_id",
        "error_text",
    },
    "mail_restore_hints": {"user_id", "trash_exchange_id", "restore_folder", "source_exchange_id", "created_at"},
    "mail_draft_context": {
        "draft_exchange_id",
        "user_id",
        "compose_mode",
        "reply_to_message_id",
        "forward_message_id",
        "compose_mailbox_id",
        "forward_attachment_refs_json",
        "updated_at",
    },
    "mail_folder_favorites": {"user_id", "folder_id", "created_at"},
    "mail_visible_custom_folders": {"user_id", "folder_id", "created_at"},
    "mail_user_preferences": {"user_id", "prefs_json", "updated_at"},
    "user_mailboxes": {
        "id",
        "user_id",
        "label",
        "mailbox_email",
        "mailbox_login",
        "mailbox_password_enc",
        "auth_mode",
        "is_primary",
        "is_active",
        "sort_order",
        "last_selected_at",
        "created_at",
        "updated_at",
    },
}
_MAIL_REQUIRED_INDEXES = {
    "mail_it_templates": {"idx_mail_it_templates_active"},
    "mail_messages_log": {"idx_mail_messages_log_user_time"},
    "mail_restore_hints": {"idx_mail_restore_hints_created"},
    "mail_draft_context": {"idx_mail_draft_context_user_updated"},
    "mail_folder_favorites": {"idx_mail_folder_favorites_user_created"},
    "mail_visible_custom_folders": {"idx_mail_visible_custom_folders_user_created"},
    "user_mailboxes": {
        "ix_app_user_mailboxes_user_id",
        "ix_app_user_mailboxes_user_id_is_active",
        "ix_app_user_mailboxes_user_id_is_primary",
    },
}


class MailService:
    _USER_MAILBOXES_TABLE = "user_mailboxes"
    _TEMPLATES_TABLE = "mail_it_templates"
    _LOG_TABLE = "mail_messages_log"
    _RESTORE_HINTS_TABLE = "mail_restore_hints"
    _DRAFT_CONTEXT_TABLE = "mail_draft_context"
    _FOLDER_FAVORITES_TABLE = "mail_folder_favorites"
    _VISIBLE_CUSTOM_FOLDERS_TABLE = "mail_visible_custom_folders"
    _USER_PREFS_TABLE = "mail_user_preferences"
    _ATTACHMENT_TOKEN_PREFIX = ATTACHMENT_TOKEN_PREFIX
    _ATTACHMENT_TOKEN_PREFIX_LEGACY = ATTACHMENT_TOKEN_PREFIX_LEGACY
    _IT_REQUEST_RECIPIENTS = ["it@zsgp.ru"]
    _SEARCH_WINDOW_LIMIT = 1000
    _SEARCH_BATCH_SIZE = 250
    _MAX_IT_FILES = 10
    _MAX_IT_FILE_SIZE = 15 * 1024 * 1024
    _MAX_IT_TOTAL_SIZE = 25 * 1024 * 1024
    _MAX_MAIL_FILES = 50
    _MAX_MAIL_FILE_SIZE = 15 * 1024 * 1024
    _MAX_MAIL_TOTAL_SIZE = 25 * 1024 * 1024
    _MAX_MAIL_INLINE_PARTS = 100
    _INLINE_ATTACHMENT_EMBED_MAX_SIZE = 256 * 1024
    _INLINE_ATTACHMENT_EMBED_TOTAL_MAX = 1024 * 1024
    _MAIL_LOG_RETENTION_DAYS_DEFAULT = 90
    _MAIL_CACHE_TTL_SEC_DEFAULT = 90
    _MAIL_DETAIL_CACHE_TTL_SEC_DEFAULT = 600
    _MAIL_BOOTSTRAP_DEFAULT_LIMIT = 20
    _MAILBOX_FANOUT_WORKERS_DEFAULT = 3
    _MAILBOX_FANOUT_WALL_TIMEOUT_SEC_DEFAULT = 12.0
    _MAILBOX_FANOUT_MAILBOX_TIMEOUT_SEC_DEFAULT = 6.0
    _MESSAGE_DETAIL_FIELDS = (
        "subject",
        "body",
        "text_body",
        "attachments",
        "datetime_received",
        "datetime_created",
        "categories",
        "importance",
        "reminder_due_by",
        "reminder_is_set",
        "conversation_id",
        "sender",
        "author",
        "to_recipients",
        "cc_recipients",
        "bcc_recipients",
        "message_id",
        "is_read",
        "parent_folder_id",
    )
    _MESSAGE_SOURCE_FIELDS = (
        "mime_content",
        "subject",
    )
    _CACHE_BUCKET_POLICIES = {
        "folder_summary": RuntimeCachePolicy(max_entries=200, ttl_sec=90),
        "folder_tree": RuntimeCachePolicy(max_entries=100, ttl_sec=90),
        "unread_count": RuntimeCachePolicy(max_entries=200, ttl_sec=60),
        "messages": RuntimeCachePolicy(max_entries=300, ttl_sec=90),
        "message_detail": RuntimeCachePolicy(
            max_entries=300,
            ttl_sec=600,
            max_total_bytes=64 * 1024 * 1024,
            max_entry_bytes=2 * 1024 * 1024,
        ),
        "conversation_detail": RuntimeCachePolicy(max_entries=100, ttl_sec=120),
        "attachment_content": RuntimeCachePolicy(
            max_entries=32,
            ttl_sec=600,
            max_total_bytes=64 * 1024 * 1024,
            max_entry_bytes=ATTACHMENT_CONTENT_CACHE_MAX_ENTRY_BYTES,
        ),
        "notification_feed": RuntimeCachePolicy(max_entries=100, ttl_sec=30),
    }
    _FIELD_TYPES = TEMPLATE_FIELD_TYPES
    _STANDARD_FOLDERS = {
        "inbox": {"label": "Входящие", "icon_key": "inbox", "scope": "mailbox"},
        "sent": {"label": "Отправленные", "icon_key": "send", "scope": "mailbox"},
        "drafts": {"label": "Черновики", "icon_key": "drafts", "scope": "mailbox"},
        "trash": {"label": "Удаленные", "icon_key": "trash", "scope": "mailbox"},
        "junk": {"label": "Нежелательные", "icon_key": "junk", "scope": "mailbox"},
        "archive": {"label": "Архив", "icon_key": "archive", "scope": "archive"},
    }
    _DEFAULT_PREFERENCES = {
        "reading_pane": "right",
        "density": "comfortable",
        "mark_read_on_select": False,
        "show_preview_snippets": True,
        "show_favorites_first": True,
        "folder_pane_width": 220,
        "message_list_width": 360,
        "bottom_list_percent": 42,
    }
    _ACTIVE_MAILBOX_PREF_KEY = "active_mailbox_id"
    _PASSWORD_REQUIRED_MESSAGES = {
        "mailbox password is not configured",
        "mailbox password is empty",
        "mailbox password is required",
    }
    _AUTH_FAILURE_MARKERS = (
        "401",
        "unauthorized",
        "unauthorised",
        "invalid credentials",
        "authentication failed",
        "auth failed",
        "logon failure",
        "password is incorrect",
        "password incorrect",
        "password has expired",
        "password expired",
        "must change password",
        "user name or password is incorrect",
        "the specified network password is not correct",
        "network password is not correct",
        "access is denied",
    )

    def __init__(self, *, database_url: str | None = None) -> None:
        parse_mail_verify_tls(os.getenv("MAIL_VERIFY_TLS"))
        explicit_database_url = str(database_url or "").strip() or None
        self._database_url = (
            get_app_database_url(explicit_database_url)
            if (explicit_database_url or is_app_database_configured())
            else None
        )
        if config.app.is_production and not self._database_url:
            raise MailSchemaConfigurationError(
                "Production mail runtime requires PostgreSQL APP_DATABASE_URL; "
                "SQLite mail storage is development/test only."
            )
        if (
            config.app.is_production
            and not explicit_database_url
            and str(self._database_url or "").strip().lower().startswith("sqlite")
        ):
            raise MailSchemaConfigurationError(
                "Production mail runtime does not allow SQLite APP_DATABASE_URL; "
                "configure a PostgreSQL APP_DATABASE_URL and run backend Alembic migrations."
            )
        self._use_app_db = bool(self._database_url)
        self.db_path = None if self._use_app_db else Path(get_local_store().db_path)
        self._app_schema = schema_name("app", self._database_url)
        self._lock = RLock()
        self._runtime_cache = MailRuntimeCache()
        self._singleflight = SingleflightGroup()
        self._metadata_store = MailMetadataStore(
            lock=self._lock,
            connect=self._connect,
            log_table=self._LOG_TABLE,
            log_retention_days_getter=lambda: self.mail_log_retention_days,
            restore_hints_table=self._RESTORE_HINTS_TABLE,
            draft_context_table=self._DRAFT_CONTEXT_TABLE,
            folder_favorites_table=self._FOLDER_FAVORITES_TABLE,
            visible_custom_folders_table=self._VISIBLE_CUSTOM_FOLDERS_TABLE,
            user_preferences_table=self._USER_PREFS_TABLE,
            standard_folders=set(self._STANDARD_FOLDERS.keys()),
            default_preferences=dict(self._DEFAULT_PREFERENCES),
        )
        self._mailbox_store = MailMailboxStore(
            lock=self._lock,
            connect=lambda: self._connect(),
            table=self._USER_MAILBOXES_TABLE,
            now_iso=_utc_now_iso,
        )
        self._account_profile_resolver = MailAccountProfileResolver(
            resolve_primary_mailbox_row=lambda **kwargs: self._resolve_primary_mailbox_row(**kwargs),
            normalize_mailbox_auth_mode=lambda value, default="stored_credentials": self._normalize_mailbox_auth_mode(value, default),
            normalize_exchange_login=normalize_exchange_login,
            decrypt_secret=decrypt_secret,
            get_request_session_id=lambda: get_request_session_id(),
            get_session_context=lambda session_id, user_id: session_auth_context_service.get_session_context(
                session_id,
                user_id=int(user_id),
            ),
            resolve_session_password=lambda session_id, user_id: session_auth_context_service.resolve_session_password(
                session_id,
                user_id=int(user_id),
            ),
            normalize_signature_html=_normalize_signature_html,
            impersonation_active=lambda: self.mail_impersonation_active,
        )
        self._message_content = MailMessageContent()
        self._message_serializer = MailMessageSerializer(
            inline_attachment_embed_max_size=self._INLINE_ATTACHMENT_EMBED_MAX_SIZE,
            is_downloadable_attachment=self._message_content.is_downloadable_attachment,
        )
        self._folder_tree_builder = MailFolderTreeBuilder(
            standard_folders_meta=dict(self._STANDARD_FOLDERS),
            safe_folder_attr=self._safe_folder_attr,
            encode_folder_id=self._encode_folder_id,
            folder_scope_for_alias=self._folder_scope_for_alias,
            custom_folder_root=self._custom_folder_root,
            is_mail_folder_visible_in_tree=self._is_mail_folder_visible_in_tree,
        )
        self._folder_mutations = MailFolderMutations(
            standard_folder_keys=set(self._STANDARD_FOLDERS.keys()),
            safe_folder_attr=self._safe_folder_attr,
            standard_folders=self._standard_folders,
            resolve_folder=self._resolve_folder,
            folder_scope_for_alias=self._folder_scope_for_alias,
            decode_folder_id=self._decode_folder_id,
            encode_folder_id=self._encode_folder_id,
            custom_folder_root=self._custom_folder_root,
            find_existing_child_folder=self._find_existing_child_folder,
            serialize_folder_node=self._serialize_folder_node,
        )
        self._message_actions = MailMessageActions(
            resolve_folder=self._resolve_folder,
            encode_message_id=self._encode_message_id,
            fetch_item_by_id=lambda account, exchange_id, only_fields=None: self._fetch_item_by_exchange_id(
                account,
                exchange_id,
                only_fields=only_fields,
            ),
            folder_key_from_item=lambda account, item: self._folder_key_from_item(account, item),
        )
        self._draft_lifecycle = MailDraftLifecycle()
        self._send_pipeline = MailSendPipeline()
        self._attachment_download = MailAttachmentDownload()
        self._conversation_finder = MailConversationFinder(
            search_target_folders=lambda account, folder="inbox", folder_scope="current": self._listing_search_target_folders(
                account,
                folder=folder,
                folder_scope=folder_scope,
            ),
            folder_queryset=lambda folder_obj, folder_key: self._folder_queryset(
                folder_obj,
                folder_key,
                scan_only=True,
            ),
            item_conversation_key=lambda item: self._item_conversation_key(item),
            decode_message_id=lambda message_id: self._decode_message_id(message_id),
            resolve_folder=lambda account, folder_key: self._resolve_folder(account, folder_key),
            search_batch_size=self._SEARCH_BATCH_SIZE,
            search_window_limit=lambda: int(self.search_window_limit),
        )
        self._conversation_payloads = MailConversationPayloadBuilder(
            search_target_folders=lambda account, folder="inbox", folder_scope="current": self._listing_search_target_folders(
                account,
                folder=folder,
                folder_scope=folder_scope,
            ),
            folder_queryset=lambda folder_obj, folder_key: self._folder_queryset(
                folder_obj,
                folder_key,
                preview_only=True,
            ),
            message_matches_filters=lambda item, **filters: self._message_matches_filters(item, **filters),
            item_conversation_key=lambda item: self._item_conversation_key(item),
            item_sender=lambda item: self._item_sender(item),
            item_recipients=lambda item: self._item_recipients(item),
            item_sender_person=lambda item: self._item_sender_person(item),
            item_recipient_people=lambda item: self._item_recipient_people(item),
            person_lookup_key=lambda person: self._person_lookup_key(person),
            search_batch_size=self._SEARCH_BATCH_SIZE,
            search_window_limit=lambda: int(self.search_window_limit),
        )
        self._message_listing = MailMessageListBuilder(
            search_target_folders=lambda account, folder="inbox", folder_scope="current": self._listing_search_target_folders(
                account,
                folder=folder,
                folder_scope=folder_scope,
            ),
            folder_queryset=lambda folder_obj, folder_key, preview_only=False: self._folder_queryset(
                folder_obj,
                folder_key,
                preview_only=preview_only,
            ),
            folder_total_hint=lambda folder_obj, unread_only=False: self._folder_total_hint(
                folder_obj,
                unread_only=bool(unread_only),
            ),
            serialize_message_preview=lambda *, item, folder_key, mailbox_id=None, mailbox_email="": self._serialize_message_preview_for_mailbox(
                item=item,
                folder_key=folder_key,
                mailbox_id=mailbox_id,
                mailbox_email=mailbox_email,
            ),
            message_matches_filters=lambda item, **filters: self._message_matches_filters(item, **filters),
            parse_date_filter=_parse_date_filter,
            search_batch_size=self._SEARCH_BATCH_SIZE,
            search_window_limit=lambda: int(self.search_window_limit),
            multi_folder_queryset=lambda account, folder_objs, restriction, preview_only=True, unread_only=False: self._multi_folder_queryset(
                account,
                folder_objs,
                restriction,
                preview_only=preview_only,
                unread_only=unread_only,
            ),
        )
        self._template_store = MailTemplateStore(
            lock=self._lock,
            connect=self._connect,
            table=self._TEMPLATES_TABLE,
            id_generator=lambda: base64.urlsafe_b64encode(os.urandom(9)).decode("utf-8"),
            now_iso=_utc_now_iso,
        )
        if self._use_app_db and self._database_url:
            if str(self._database_url).lower().startswith("sqlite"):
                logger.warning(
                    "Mail runtime is using SQLite-backed APP_DATABASE_URL; use a PostgreSQL-compatible app DB for stable multi-user mail load."
                )
            else:
                # SQLite mail tests use _ensure_schema() for mail tables.
                # Full AppBase create_all here is ~40s per unique sqlite URL (MAIL-AUDIT-026).
                initialize_app_schema(self._database_url)
        self._ensure_schema()
        self._migrate_legacy_template_fields()
        self._cleanup_message_log()

    @property
    def mail_cache_ttl_sec(self) -> int:
        raw = _normalize_text(
            os.getenv("MAIL_CACHE_TTL_SEC"),
            str(self._MAIL_CACHE_TTL_SEC_DEFAULT),
        )
        try:
            return max(5, min(300, int(raw)))
        except Exception:
            return self._MAIL_CACHE_TTL_SEC_DEFAULT

    @property
    def mail_detail_cache_ttl_sec(self) -> int:
        raw = _normalize_text(
            os.getenv("MAIL_DETAIL_CACHE_TTL_SEC"),
            str(self._MAIL_DETAIL_CACHE_TTL_SEC_DEFAULT),
        )
        try:
            return max(60, min(1800, int(raw)))
        except Exception:
            return self._MAIL_DETAIL_CACHE_TTL_SEC_DEFAULT

    @property
    def mail_bootstrap_default_limit(self) -> int:
        raw = _normalize_text(
            os.getenv("MAIL_BOOTSTRAP_DEFAULT_LIMIT"),
            str(self._MAIL_BOOTSTRAP_DEFAULT_LIMIT),
        )
        try:
            return max(10, min(100, int(raw)))
        except Exception:
            return self._MAIL_BOOTSTRAP_DEFAULT_LIMIT

    @property
    def mailbox_fanout_workers(self) -> int:
        raw = _normalize_text(
            os.getenv("MAIL_MAILBOX_FANOUT_WORKERS"),
            str(self._MAILBOX_FANOUT_WORKERS_DEFAULT),
        )
        try:
            return max(1, min(6, int(raw)))
        except Exception:
            return self._MAILBOX_FANOUT_WORKERS_DEFAULT

    @property
    def mailbox_fanout_wall_timeout_sec(self) -> float:
        raw = _normalize_text(
            os.getenv("MAIL_MAILBOX_FANOUT_WALL_TIMEOUT_SEC"),
            str(self._MAILBOX_FANOUT_WALL_TIMEOUT_SEC_DEFAULT),
        )
        try:
            return max(1.0, min(60.0, float(raw)))
        except Exception:
            return self._MAILBOX_FANOUT_WALL_TIMEOUT_SEC_DEFAULT

    @property
    def mailbox_fanout_mailbox_timeout_sec(self) -> float:
        raw = _normalize_text(
            os.getenv("MAIL_MAILBOX_FANOUT_MAILBOX_TIMEOUT_SEC"),
            str(self._MAILBOX_FANOUT_MAILBOX_TIMEOUT_SEC_DEFAULT),
        )
        try:
            return max(0.25, min(30.0, float(raw)))
        except Exception:
            return self._MAILBOX_FANOUT_MAILBOX_TIMEOUT_SEC_DEFAULT

    def _cache_policy(self, bucket: str) -> RuntimeCachePolicy:
        normalized_bucket = _normalize_text(bucket)
        if normalized_bucket == "message_detail":
            default_policy = self._CACHE_BUCKET_POLICIES["message_detail"]
            return RuntimeCachePolicy(
                max_entries=default_policy.max_entries,
                ttl_sec=self.mail_detail_cache_ttl_sec,
                max_total_bytes=default_policy.max_total_bytes,
                max_entry_bytes=default_policy.max_entry_bytes,
            )
        default_policy = self._CACHE_BUCKET_POLICIES.get(normalized_bucket)
        if default_policy is None:
            return RuntimeCachePolicy(max_entries=100, ttl_sec=self.mail_cache_ttl_sec)
        if normalized_bucket in {"folder_summary", "folder_tree", "messages"}:
            return RuntimeCachePolicy(
                max_entries=default_policy.max_entries,
                ttl_sec=self.mail_cache_ttl_sec,
                max_total_bytes=default_policy.max_total_bytes,
                max_entry_bytes=default_policy.max_entry_bytes,
            )
        return default_policy

    def _cache_key(self, *, user_id: int, bucket: str, extra: str = "", mailbox_scope: str = "") -> str:
        return cache_key(user_id=int(user_id), bucket=bucket, extra=extra, mailbox_scope=mailbox_scope)

    def _singleflight_key(self, *, user_id: int, bucket: str, extra: str = "", mailbox_scope: str = "") -> str:
        return singleflight_key(user_id=int(user_id), bucket=bucket, extra=extra, mailbox_scope=mailbox_scope)

    @classmethod
    def _estimate_cache_value_size(cls, value: Any) -> int:
        return estimate_cache_value_size(value)

    def _cache_get(self, *, user_id: int, bucket: str, extra: str = "", mailbox_scope: str = "") -> Any:
        key = self._cache_key(user_id=int(user_id), bucket=bucket, extra=extra, mailbox_scope=mailbox_scope)
        normalized_bucket = _normalize_text(bucket)
        self._set_request_metric("cache_bucket", normalized_bucket)
        return self._runtime_cache.get(key)

    def _cache_set(
        self,
        *,
        user_id: int,
        bucket: str,
        value: Any,
        extra: str = "",
        ttl_sec: int | None = None,
        mailbox_scope: str = "",
    ) -> Any:
        normalized_bucket = _normalize_text(bucket)
        policy = self._cache_policy(normalized_bucket)
        key = self._cache_key(user_id=int(user_id), bucket=normalized_bucket, extra=extra, mailbox_scope=mailbox_scope)
        value, evicted = self._runtime_cache.set(
            key,
            bucket=normalized_bucket,
            value=value,
            policy=policy,
            ttl_sec=ttl_sec,
        )
        self._set_request_metric("cache_bucket", normalized_bucket)
        if evicted > 0:
            current_evicted = int(self.get_request_metrics().get("cache_evicted") or 0)
            self._set_request_metric("cache_evicted", current_evicted + int(evicted))
        return value

    def invalidate_mailbox_list_snapshots(self, *, user_id: int) -> None:
        """Forget persisted bootstrap snapshots after the user's mailbox set changed (never fails the caller)."""
        try:
            mail_runtime_snapshot_service.invalidate_bootstrap(user_id=int(user_id))
        except Exception:
            logger.warning("mail bootstrap snapshot invalidation failed user_id=%s", user_id, exc_info=True)

    def reconcile_bootstrap_mailboxes(
        self, *, user_id: int, mailbox_id: str | None, entries: Any,
    ) -> tuple[dict[str, Any] | None, list[dict[str, Any]]]:
        """Read current access and mailbox metadata without contacting Exchange."""
        try:
            user = user_service.get_by_id(int(user_id))
            if not user:
                return None, []
            rows = self._list_user_mailboxes_rows(user_id=int(user_id), include_inactive=True)
            if not rows:
                return self._build_legacy_mail_config_payload(user=user), []
            selected_row = select_mailbox_row(
                rows, mailbox_id=mailbox_id, allow_inactive=True, fallback_to_primary_on_missing=True,
            )
            selected_id = _normalize_text(selected_row.get("id"))
            cached = {
                _normalize_text(item.get("id") or item.get("mailbox_id")): item
                for item in (entries if isinstance(entries, list) else [])
                if isinstance(item, dict)
            }
            result: list[dict[str, Any]] = []
            for row in rows:
                previous = cached.get(_normalize_text(row.get("id"))) or {}
                result.append(
                    self._serialize_mailbox_entry(
                        user=user,
                        mailbox_row=row,
                        unread_count=int(previous.get("unread_count") or 0),
                        unread_count_state=_normalize_text(previous.get("unread_count_state"), "deferred"),
                        selected=_normalize_text(row.get("id")) == selected_id,
                    )
                )
            selected = next(entry for entry in result if entry["is_selected"])
            return {**selected, "mailbox_id": selected_id, "user_id": int(user_id), "username": user.get("username")}, result
        except Exception:
            logger.warning("mail bootstrap mailbox reconcile failed user_id=%s", user_id, exc_info=True)
            return None, []

    def invalidate_user_cache(self, *, user_id: int, prefixes: list[str] | tuple[str, ...] | None = None) -> None:
        self._runtime_cache.invalidate_user(user_id=int(user_id), prefixes=prefixes)

    def _cached_summary(self, *, user_id: int, mailbox_id: str = "") -> dict[str, dict[str, int]] | None:
        return self._cache_get(user_id=int(user_id), bucket="folder_summary", mailbox_scope=mailbox_id)

    def _cached_tree(self, *, user_id: int, mailbox_id: str = "") -> dict[str, Any] | None:
        return self._cache_get(user_id=int(user_id), bucket="folder_tree", mailbox_scope=mailbox_id)

    def _cached_unread_count(self, *, user_id: int, mailbox_scope: str = "aggregate") -> int | None:
        return self._cache_get(user_id=int(user_id), bucket="unread_count", mailbox_scope=mailbox_scope)

    def _cached_messages(
        self,
        *,
        user_id: int,
        mailbox_id: str = "",
        folder: str,
        folder_scope: str,
        limit: int,
        offset: int,
        unread_only: bool,
    ) -> dict[str, Any] | None:
        extra = f"{folder}|{folder_scope}|{limit}|{offset}|{int(bool(unread_only))}"
        return self._cache_get(
            user_id=int(user_id),
            bucket="messages",
            extra=extra,
            mailbox_scope=mailbox_id,
        )

    def _cached_message_detail(self, *, user_id: int, mailbox_id: str = "", message_id: str) -> dict[str, Any] | None:
        return self._cache_get(
            user_id=int(user_id),
            bucket="message_detail",
            extra=_normalize_text(message_id),
            mailbox_scope=mailbox_id,
        )

    def _update_cached_message_detail_read_state(
        self,
        *,
        user_id: int,
        mailbox_id: str = "",
        message_id: str,
        is_read: bool,
    ) -> None:
        cache_key = self._cache_key(
            user_id=int(user_id),
            bucket="message_detail",
            extra=_normalize_text(message_id),
            mailbox_scope=mailbox_id,
        )
        self._runtime_cache.update_dict_value(cache_key, {"is_read": bool(is_read)})

    def _cached_attachment_content(
        self,
        *,
        user_id: int,
        mailbox_id: str = "",
        message_id: str,
        attachment_id: str,
    ) -> tuple[str, str, bytes] | None:
        return self._cache_get(
            user_id=int(user_id),
            bucket="attachment_content",
            extra=f"{_normalize_text(message_id)}|{_normalize_text(attachment_id)}",
            mailbox_scope=mailbox_id,
        )

    def _cached_conversation_detail(
        self,
        *,
        user_id: int,
        mailbox_id: str = "",
        conversation_id: str,
        folder: str,
        folder_scope: str,
    ) -> dict[str, Any] | None:
        extra = f"{_normalize_text(conversation_id)}|{_normalize_text(folder, 'inbox')}|{_normalize_text(folder_scope, 'current')}"
        return self._cache_get(
            user_id=int(user_id),
            bucket="conversation_detail",
            extra=extra,
            mailbox_scope=mailbox_id,
        )

    def push_request_context(self) -> tuple[Any, Any]:
        return _MAIL_REQUEST_CONTEXT.set({}), _MAIL_REQUEST_METRICS.set({})

    def pop_request_context(self, tokens: tuple[Any, Any]) -> None:
        context_token, metrics_token = tokens
        _MAIL_REQUEST_CONTEXT.reset(context_token)
        _MAIL_REQUEST_METRICS.reset(metrics_token)

    def get_request_metrics(self) -> dict[str, Any]:
        metrics = _MAIL_REQUEST_METRICS.get()
        if not metrics:
            return {}
        return dict(metrics)

    def _set_request_metric(self, key: str, value: Any) -> None:
        metrics = _MAIL_REQUEST_METRICS.get()
        if metrics is None:
            return
        metrics[str(key)] = value

    def _run_singleflight(self, *, key: str, producer) -> Any:
        return self._singleflight.run(
            key=key,
            producer=producer,
            on_hit=lambda hit: self._set_request_metric("singleflight_hit", hit),
        )

    def _run_mailbox_fanout(
        self,
        *,
        jobs: list[tuple[str, Any]],
        wall_timeout_sec: float,
        per_mailbox_timeout_sec: float,
        max_workers: int,
        deadline_monotonic: float | None = None,
    ) -> tuple[dict[str, Any], dict[str, BaseException], frozenset[str], bool]:
        """Run independent per-mailbox reads with bounded concurrency and deadlines.

        EWS calls are synchronous and cannot be killed once the driver blocks.
        The deadline therefore means "stop waiting and mark the mailbox partial";
        daemon worker threads may finish in the background. Queued work is never
        started after the shared wall deadline, and the number of started,
        not-yet-finished mailboxes stays bounded by ``max_workers``.
        """
        if not jobs:
            return {}, {}, frozenset(), False

        worker_cap = max(1, min(int(max_workers or 1), len(jobs)))
        wall_timeout = max(0.05, float(wall_timeout_sec or 0.05))
        mailbox_timeout = max(0.05, float(per_mailbox_timeout_sec or 0.05))
        wall_deadline = time.monotonic() + wall_timeout
        if deadline_monotonic is not None:
            try:
                wall_deadline = min(wall_deadline, float(deadline_monotonic))
            except Exception:
                pass

        completed: queue.Queue[tuple[int, Any, BaseException | None]] = queue.Queue()
        running: dict[int, dict[str, Any]] = {}
        results: dict[str, Any] = {}
        errors: dict[str, BaseException] = {}
        timed_out: set[str] = set()
        next_index = 0
        wall_deadline_exceeded = False

        def _start_job(index: int) -> None:
            key, fn = jobs[index]
            parent_context = copy_context()

            def _invoke():
                # A copied ContextVar still points at the same mutable mail request
                # dict. Isolate it so two mailboxes cannot evict/reuse each other's
                # account; authentication context itself remains copied and read-only.
                _MAIL_REQUEST_CONTEXT.set(None)
                _MAIL_REQUEST_METRICS.set({})
                return fn()

            def _run() -> None:
                try:
                    value = parent_context.run(_invoke)
                    completed.put((index, value, None))
                except BaseException as exc:
                    completed.put((index, None, exc))

            thread = Thread(target=_run, name=f"mail-fanout-{key}", daemon=True)
            running[index] = {"key": key, "started_at": time.monotonic(), "thread": thread}
            try:
                thread.start()
            except BaseException as exc:
                running.pop(index, None)
                completed.put((index, None, exc))

        def _drain_completed(*, block: bool = False, timeout: float = 0.0) -> None:
            entries: list[tuple[int, Any, BaseException | None]] = []
            if block:
                try:
                    entries.append(completed.get(timeout=max(0.0, timeout)))
                except queue.Empty:
                    pass
            while True:
                try:
                    entries.append(completed.get_nowait())
                except queue.Empty:
                    break
            for index, value, error in entries:
                state = running.pop(index, None)
                if state is None:
                    continue
                key = state["key"]
                if key in timed_out:
                    # Late completion of an abandoned non-cooperative EWS call.
                    continue
                if error is not None:
                    errors[key] = error
                else:
                    results[key] = value

        while next_index < len(jobs) or running:
            now = time.monotonic()
            if now >= wall_deadline:
                wall_deadline_exceeded = True
                break
            while (
                next_index < len(jobs)
                and len(running) < worker_cap
                and time.monotonic() < wall_deadline
            ):
                _start_job(next_index)
                next_index += 1
            if running:
                _drain_completed(
                    block=True,
                    timeout=min(0.05, max(0.0, wall_deadline - time.monotonic())),
                )
            _drain_completed()
            now = time.monotonic()
            for state in list(running.values()):
                if now - float(state["started_at"]) >= mailbox_timeout:
                    timed_out.add(state["key"])
            accounted = len(results) + len(errors) + len(timed_out)
            if next_index >= len(jobs) and accounted >= len(jobs):
                break

        if wall_deadline_exceeded:
            _drain_completed()
            for index in range(next_index, len(jobs)):
                timed_out.add(jobs[index][0])
            for state in list(running.values()):
                key = state["key"]
                if key not in results and key not in errors:
                    timed_out.add(key)

        return results, errors, frozenset(timed_out), bool(wall_deadline_exceeded)

    def _resolve_account_context(self, *, user_id: int, mailbox_id: str | None = None, require_password: bool) -> dict[str, Any]:
        normalized_user_id = int(user_id)
        resolved_mailbox_id = _normalize_text(mailbox_id)
        request_context = _MAIL_REQUEST_CONTEXT.get()
        if (
            request_context
            and request_context.get("user_id") == normalized_user_id
            and _normalize_text(request_context.get("mailbox_id")) == resolved_mailbox_id
            and bool(request_context.get("require_password")) == bool(require_password)
            and request_context.get("profile")
            and request_context.get("account") is not None
        ):
            self._set_request_metric("account_reused", 1)
            return request_context

        profile = self._resolve_mail_profile(
            user_id=normalized_user_id,
            mailbox_id=resolved_mailbox_id or None,
            require_password=bool(require_password),
        )
        account = self._create_account(
            email=profile["email"],
            login=profile["login"],
            password=profile["password"],
        )
        context = {
            "user_id": normalized_user_id,
            "mailbox_id": _normalize_text(profile.get("mailbox_id")) or resolved_mailbox_id,
            "require_password": bool(require_password),
            "profile": profile,
            "account": account,
        }
        if request_context is not None:
            request_context.clear()
            request_context.update(context)
        self._set_request_metric("account_reused", 0)
        return context

    def _resolve_mail_profile(
        self,
        *,
        user_id: int,
        mailbox_id: str | None = None,
        require_password: bool,
    ) -> dict[str, Any]:
        normalized_mailbox_id = _normalize_text(mailbox_id)
        if normalized_mailbox_id:
            return self._resolve_user_mail_profile(
                int(user_id),
                mailbox_id=normalized_mailbox_id,
                require_password=bool(require_password),
            )
        return self._resolve_user_mail_profile(
            int(user_id),
            require_password=bool(require_password),
        )

    def _resolve_tls_ca_bundle(self) -> str:
        try:
            return resolve_tls_ca_bundle(self.tls_ca_bundle)
        except ExchangeTransportError as exc:
            raise MailServiceError(str(exc)) from exc

    @staticmethod
    def _build_ca_bundle_http_adapter(ca_bundle: str):
        return build_ca_bundle_http_adapter(ca_bundle)

    @staticmethod
    def _get_no_verify_http_adapter():
        return get_no_verify_http_adapter()

    @staticmethod
    def _suppress_insecure_request_warning() -> None:
        suppress_insecure_request_warning(warnings_api=warnings)

    def _resolve_exchange_http_adapter(self) -> tuple[tuple[Any, ...], Any | None]:
        try:
            return resolve_exchange_http_adapter(verify_tls=self.verify_tls, ca_bundle=self.tls_ca_bundle)
        except ExchangeTransportError as exc:
            raise MailServiceError(str(exc)) from exc

    def _configure_exchange_http_adapter_for_runtime(self) -> None:
        """Apply Exchange HTTP adapter globally for lazy exchangelib requests."""
        try:
            from exchangelib.protocol import BaseProtocol
        except Exception:
            return
        signature, adapter_cls = self._resolve_exchange_http_adapter()
        if signature == ("no_verify",):
            self._suppress_insecure_request_warning()
        global _EXCHANGE_HTTP_DEFAULT_ADAPTER_CLS, _EXCHANGE_HTTP_ADAPTER_SIGNATURE
        with _EXCHANGE_HTTP_ADAPTER_LOCK:
            if _EXCHANGE_HTTP_DEFAULT_ADAPTER_CLS is None:
                _EXCHANGE_HTTP_DEFAULT_ADAPTER_CLS = BaseProtocol.HTTP_ADAPTER_CLS
            target_adapter = adapter_cls or _EXCHANGE_HTTP_DEFAULT_ADAPTER_CLS
            if _EXCHANGE_HTTP_ADAPTER_SIGNATURE != signature or BaseProtocol.HTTP_ADAPTER_CLS is not target_adapter:
                BaseProtocol.HTTP_ADAPTER_CLS = target_adapter
                _EXCHANGE_HTTP_ADAPTER_SIGNATURE = signature

    def _connect(self) -> sqlite3.Connection:
        if self._use_app_db and self._database_url:
            return SqlAlchemyCompatConnection(
                get_app_engine(self._database_url),
                table_names=self._mail_table_names(),
                schema=self._app_schema,
            )
        conn = sqlite3.connect(str(self.db_path), timeout=30, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        return conn

    def _mail_table_names(self) -> set[str]:
        return {
            self._USER_MAILBOXES_TABLE,
            self._TEMPLATES_TABLE,
            self._LOG_TABLE,
            self._RESTORE_HINTS_TABLE,
            self._DRAFT_CONTEXT_TABLE,
            self._FOLDER_FAVORITES_TABLE,
            self._VISIBLE_CUSTOM_FOLDERS_TABLE,
            self._USER_PREFS_TABLE,
        }

    def _is_production_postgres_app_db(self, engine=None) -> bool:
        if not (self._use_app_db and self._database_url):
            return False
        if not config.app.is_production and _postgres_dev_schema_auto_create_enabled():
            return False
        resolved_engine = engine or get_app_engine(self._database_url)
        return str(resolved_engine.dialect.name).lower() == "postgresql"

    def _verify_production_schema(self, engine) -> None:
        try:
            inspector = inspect(engine)
            schema = self._app_schema
            missing_tables = sorted(
                table_name
                for table_name in self._mail_table_names()
                if not inspector.has_table(table_name, schema=schema)
            )
            missing_columns: list[str] = []
            missing_indexes: list[str] = []
            for table_name, required_columns in _MAIL_REQUIRED_COLUMNS.items():
                if table_name in missing_tables:
                    continue
                existing_columns = {
                    _normalize_text(column.get("name")).lower()
                    for column in inspector.get_columns(table_name, schema=schema)
                }
                for column_name in sorted(required_columns):
                    if column_name.lower() not in existing_columns:
                        missing_columns.append(f"{table_name}.{column_name}")
            for table_name, required_indexes in _MAIL_REQUIRED_INDEXES.items():
                if table_name in missing_tables:
                    continue
                existing_indexes = {
                    _normalize_text(index.get("name")).lower()
                    for index in inspector.get_indexes(table_name, schema=schema)
                }
                for index_name in sorted(required_indexes):
                    if index_name.lower() not in existing_indexes:
                        missing_indexes.append(f"{table_name}.{index_name}")
        except MailSchemaConfigurationError:
            raise
        except Exception as exc:
            raise MailSchemaConfigurationError(
                "Production mail schema could not be inspected; "
                "verify APP_DATABASE_URL and backend Alembic migrations."
            ) from exc

        if missing_tables or missing_columns or missing_indexes:
            details: list[str] = []
            if missing_tables:
                details.append("missing tables: " + ", ".join(missing_tables))
            if missing_columns:
                details.append("missing columns: " + ", ".join(missing_columns))
            if missing_indexes:
                details.append("missing indexes: " + ", ".join(missing_indexes))
            raise MailSchemaConfigurationError(
                "Production mail schema is incomplete; "
                "run backend Alembic migrations before startup. "
                + "; ".join(details)
            )

    def _ensure_schema(self) -> None:
        if self._use_app_db and self._database_url:
            engine = get_app_engine(self._database_url)
            if self._is_production_postgres_app_db(engine):
                self._verify_production_schema(engine)
                return

        with self._lock, self._connect() as conn:
            conn.executescript(
                f"""
                CREATE TABLE IF NOT EXISTS {self._TEMPLATES_TABLE} (
                    id TEXT PRIMARY KEY,
                    code TEXT NOT NULL UNIQUE,
                    title TEXT NOT NULL,
                    category TEXT NOT NULL DEFAULT '',
                    subject_template TEXT NOT NULL,
                    body_template_md TEXT NOT NULL DEFAULT '',
                    required_fields_json TEXT NOT NULL DEFAULT '[]',
                    is_active INTEGER NOT NULL DEFAULT 1,
                    created_by_user_id INTEGER NOT NULL DEFAULT 0,
                    created_by_username TEXT NOT NULL DEFAULT '',
                    updated_by_user_id INTEGER NOT NULL DEFAULT 0,
                    updated_by_username TEXT NOT NULL DEFAULT '',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS {self._LOG_TABLE} (
                    id TEXT PRIMARY KEY,
                    user_id INTEGER NOT NULL DEFAULT 0,
                    username TEXT NOT NULL DEFAULT '',
                    direction TEXT NOT NULL DEFAULT 'outgoing',
                    folder_hint TEXT NOT NULL DEFAULT '',
                    subject TEXT NOT NULL DEFAULT '',
                    recipients_json TEXT NOT NULL DEFAULT '[]',
                    sent_at TEXT NOT NULL,
                    status TEXT NOT NULL DEFAULT 'sent',
                    exchange_item_id TEXT NULL,
                    error_text TEXT NULL
                );

                CREATE TABLE IF NOT EXISTS {self._RESTORE_HINTS_TABLE} (
                    user_id INTEGER NOT NULL,
                    trash_exchange_id TEXT NOT NULL,
                    restore_folder TEXT NOT NULL DEFAULT 'inbox',
                    source_exchange_id TEXT NULL,
                    created_at TEXT NOT NULL,
                    PRIMARY KEY (user_id, trash_exchange_id)
                );

                CREATE TABLE IF NOT EXISTS {self._DRAFT_CONTEXT_TABLE} (
                    draft_exchange_id TEXT PRIMARY KEY,
                    user_id INTEGER NOT NULL DEFAULT 0,
                    compose_mode TEXT NOT NULL DEFAULT 'draft',
                    reply_to_message_id TEXT NULL,
                    forward_message_id TEXT NULL,
                    compose_mailbox_id TEXT NULL,
                    updated_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS {self._FOLDER_FAVORITES_TABLE} (
                    user_id INTEGER NOT NULL,
                    folder_id TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    PRIMARY KEY (user_id, folder_id)
                );

                CREATE TABLE IF NOT EXISTS {self._VISIBLE_CUSTOM_FOLDERS_TABLE} (
                    user_id INTEGER NOT NULL,
                    folder_id TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    PRIMARY KEY (user_id, folder_id)
                );

                CREATE TABLE IF NOT EXISTS {self._USER_PREFS_TABLE} (
                    user_id INTEGER PRIMARY KEY,
                    prefs_json TEXT NOT NULL DEFAULT '{{}}',
                    updated_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS {self._USER_MAILBOXES_TABLE} (
                    id TEXT PRIMARY KEY,
                    user_id INTEGER NOT NULL,
                    label TEXT NOT NULL DEFAULT '',
                    mailbox_email TEXT NOT NULL,
                    mailbox_login TEXT NULL,
                    mailbox_password_enc TEXT NOT NULL DEFAULT '',
                    auth_mode TEXT NOT NULL DEFAULT 'stored_credentials',
                    is_primary INTEGER NOT NULL DEFAULT 0,
                    is_active INTEGER NOT NULL DEFAULT 1,
                    sort_order INTEGER NOT NULL DEFAULT 0,
                    last_selected_at TEXT NULL,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );

                CREATE INDEX IF NOT EXISTS idx_{self._TEMPLATES_TABLE}_active
                    ON {self._TEMPLATES_TABLE}(is_active, updated_at DESC);
                CREATE INDEX IF NOT EXISTS idx_{self._LOG_TABLE}_user_time
                    ON {self._LOG_TABLE}(user_id, sent_at DESC);
                CREATE INDEX IF NOT EXISTS idx_{self._RESTORE_HINTS_TABLE}_created
                    ON {self._RESTORE_HINTS_TABLE}(created_at DESC);
                CREATE INDEX IF NOT EXISTS idx_{self._DRAFT_CONTEXT_TABLE}_user_updated
                    ON {self._DRAFT_CONTEXT_TABLE}(user_id, updated_at DESC);
                CREATE INDEX IF NOT EXISTS idx_{self._FOLDER_FAVORITES_TABLE}_user_created
                    ON {self._FOLDER_FAVORITES_TABLE}(user_id, created_at DESC);
                CREATE INDEX IF NOT EXISTS idx_{self._VISIBLE_CUSTOM_FOLDERS_TABLE}_user_created
                    ON {self._VISIBLE_CUSTOM_FOLDERS_TABLE}(user_id, created_at DESC);
                CREATE UNIQUE INDEX IF NOT EXISTS idx_{self._USER_MAILBOXES_TABLE}_user_email
                    ON {self._USER_MAILBOXES_TABLE}(user_id, mailbox_email);
                CREATE INDEX IF NOT EXISTS idx_{self._USER_MAILBOXES_TABLE}_user_active
                    ON {self._USER_MAILBOXES_TABLE}(user_id, is_active, sort_order);
                CREATE INDEX IF NOT EXISTS idx_{self._USER_MAILBOXES_TABLE}_user_primary
                    ON {self._USER_MAILBOXES_TABLE}(user_id, is_primary);
                """
            )
            conn.commit()
        self._migrate_mail_draft_context_compose_mailbox_column()
        self._migrate_mail_draft_context_forward_refs_column()
        self._migrate_legacy_user_mailboxes()

    @property
    def exchange_host(self) -> str:
        return _normalize_text(os.getenv("MAIL_EXCHANGE_HOST"), "10.103.0.50")

    @property
    def exchange_ews_url(self) -> str:
        raw = _normalize_text(os.getenv("MAIL_EWS_URL"))
        if raw:
            return raw
        return f"https://{self.exchange_host}/EWS/Exchange.asmx"

    @property
    def verify_tls(self) -> bool:
        return parse_mail_verify_tls(os.getenv("MAIL_VERIFY_TLS"))

    @property
    def tls_ca_bundle(self) -> str:
        return _normalize_text(
            os.getenv("MAIL_TLS_CA_BUNDLE")
            or os.getenv("MAIL_CA_BUNDLE")
            or ""
        )

    @property
    def mail_impersonation_user(self) -> str:
        return _normalize_text(os.getenv("MAIL_IMPERSONATION_USER"))

    @property
    def mail_impersonation_password(self) -> str:
        return str(os.getenv("MAIL_IMPERSONATION_PASSWORD") or "")

    @property
    def mail_impersonation_active(self) -> bool:
        enabled = _normalize_text(os.getenv("MAIL_IMPERSONATION_ENABLED")).lower() in {"1", "true", "yes", "on"}
        return enabled and bool(self.mail_impersonation_user and self.mail_impersonation_password)

    @property
    def it_request_recipients(self) -> list[str]:
        return _parse_recipients(os.getenv("MAIL_IT_RECIPIENTS", ""))

    @property
    def mail_log_retention_days(self) -> int:
        raw = _normalize_text(
            os.getenv("MAIL_LOG_RETENTION_DAYS"),
            str(self._MAIL_LOG_RETENTION_DAYS_DEFAULT),
        )
        try:
            return max(0, int(raw))
        except Exception:
            return self._MAIL_LOG_RETENTION_DAYS_DEFAULT

    @property
    def search_window_limit(self) -> int:
        raw = _normalize_text(os.getenv("MAIL_SEARCH_WINDOW_LIMIT"), str(self._SEARCH_WINDOW_LIMIT))
        try:
            return max(500, min(20000, int(raw)))
        except Exception:
            return self._SEARCH_WINDOW_LIMIT

    @property
    def max_mail_files(self) -> int:
        raw = _normalize_text(os.getenv("MAIL_MAX_FILES"), str(self._MAX_MAIL_FILES))
        try:
            return max(1, min(50, int(raw)))
        except Exception:
            return self._MAX_MAIL_FILES

    @property
    def max_mail_file_size(self) -> int:
        raw = _normalize_text(
            os.getenv("MAIL_MAX_FILE_SIZE_MB"),
            str(self._MAX_MAIL_FILE_SIZE // (1024 * 1024)),
        )
        try:
            return max(1, min(200, int(raw))) * 1024 * 1024
        except Exception:
            return self._MAX_MAIL_FILE_SIZE

    @property
    def max_mail_total_size(self) -> int:
        raw = _normalize_text(
            os.getenv("MAIL_MAX_TOTAL_SIZE_MB"),
            str(self._MAX_MAIL_TOTAL_SIZE // (1024 * 1024)),
        )
        try:
            return max(1, min(500, int(raw))) * 1024 * 1024
        except Exception:
            return self._MAX_MAIL_TOTAL_SIZE

    def _generate_mailbox_id(self) -> str:
        return base64.urlsafe_b64encode(os.urandom(12)).decode("utf-8").rstrip("=")

    @staticmethod
    def _normalize_mailbox_auth_mode(value: Any, default: str = "stored_credentials") -> str:
        return normalize_mailbox_auth_mode(value, default)

    @staticmethod
    def _legacy_user_mail_auth_mode(user: dict[str, Any] | None) -> str:
        return legacy_user_mailbox_auth_mode(user)

    def _build_legacy_mailbox_seed(self, user: dict[str, Any] | None) -> dict[str, Any] | None:
        return build_legacy_mailbox_seed(
            user,
            mailbox_email=self._build_effective_mailbox_email(user),
            auth_mode=self._legacy_user_mail_auth_mode(user),
            now_iso=_utc_now_iso(),
            default_label="Основной ящик",
        )

    def _ensure_user_mailboxes_seeded(self, *, user_id: int) -> None:
        normalized_user_id = int(user_id)
        if self._mailbox_store.has_any(user_id=normalized_user_id):
            return
        user = user_service.get_by_id(normalized_user_id)
        seed = self._build_legacy_mailbox_seed(user)
        if not seed:
            return
        self._mailbox_store.insert_legacy_seed(user_id=normalized_user_id, seed=seed)

    def _migrate_mail_draft_context_compose_mailbox_column(self) -> None:
        if self._use_app_db and self._database_url:
            engine = get_app_engine(self._database_url)
            if self._is_production_postgres_app_db(engine):
                return
        try:
            with self._lock, self._connect() as conn:
                conn.execute(
                    f"ALTER TABLE {self._DRAFT_CONTEXT_TABLE} ADD COLUMN compose_mailbox_id TEXT NULL",
                )
                conn.commit()
        except Exception:
            pass

    def _migrate_mail_draft_context_forward_refs_column(self) -> None:
        if self._use_app_db and self._database_url:
            engine = get_app_engine(self._database_url)
            if self._is_production_postgres_app_db(engine):
                return
        try:
            with self._lock, self._connect() as conn:
                conn.execute(
                    f"ALTER TABLE {self._DRAFT_CONTEXT_TABLE} ADD COLUMN forward_attachment_refs_json TEXT NULL",
                )
                conn.commit()
        except Exception:
            pass

    def _migrate_legacy_user_mailboxes(self) -> None:
        try:
            for user in user_service.list_users():
                user_id = int(user.get("id") or 0)
                if user_id <= 0:
                    continue
                self._ensure_user_mailboxes_seeded(user_id=user_id)
        except Exception:
            logger.warning("Mail legacy mailbox migration failed", exc_info=True)

    def _list_user_mailboxes_rows(
        self,
        *,
        user_id: int,
        include_inactive: bool = False,
    ) -> list[dict[str, Any]]:
        normalized_user_id = int(user_id)
        self._ensure_user_mailboxes_seeded(user_id=normalized_user_id)
        return self._mailbox_store.list_rows(user_id=normalized_user_id, include_inactive=include_inactive)

    def _touch_mailbox_selected(self, *, user_id: int, mailbox_id: str) -> None:
        normalized_mailbox_id = _normalize_text(mailbox_id)
        if not normalized_mailbox_id:
            return
        self._mailbox_store.touch_selected(user_id=int(user_id), mailbox_id=normalized_mailbox_id)

    def _resolve_mailbox_row(
        self,
        *,
        user_id: int,
        mailbox_id: str | None = None,
        allow_inactive: bool = False,
        fallback_to_primary_on_missing: bool = False,
    ) -> dict[str, Any]:
        rows = self._list_user_mailboxes_rows(user_id=int(user_id), include_inactive=True)
        try:
            return select_mailbox_row(
                rows,
                mailbox_id=mailbox_id,
                allow_inactive=allow_inactive,
                fallback_to_primary_on_missing=fallback_to_primary_on_missing,
            )
        except MailboxSelectionError as exc:
            raise MailServiceError(str(exc), status_code=exc.status_code) from exc

    def _resolve_primary_mailbox_row(self, *, user_id: int, allow_inactive: bool = True) -> dict[str, Any] | None:
        rows = self._list_user_mailboxes_rows(user_id=int(user_id), include_inactive=True)
        return primary_mailbox_row(rows, allow_inactive=allow_inactive)

    def _sync_primary_mailbox_to_legacy_user(self, *, user_id: int) -> None:
        user = user_service.get_by_id(int(user_id))
        if not user:
            return
        row = self._resolve_primary_mailbox_row(user_id=int(user_id), allow_inactive=True)
        if not row:
            return
        update_payload: dict[str, Any] = {
            "mailbox_email": _normalize_text(row.get("mailbox_email")) or None,
            "mailbox_login": _normalize_text(row.get("mailbox_login")) or None,
        }
        if _normalize_text(row.get("auth_mode")) == "stored_credentials":
            try:
                password = decrypt_secret(_normalize_text(row.get("mailbox_password_enc")))
            except Exception:
                password = ""
            if password:
                update_payload["mailbox_password"] = password
        updated = user_service.update_user(int(user_id), **update_payload)
        if not updated:
            logger.warning("Failed to sync primary mailbox to legacy user storage: user_id=%s", int(user_id))

    def ensure_primary_ad_mailbox_credentials(
        self,
        *,
        user: dict[str, Any] | None = None,
        user_id: int | None = None,
        exchange_login: str = "",
        mailbox_password: str = "",
    ) -> dict[str, Any] | None:
        resolved_user = user or (user_service.get_by_id(int(user_id or 0)) if user_id else None)
        if not resolved_user:
            raise MailServiceError("User not found")
        normalized_user_id = int(resolved_user.get("id") or 0)
        if normalized_user_id <= 0:
            raise MailServiceError("User not found")
        if _normalize_text(resolved_user.get("auth_source")).lower() != "ldap":
            return None
        password = _normalize_text(mailbox_password)
        if not password:
            return None
        login_source = _normalize_text(exchange_login or resolved_user.get("username")).lower()
        normalized_login = normalize_exchange_login(login_source) if login_source else ""
        normalized_email = self._build_effective_mailbox_email(resolved_user)
        if not normalized_email:
            logger.warning("Cannot sync AD primary mailbox without email: user_id=%s", normalized_user_id)
            return None
        if not normalized_login:
            normalized_login = normalized_email

        encrypted_password = encrypt_secret(password)
        self._ensure_user_mailboxes_seeded(user_id=normalized_user_id)
        rows = self._list_user_mailboxes_rows(user_id=normalized_user_id, include_inactive=True)
        primary_row = next((row for row in rows if _to_bool(row.get("is_primary"), default=False)), None)
        email_row = next(
            (
                row
                for row in rows
                if _normalize_text(row.get("mailbox_email")).lower() == _normalize_text(normalized_email).lower()
            ),
            None,
        )
        target_row = primary_row or email_row
        target_id = _normalize_text((target_row or {}).get("id")) or self._generate_mailbox_id()
        next_sort_order = int((target_row or {}).get("sort_order") or 0)
        if target_row is None:
            next_sort_order = next_mailbox_sort_order(rows)
        self._mailbox_store.upsert_primary_stored_credentials(
            user_id=normalized_user_id,
            mailbox_id=target_id,
            label=_normalize_text(resolved_user.get("full_name") or resolved_user.get("email") or normalized_email),
            mailbox_email=normalized_email,
            mailbox_login=normalized_login,
            mailbox_password_enc=encrypted_password,
            sort_order=next_sort_order,
            update_existing=target_row is not None,
        )

        user_service.update_user(
            normalized_user_id,
            mailbox_email=normalized_email,
            mailbox_login=normalized_login,
            mailbox_password=password,
        )
        self.invalidate_user_cache(user_id=normalized_user_id)
        self.invalidate_mailbox_list_snapshots(user_id=normalized_user_id)
        updated_user = user_service.get_by_id(normalized_user_id) or resolved_user
        row = self._resolve_mailbox_row(user_id=normalized_user_id, mailbox_id=target_id, allow_inactive=True)
        return self._serialize_mailbox_entry(user=updated_user, mailbox_row=row, unread_count=0, selected=True)

    def _resolve_primary_mailbox_credentials(
        self,
        *,
        user: dict[str, Any],
        current_mailbox_id: str = "",
        require_password: bool,
    ) -> dict[str, Any]:
        try:
            return self._account_profile_resolver.resolve_primary_credentials(
                user=user,
                current_mailbox_id=current_mailbox_id,
                require_password=bool(require_password),
            )
        except MailAccountProfileError as exc:
            raise MailServiceError(str(exc), code=exc.code, status_code=exc.status_code) from exc

    def _build_mailbox_profile(
        self,
        *,
        user: dict[str, Any],
        mailbox_row: dict[str, Any],
        require_password: bool,
    ) -> dict[str, Any]:
        try:
            return self._account_profile_resolver.build_profile(
                user=user,
                mailbox_row=mailbox_row,
                require_password=require_password,
            )
        except MailAccountProfileError as exc:
            raise MailServiceError(str(exc), code=exc.code, status_code=exc.status_code) from exc

    def _get_mailbox_unread_count(self, *, user_id: int, mailbox_id: str) -> int:
        cached = self._cached_unread_count(user_id=int(user_id), mailbox_scope=_normalize_text(mailbox_id))
        if cached is not None:
            return int(cached)
        mail_context = self._resolve_account_context(
            user_id=int(user_id),
            mailbox_id=_normalize_text(mailbox_id),
            require_password=True,
        )
        count = self._get_unread_count_from_account(account=mail_context["account"])
        self._cache_set(
            user_id=int(user_id),
            bucket="unread_count",
            mailbox_scope=_normalize_text(mailbox_id),
            value=int(count),
        )
        return int(count)

    def _serialize_mailbox_entry(
        self,
        *,
        user: dict[str, Any],
        mailbox_row: dict[str, Any],
        unread_count: int = 0,
        unread_count_state: str = "deferred",
        selected: bool = False,
    ) -> dict[str, Any]:
        profile = self._build_mailbox_profile(
            user=user,
            mailbox_row=mailbox_row,
            require_password=False,
        )
        return serialize_mailbox_entry(
            user=user,
            mailbox_row=mailbox_row,
            profile=profile,
            signature_html=_normalize_signature_html(user.get("mail_signature_html")),
            unread_count=unread_count,
            unread_count_state=unread_count_state,
            selected=selected,
        )

    def list_user_mailboxes(
        self,
        *,
        user_id: int,
        include_inactive: bool = False,
        include_unread: bool = False,
        active_mailbox_id: str | None = None,
    ) -> list[dict[str, Any]]:
        user = user_service.get_by_id(int(user_id))
        if not user:
            raise MailServiceError("User not found")
        rows = self._list_user_mailboxes_rows(user_id=int(user_id), include_inactive=include_inactive)
        selected_row = None
        try:
            selected_row = self._resolve_mailbox_row(user_id=int(user_id), allow_inactive=include_inactive)
        except MailServiceError:
            selected_row = None
        selected_id = _normalize_text((selected_row or {}).get("id"))
        preferred_fresh_mailbox_id = _normalize_text(active_mailbox_id) or selected_id
        items: list[dict[str, Any]] = []
        deferred_count = 0
        for row in rows:
            row_id = _normalize_text(row.get("id"))
            unread_count = 0
            unread_count_state = "deferred"
            row_active = _to_bool(row.get("is_active"), default=True)
            if row_active and row_id:
                should_fetch_fresh = bool(include_unread) or row_id == preferred_fresh_mailbox_id
                if should_fetch_fresh:
                    try:
                        unread_count = self._get_mailbox_unread_count(user_id=int(user_id), mailbox_id=row_id)
                        unread_count_state = "fresh"
                    except Exception:
                        cached_unread = self._cached_unread_count(user_id=int(user_id), mailbox_scope=row_id)
                        if cached_unread is not None:
                            unread_count = int(cached_unread)
                            unread_count_state = "stale"
                        else:
                            unread_count_state = "deferred"
                else:
                    cached_unread = self._cached_unread_count(user_id=int(user_id), mailbox_scope=row_id)
                    if cached_unread is not None:
                        unread_count = int(cached_unread)
                        unread_count_state = "stale"
                    else:
                        deferred_count += 1
            items.append(
                self._serialize_mailbox_entry(
                    user=user,
                    mailbox_row=row,
                    unread_count=unread_count,
                    unread_count_state=unread_count_state,
                    selected=row_id == selected_id,
                )
            )
        self._set_request_metric("mailbox_unread_deferred", deferred_count)
        return items

    def verify_mailbox_credentials(
        self,
        *,
        mailbox_email: str,
        mailbox_login: str,
        mailbox_password: str,
    ) -> dict[str, Any]:
        email = _normalize_text(mailbox_email).lower()
        login = _normalize_text(mailbox_login).lower()
        password = _normalize_text(mailbox_password)
        if not email:
            raise MailServiceError("Mailbox email is required")
        if not login:
            raise MailServiceError("Mailbox login is required")
        if not password:
            raise MailServiceError("Mailbox password is required", code="MAIL_PASSWORD_REQUIRED", status_code=409)
        try:
            account = self._create_account(email=email, login=login, password=password, impersonate=False)
            self._probe_inbox_sample(account)
        except MailServiceError:
            raise
        except Exception as exc:
            raise MailServiceError(f"Failed to verify mailbox credentials: {exc}") from exc
        return {"mailbox_email": email, "effective_mailbox_login": login}

    def create_user_mailbox(
        self,
        *,
        user_id: int,
        label: str,
        mailbox_email: str,
        mailbox_login: str = "",
        mailbox_password: str = "",
        auth_mode: str = "stored_credentials",
        is_primary: bool = False,
        is_active: bool = True,
    ) -> dict[str, Any]:
        user = user_service.get_by_id(int(user_id))
        if not user:
            raise MailServiceError("User not found")
        normalized_auth_mode = self._normalize_mailbox_auth_mode(auth_mode)
        if normalized_auth_mode == "primary_credentials" and bool(is_primary):
            raise MailServiceError("Shared mailbox cannot be primary", status_code=409)
        normalized_email = _normalize_text(mailbox_email).lower()
        normalized_login = _normalize_text(mailbox_login).lower()
        password_for_verify = _normalize_text(mailbox_password)
        encrypted_password = ""
        if normalized_auth_mode == "primary_credentials":
            primary_credentials = self._resolve_primary_mailbox_credentials(
                user=user,
                current_mailbox_id="",
                require_password=True,
            )
            normalized_login = _normalize_text(primary_credentials.get("login")).lower()
            password_for_verify = _normalize_text(primary_credentials.get("password"))
        elif normalized_auth_mode == "primary_session":
            session_id = get_request_session_id()
            session_context = session_auth_context_service.get_session_context(
                session_id,
                user_id=int(user_id),
            )
            session_login = _normalize_text((session_context or {}).get("exchange_login")).lower()
            if session_login:
                normalized_login = session_login
            elif not normalized_login:
                username = _normalize_text((user or {}).get("username")).lower()
                normalized_login = normalize_exchange_login(username) if username else ""
            password_for_verify = session_auth_context_service.resolve_session_password(session_id, user_id=int(user_id))
            if not password_for_verify:
                raise MailServiceError(
                    "Mail access requires re-login",
                    code="MAIL_RELOGIN_REQUIRED",
                    status_code=409,
                )
        elif not normalized_login:
            normalized_login = normalized_email
        verified = self.verify_mailbox_credentials(
            mailbox_email=normalized_email,
            mailbox_login=normalized_login,
            mailbox_password=password_for_verify,
        )
        existing_rows = self._list_user_mailboxes_rows(user_id=int(user_id), include_inactive=True)
        normalized_email = _normalize_text(verified["mailbox_email"]).lower()
        normalized_login = _normalize_text(verified["effective_mailbox_login"]).lower()
        if has_duplicate_mailbox_email(existing_rows, mailbox_email=normalized_email):
            raise MailServiceError("Mailbox is already connected", status_code=409)
        row_id = self._generate_mailbox_id()
        next_is_primary = bool(is_primary) or len(existing_rows) == 0
        if normalized_auth_mode == "primary_credentials" and next_is_primary:
            raise MailServiceError("Shared mailbox cannot be primary", status_code=409)
        next_sort_order = next_mailbox_sort_order(existing_rows)
        if normalized_auth_mode == "stored_credentials":
            encrypted_password = encrypt_secret(password_for_verify)
        self._mailbox_store.insert_row(
            user_id=int(user_id),
            mailbox_id=row_id,
            label=_normalize_text(label) or normalized_email,
            mailbox_email=normalized_email,
            mailbox_login=normalized_login if normalized_auth_mode == "stored_credentials" else "",
            mailbox_password_enc=encrypted_password,
            auth_mode=normalized_auth_mode,
            is_primary=bool(next_is_primary),
            is_active=bool(is_active),
            sort_order=next_sort_order,
            selected=bool(next_is_primary),
            clear_existing_primary=bool(next_is_primary),
        )
        if next_is_primary:
            self._sync_primary_mailbox_to_legacy_user(user_id=int(user_id))
        self.invalidate_user_cache(user_id=int(user_id))
        self.invalidate_mailbox_list_snapshots(user_id=int(user_id))
        row = self._resolve_mailbox_row(user_id=int(user_id), mailbox_id=row_id, allow_inactive=True)
        return self._serialize_mailbox_entry(user=user, mailbox_row=row, unread_count=0, selected=next_is_primary)

    def update_user_mailbox(
        self,
        *,
        user_id: int,
        mailbox_id: str,
        label: str | object = _UNSET,
        mailbox_email: str | object = _UNSET,
        mailbox_login: str | object = _UNSET,
        mailbox_password: str | object = _UNSET,
        auth_mode: str | object = _UNSET,
        is_primary: bool | object = _UNSET,
        is_active: bool | object = _UNSET,
        selected: bool | object = _UNSET,
    ) -> dict[str, Any]:
        user = user_service.get_by_id(int(user_id))
        if not user:
            raise MailServiceError("User not found")
        current = self._resolve_mailbox_row(user_id=int(user_id), mailbox_id=mailbox_id, allow_inactive=True)
        next_auth_mode = self._normalize_mailbox_auth_mode(current.get("auth_mode"))
        if auth_mode is not _UNSET:
            next_auth_mode = self._normalize_mailbox_auth_mode(auth_mode, next_auth_mode)
        next_email = _normalize_text(current.get("mailbox_email")).lower()
        next_login = _normalize_text(current.get("mailbox_login")).lower()
        next_password_enc = _normalize_text(current.get("mailbox_password_enc"))
        next_label = _normalize_text(current.get("label")) or next_email
        next_is_active = _to_bool(current.get("is_active"), default=True)
        if label is not _UNSET:
            next_label = _normalize_text(label) or next_label
        if mailbox_email is not _UNSET:
            next_email = _normalize_text(mailbox_email).lower()
        if mailbox_login is not _UNSET and next_auth_mode == "stored_credentials":
            next_login = _normalize_text(mailbox_login).lower()
        next_password_raw = None
        if mailbox_password is not _UNSET and next_auth_mode == "stored_credentials":
            candidate = _normalize_text(mailbox_password)
            if candidate:
                next_password_raw = candidate
        if is_active is not _UNSET:
            next_is_active = bool(is_active)
        next_is_primary = _to_bool(current.get("is_primary"), default=False)
        if is_primary is not _UNSET and bool(is_primary):
            next_is_primary = True
        if next_auth_mode == "primary_credentials" and next_is_primary:
            raise MailServiceError("Shared mailbox cannot be primary", status_code=409)

        if next_auth_mode == "primary_credentials":
            next_login = ""
            next_password_enc = ""
            if next_is_active and (mailbox_email is not _UNSET or auth_mode is not _UNSET):
                primary_credentials = self._resolve_primary_mailbox_credentials(
                    user=user,
                    current_mailbox_id=_normalize_text(mailbox_id),
                    require_password=True,
                )
                self.verify_mailbox_credentials(
                    mailbox_email=next_email,
                    mailbox_login=_normalize_text(primary_credentials.get("login")).lower(),
                    mailbox_password=_normalize_text(primary_credentials.get("password")),
                )
        elif next_auth_mode == "primary_session":
            next_login = ""
            next_password_enc = ""
        elif next_auth_mode == "stored_credentials":
            verify_password = next_password_raw
            if verify_password is None and (
                mailbox_email is not _UNSET
                or mailbox_login is not _UNSET
                or auth_mode is not _UNSET
            ):
                try:
                    verify_password = decrypt_secret(next_password_enc)
                except Exception:
                    verify_password = ""
            if (
                mailbox_email is not _UNSET
                or mailbox_login is not _UNSET
                or auth_mode is not _UNSET
                or next_password_raw is not None
            ):
                self.verify_mailbox_credentials(
                    mailbox_email=next_email,
                    mailbox_login=next_login or next_email,
                    mailbox_password=verify_password or "",
                )
            if next_password_raw is not None:
                next_password_enc = encrypt_secret(next_password_raw)

        existing_rows = self._list_user_mailboxes_rows(user_id=int(user_id), include_inactive=True)
        if has_duplicate_mailbox_email(
            existing_rows,
            mailbox_email=next_email,
            exclude_mailbox_id=_normalize_text(mailbox_id),
        ):
            raise MailServiceError("Mailbox is already connected", status_code=409)

        if not next_is_active and next_is_primary:
            raise MailServiceError("Primary mailbox cannot be inactive", status_code=409)

        self._mailbox_store.update_row(
            user_id=int(user_id),
            mailbox_id=_normalize_text(mailbox_id),
            label=next_label or next_email,
            mailbox_email=next_email,
            mailbox_login=next_login or "",
            mailbox_password_enc=next_password_enc,
            auth_mode=next_auth_mode,
            is_primary=bool(next_is_primary),
            is_active=bool(next_is_active),
            selected=bool(selected is not _UNSET and bool(selected)),
            clear_existing_primary=bool(next_is_primary),
        )
        if next_is_primary:
            self._sync_primary_mailbox_to_legacy_user(user_id=int(user_id))
        self.invalidate_user_cache(user_id=int(user_id))
        self.invalidate_mailbox_list_snapshots(user_id=int(user_id))
        row = self._resolve_mailbox_row(user_id=int(user_id), mailbox_id=mailbox_id, allow_inactive=True)
        if selected is not _UNSET and bool(selected):
            self._touch_mailbox_selected(user_id=int(user_id), mailbox_id=_normalize_text(mailbox_id))
        unread_count = 0
        if next_is_active:
            try:
                unread_count = self._get_mailbox_unread_count(user_id=int(user_id), mailbox_id=_normalize_text(mailbox_id))
            except Exception:
                cached_unread = self._cached_unread_count(user_id=int(user_id), mailbox_scope=_normalize_text(mailbox_id))
                if cached_unread is not None:
                    unread_count = int(cached_unread)
        return self._serialize_mailbox_entry(
            user=user,
            mailbox_row=row,
            unread_count=unread_count,
            selected=bool(selected) if selected is not _UNSET else False,
        )

    def delete_user_mailbox(self, *, user_id: int, mailbox_id: str) -> dict[str, Any]:
        row = self._resolve_mailbox_row(user_id=int(user_id), mailbox_id=mailbox_id, allow_inactive=True)
        if _to_bool(row.get("is_primary"), default=False):
            raise MailServiceError("Primary mailbox cannot be deleted until another mailbox is primary", status_code=409)
        self._mailbox_store.delete_row(user_id=int(user_id), mailbox_id=_normalize_text(mailbox_id))
        self.invalidate_user_cache(user_id=int(user_id))
        self.invalidate_mailbox_list_snapshots(user_id=int(user_id))
        return {"ok": True, "mailbox_id": _normalize_text(mailbox_id)}

    def _maybe_cleanup_message_log(self) -> None:
        self._metadata_store.maybe_cleanup_message_log()

    def _cleanup_message_log(self) -> None:
        self._metadata_store.cleanup_message_log()

    @staticmethod
    def _encode_message_id(folder: str, exchange_id: str, mailbox_id: str | None = None) -> str:
        return encode_message_id(folder, exchange_id, mailbox_id)

    @staticmethod
    def _decode_message_ref(token: str) -> tuple[str, str, str]:
        try:
            return decode_message_ref(token)
        except MailReferenceError as exc:
            raise MailServiceError(str(exc)) from exc

    @staticmethod
    def _decode_message_id(token: str) -> tuple[str, str]:
        try:
            return decode_message_id(token)
        except MailReferenceError as exc:
            raise MailServiceError(str(exc)) from exc

    @staticmethod
    def _encode_folder_id(scope: str, exchange_id: str) -> str:
        return encode_folder_id(scope, exchange_id)

    @staticmethod
    def _decode_folder_id(token: str) -> tuple[str, str]:
        try:
            return decode_folder_id(token)
        except MailReferenceError as exc:
            raise MailServiceError(str(exc)) from exc

    @staticmethod
    def _encode_attachment_token(attachment_id: str, mailbox_id: str | None = None) -> str:
        return encode_attachment_token(attachment_id, mailbox_id)

    @staticmethod
    def _decode_attachment_ref(token: str) -> tuple[str, str]:
        try:
            return decode_attachment_ref(token)
        except MailReferenceError as exc:
            raise MailServiceError(str(exc)) from exc

    @staticmethod
    def _decode_attachment_token(token: str) -> str:
        try:
            return decode_attachment_token(token)
        except MailReferenceError as exc:
            raise MailServiceError(str(exc)) from exc

    @staticmethod
    def _resolve_mailbox_scope(*scopes: str | None) -> str:
        return resolve_mailbox_scope(*scopes)

    @staticmethod
    def _make_scoped_storage_key(*, mailbox_id: str | None = None, value: str) -> str:
        return make_scoped_storage_key(mailbox_id=mailbox_id, value=value)

    @staticmethod
    def _split_scoped_storage_key(value: str) -> tuple[str, str]:
        return split_scoped_storage_key(value)

    def _resolve_mailbox_id_from_message(self, *, mailbox_id: str | None = None, message_id: str | None = None) -> str:
        normalized_mailbox_id = _normalize_text(mailbox_id)
        if normalized_mailbox_id:
            return normalized_mailbox_id
        token = _normalize_text(message_id)
        if not token:
            return ""
        try:
            _folder, _exchange_id, encoded_mailbox_id = self._decode_message_ref(token)
        except Exception:
            return ""
        return _normalize_text(encoded_mailbox_id)

    def _resolve_mailbox_id_from_attachment(self, *, mailbox_id: str | None = None, attachment_ref: str | None = None) -> str:
        normalized_mailbox_id = _normalize_text(mailbox_id)
        if normalized_mailbox_id:
            return normalized_mailbox_id
        token = _normalize_text(attachment_ref)
        if not (
            token.startswith(self._ATTACHMENT_TOKEN_PREFIX)
            or token.startswith(self._ATTACHMENT_TOKEN_PREFIX_LEGACY)
        ):
            return ""
        try:
            encoded_mailbox_id, _attachment_id = self._decode_attachment_ref(token)
        except Exception:
            return ""
        return _normalize_text(encoded_mailbox_id)

    def _resolve_outbound_mailbox_id(
        self,
        *,
        mailbox_id: str | None = None,
        draft_id: str | None = None,
        reply_to_message_id: str | None = None,
        forward_message_id: str | None = None,
    ) -> str:
        return resolve_outbound_mailbox_id(
            mailbox_id=mailbox_id,
            draft_id=draft_id,
            reply_to_message_id=reply_to_message_id,
            forward_message_id=forward_message_id,
            mailbox_id_from_message=lambda value: self._resolve_mailbox_id_from_message(message_id=value),
            mailbox_scope_resolver=self._resolve_mailbox_scope,
        )

    def resolve_attachment_id(self, token_or_id: str) -> str:
        value = _normalize_text(token_or_id)
        if not value:
            raise MailServiceError("Attachment id is required")
        if value.startswith(self._ATTACHMENT_TOKEN_PREFIX) or value.startswith(self._ATTACHMENT_TOKEN_PREFIX_LEGACY):
            return self._decode_attachment_token(value)
        # Backward-compatible fallback for legacy clients sending raw exchangelib attachment id.
        return value

    @staticmethod
    def _normalize_attachment_id_candidate(value: Any) -> str:
        return normalize_attachment_id_candidate(value)

    @staticmethod
    def _extract_attachment_id_from_repr(value: Any) -> str:
        return extract_attachment_id_from_repr(value)

    @classmethod
    def _extract_attachment_raw_id(cls, attachment: Any) -> str:
        return extract_attachment_raw_id(attachment)

    @staticmethod
    def _normalize_attachment_content_id(value: Any) -> str:
        return normalize_attachment_content_id(value)

    @staticmethod
    def _build_inline_attachment_src(*, message_id: str, attachment_ref: str) -> str | None:
        return build_inline_attachment_src(message_id=message_id, attachment_ref=attachment_ref)

    @staticmethod
    def _mail_auth_mode_for_user(user: dict | None) -> str:
        return mail_auth_mode_for_user(user)

    def _build_effective_mailbox_email(self, user: dict | None) -> str:
        return build_effective_mailbox_email(
            user,
            ldap_email_builder=build_default_ldap_mailbox_email,
        )

    def _build_effective_mailbox_login(self, user: dict | None) -> str:
        session_context = None
        if mail_auth_mode_for_user(user) == "ad_auto":
            session_id = get_request_session_id()
            session_context = session_auth_context_service.get_session_context(
                session_id,
                user_id=int((user or {}).get("id") or 0),
            )
        return build_effective_mailbox_login(
            user,
            session_context=session_context,
            exchange_login_normalizer=normalize_exchange_login,
        )

    @classmethod
    def classify_mail_error_code(cls, value: Any) -> str | None:
        message = _normalize_text(value).strip().lower()
        if not message:
            return None
        if message in cls._PASSWORD_REQUIRED_MESSAGES:
            return "MAIL_PASSWORD_REQUIRED"
        if any(marker in message for marker in cls._AUTH_FAILURE_MARKERS):
            return "MAIL_AUTH_INVALID"
        return None

    def mailbox_credential_fingerprint(self, *, user_id: int, mailbox_id: str) -> str:
        """Opaque digest that changes whenever the mailbox's saved credentials change.

        Lets a background poller notice that a rejected password was updated and
        stop treating the mailbox as suspended. Returns "" for an unknown mailbox.
        """
        normalized_id = _normalize_text(mailbox_id)
        rows = self._list_user_mailboxes_rows(user_id=int(user_id), include_inactive=True)
        row = next((item for item in rows if _normalize_text(item.get("id")) == normalized_id), None)
        if not row:
            return ""
        auth_mode = _normalize_text(row.get("auth_mode"))
        parts = [auth_mode, _normalize_text(row.get("mailbox_login")), _normalize_text(row.get("mailbox_password_enc"))]
        if auth_mode == "primary_credentials":
            primary = primary_mailbox_row(rows, allow_inactive=True) or {}
            parts += [
                _normalize_text(primary.get("mailbox_login")),
                _normalize_text(primary.get("mailbox_password_enc")),
            ]
        return hashlib.sha256("\x1f".join(parts).encode("utf-8")).hexdigest()[:32]

    def invalidate_saved_password(self, *, user_id: int, mailbox_id: str | None = None) -> None:
        normalized_mailbox_id = _normalize_text(mailbox_id)
        try:
            self._mailbox_store.clear_saved_password(user_id=int(user_id), mailbox_id=normalized_mailbox_id)
        except Exception:
            logger.warning(
                "Failed to clear saved mailbox password for user_id=%s mailbox_id=%s",
                int(user_id),
                normalized_mailbox_id,
                exc_info=True,
            )
        try:
            user_service.update_user(int(user_id), mailbox_password="")
        except Exception:
            logger.warning("Failed to clear saved mail password for user_id=%s", int(user_id), exc_info=True)

    def _sync_session_password_after_credentials_save(
        self,
        *,
        user: dict[str, Any],
        mailbox_login: str,
        mailbox_password: str,
    ) -> None:
        """Refresh encrypted session password after user updates AD/Exchange password on /mail."""
        if _normalize_text((user or {}).get("auth_source")).lower() != "ldap":
            return
        password = _normalize_text(mailbox_password)
        if not password:
            return
        session_id = get_request_session_id()
        if not session_id:
            return
        user_id = int((user or {}).get("id") or 0)
        if user_id <= 0:
            return
        try:
            from backend.services.session_service import session_service

            session = session_service.get_session(session_id) or {}
            expires_at = _normalize_text(session.get("expires_at"))
            if not expires_at:
                existing = session_auth_context_service.get_session_context(session_id, user_id=user_id) or {}
                expires_at = _normalize_text(existing.get("expires_at"))
            if not expires_at:
                return
            login = _normalize_text(mailbox_login) or normalize_exchange_login(
                _normalize_text((user or {}).get("username"))
            )
            session_auth_context_service.store_session_context(
                session_id=session_id,
                user_id=user_id,
                auth_source="ldap",
                exchange_login=login,
                password=password,
                expires_at=expires_at,
            )
        except Exception:
            logger.warning(
                "Failed to sync mail session password after credentials save: user_id=%s",
                user_id,
                exc_info=True,
            )

    def _resolve_user_mail_profile(
        self,
        user_id: int,
        *,
        mailbox_id: str | None = None,
        require_password: bool,
    ) -> dict[str, Any]:
        user = user_service.get_by_id(int(user_id))
        if not user:
            raise MailServiceError("User not found")
        mailbox_row = self._resolve_mailbox_row(
            user_id=int(user_id),
            mailbox_id=mailbox_id,
            allow_inactive=False,
            fallback_to_primary_on_missing=True,
        )
        return self._build_mailbox_profile(
            user=user,
            mailbox_row=mailbox_row,
            require_password=bool(require_password),
        )

    @contextmanager
    def _exchange_protocol_context(self):
        signature, adapter_cls = self._resolve_exchange_http_adapter()
        if signature == ("no_verify",):
            self._suppress_insecure_request_warning()
        if adapter_cls is None:
            yield
            return
        try:
            from exchangelib.protocol import BaseProtocol
        except Exception:
            # If exchangelib is unavailable, downstream connection call will fail with explicit error.
            yield
            return
        old_adapter = BaseProtocol.HTTP_ADAPTER_CLS
        BaseProtocol.HTTP_ADAPTER_CLS = adapter_cls
        try:
            yield
        finally:
            BaseProtocol.HTTP_ADAPTER_CLS = old_adapter

    def _create_account(self, *, email: str, login: str, password: str, impersonate: bool | None = None):
        from backend.services.mail_observability import record_mail_create_account_ms

        if impersonate is None:
            impersonate = self.mail_impersonation_active
        if impersonate:
            login = self.mail_impersonation_user
            password = self.mail_impersonation_password

        self._configure_exchange_http_adapter_for_runtime()
        started_at = time.perf_counter()
        try:
            return create_exchange_account(
                email=email,
                login=login,
                password=password,
                ews_url=self.exchange_ews_url,
                exchange_host=self.exchange_host,
                protocol_context=self._exchange_protocol_context(),
                impersonate=impersonate,
            )
        except ExchangeTransportError as exc:
            raise MailServiceError(str(exc)) from exc
        finally:
            record_mail_create_account_ms((time.perf_counter() - started_at) * 1000.0)

    @staticmethod
    def _safe_folder_attr(target, attr_name: str):
        try:
            return getattr(target, attr_name, None)
        except Exception:
            return None

    def _standard_folders(self, account) -> dict[str, Any]:
        mapping = {
            "inbox": self._safe_folder_attr(account, "inbox"),
            "sent": self._safe_folder_attr(account, "sent"),
            "drafts": self._safe_folder_attr(account, "drafts"),
            "trash": self._safe_folder_attr(account, "trash"),
            "junk": self._safe_folder_attr(account, "junk"),
        }
        archive_inbox = self._safe_folder_attr(account, "archive_inbox")
        if archive_inbox is not None:
            mapping["archive"] = archive_inbox
        return {key: value for key, value in mapping.items() if value is not None}

    @staticmethod
    def _standard_folder_attr_name(alias: str) -> str:
        return "archive_inbox" if alias == "archive" else alias

    def _resolve_standard_folder(self, account, alias: str):
        attr_name = self._standard_folder_attr_name(alias)
        last_error: Exception | None = None
        for attempt in range(2):
            if attempt:
                try:
                    delattr(account, attr_name)
                except Exception:
                    pass
            try:
                folder_obj = getattr(account, attr_name, None)
            except Exception as exc:
                last_error = exc
                continue
            if folder_obj is not None:
                return folder_obj
            break

        if last_error is not None:
            auth_code = self.classify_mail_error_code(last_error)
            if auth_code == "MAIL_AUTH_INVALID":
                logger.warning(
                    "Exchange folder resolution auth failure: alias=%s error=%s",
                    alias,
                    last_error,
                )
                raise MailServiceError(
                    str(last_error),
                    code="MAIL_AUTH_INVALID",
                    status_code=409,
                ) from last_error
            logger.warning(
                "Temporary Exchange folder resolution failure: alias=%s error=%s",
                alias,
                last_error,
            )
            raise MailServiceError(
                f"Почтовая папка {alias} временно недоступна из-за ошибки Exchange. Повторите попытку.",
                code="MAIL_FOLDER_TEMPORARILY_UNAVAILABLE",
                status_code=503,
            ) from last_error
        return None

    def _list_favorite_folder_ids(self, *, user_id: int, mailbox_id: str | None = None) -> set[str]:
        return self._metadata_store.list_favorite_folder_ids(user_id=int(user_id), mailbox_id=mailbox_id)

    def _list_visible_custom_folder_ids(self, *, user_id: int, mailbox_id: str | None = None) -> set[str]:
        return self._metadata_store.list_visible_custom_folder_ids(user_id=int(user_id), mailbox_id=mailbox_id)

    def _set_custom_folder_visible(self, *, user_id: int, mailbox_id: str | None = None, folder_id: str, visible: bool) -> None:
        self._metadata_store.set_custom_folder_visible(
            user_id=int(user_id),
            mailbox_id=mailbox_id,
            folder_id=folder_id,
            visible=bool(visible),
        )

    def _purge_custom_folder_visibility(self, *, user_id: int, folder_ids: set[str]) -> None:
        self._metadata_store.purge_custom_folder_visibility(user_id=int(user_id), folder_ids=folder_ids)

    def set_folder_favorite(self, *, user_id: int, mailbox_id: str | None = None, folder_id: str, favorite: bool) -> dict[str, Any]:
        try:
            result = self._metadata_store.set_folder_favorite(
                user_id=int(user_id),
                mailbox_id=mailbox_id,
                folder_id=folder_id,
                favorite=bool(favorite),
            )
        except ValueError as exc:
            raise MailServiceError(str(exc)) from exc
        self.invalidate_user_cache(user_id=int(user_id), prefixes=("folder_tree", "bootstrap"))
        return result

    def _get_preferences_row(self, *, user_id: int) -> dict[str, Any]:
        return self._metadata_store.get_preferences_row(user_id=int(user_id))

    def get_preferences(self, *, user_id: int) -> dict[str, Any]:
        row = self._get_preferences_row(user_id=int(user_id))
        return {
            "user_id": int(user_id),
            "preferences": row["prefs"],
            "updated_at": row["updated_at"],
        }

    def update_preferences(self, *, user_id: int, payload: dict[str, Any]) -> dict[str, Any]:
        result = self._metadata_store.update_preferences(user_id=int(user_id), payload=payload)
        self.invalidate_user_cache(user_id=int(user_id), prefixes=("bootstrap",))
        return result

    def _folder_scope_for_alias(self, alias: str) -> str:
        return str((self._STANDARD_FOLDERS.get(alias) or {}).get("scope") or "mailbox")

    def _folder_id_from_object(self, account, folder_obj, *, scope_hint: str = "mailbox") -> str:
        exchange_id = _normalize_text(getattr(folder_obj, "id", None))
        standard = self._standard_folders(account)
        for alias, standard_folder in standard.items():
            if _normalize_text(getattr(standard_folder, "id", None)) == exchange_id and exchange_id:
                return alias
        if not exchange_id:
            return ""
        return self._encode_folder_id(scope_hint, exchange_id)

    def _walk_folder_targets(
        self, account, *, unavailable: dict[str, Exception] | None = None,
    ) -> list[tuple[Any, str, str]]:
        standard = self._standard_folders(account)
        visited: set[str] = set()
        result: list[tuple[Any, str, str]] = []

        def add_folder(folder_obj, folder_key: str, scope_key: str) -> None:
            exchange_id = _normalize_text(getattr(folder_obj, "id", None))
            if exchange_id and exchange_id in visited:
                return
            if exchange_id:
                visited.add(exchange_id)
            result.append((folder_obj, folder_key, scope_key))

        for alias, folder_obj in standard.items():
            add_folder(folder_obj, alias, self._folder_scope_for_alias(alias))

        for scope_key, root_attr in (("mailbox", "msg_folder_root"), ("archive", "archive_msg_folder_root")):
            root_found = False
            try:
                root_folder = getattr(account, root_attr, None)
                if root_folder is None:
                    continue
                root_found = True
                root_exchange_id = _normalize_text(getattr(root_folder, "id", None))
                for folder_obj in root_folder.walk():
                    exchange_id = _normalize_text(getattr(folder_obj, "id", None))
                    if not exchange_id or exchange_id == root_exchange_id:
                        continue
                    add_folder(folder_obj, self._encode_folder_id(scope_key, exchange_id), scope_key)
            except Exception as exc:
                # An optional archive can be absent; a failed walk of an existing one is incomplete.
                if scope_key == "archive" and not root_found and type(exc).__name__ == "ErrorFolderNotFound":
                    continue
                if unavailable is not None:
                    unavailable[scope_key] = exc
                logger.warning("mail.folder_discovery incomplete scope=%s error_type=%s", scope_key, type(exc).__name__)
        return result

    @staticmethod
    def _is_mail_folder_visible_in_tree(folder_obj) -> bool:
        # Store-internal containers reject even unfiltered FindItem ("Non-system
        # logon cannot access System folder") and hold no user mail.
        if type(folder_obj).__name__ in ("System",):
            return False
        folder_class = _normalize_text(getattr(folder_obj, "folder_class", None))
        if not folder_class:
            return True
        non_mail_prefixes = (
            "IPF.Contact",
            "IPF.Appointment",
            "IPF.Journal",
            "IPF.StickyNote",
            "IPF.Task",
            "IPF.Configuration",
            "IPF.Files",
        )
        if folder_class == "IPF":
            return False
        return not any(folder_class.startswith(prefix) for prefix in non_mail_prefixes)

    def _resolve_folder(self, account, folder: str):
        key = _normalize_text(folder, "inbox")
        if is_item_scoped_folder(key):
            raise MailServiceError(f"Folder is not available: {ITEM_SCOPED_FOLDER}")
        normalized = key.lower()
        aliases = {
            "inbox": "inbox",
            "sent": "sent",
            "sentitems": "sent",
            "drafts": "drafts",
            "trash": "trash",
            "deleted": "trash",
            "junk": "junk",
            "spam": "junk",
            "archive": "archive",
        }
        alias = aliases.get(normalized)
        if alias:
            folder_obj = self._resolve_standard_folder(account, alias)
            if folder_obj is not None:
                return folder_obj, alias
            raise MailServiceError(f"Folder is not available: {alias}")

        scope_key, exchange_id = self._decode_folder_id(key)
        root_attr = "archive_msg_folder_root" if scope_key == "archive" else "msg_folder_root"
        root_folder = self._safe_folder_attr(account, root_attr)
        if root_folder is None:
            raise MailServiceError(f"Folder root is not available: {scope_key}")
        try:
            for folder_obj in root_folder.walk():
                if _normalize_text(getattr(folder_obj, "id", None)) == exchange_id:
                    return folder_obj, key
        except Exception as exc:
            raise MailServiceError(f"Failed to resolve folder: {exc}") from exc
        raise MailServiceError(f"Folder not found: {exchange_id}")

    def _fetch_item_by_exchange_id(
        self,
        account,
        exchange_id: str,
        *,
        only_fields: tuple[str, ...] | None = None,
    ):
        normalized_exchange_id = _normalize_text(exchange_id)
        if not normalized_exchange_id:
            raise MailServiceError("Message not found: ")
        try:
            fetched = list(
                account.fetch(
                    ids=[(normalized_exchange_id, None)],
                    only_fields=list(only_fields) if only_fields else None,
                )
            )
        except Exception as exc:
            raise MailServiceError(f"Message not found: {normalized_exchange_id}") from exc
        if not fetched:
            raise MailServiceError(f"Message not found: {normalized_exchange_id}")
        item = fetched[0]
        if isinstance(item, Exception) or not _normalize_text(getattr(item, "id", None)):
            raise MailServiceError(f"Message not found: {normalized_exchange_id}")
        return item

    def _folder_key_from_item(self, account, item) -> str:
        folder_obj = getattr(item, "folder", None)
        if folder_obj is not None and _normalize_text(getattr(folder_obj, "id", None)):
            folder_key = self._folder_id_from_object(account, folder_obj)
            if folder_key:
                return folder_key
        parent = getattr(item, "parent_folder_id", None)
        parent_exchange_id = _normalize_text(getattr(parent, "id", None) or parent)
        if not parent_exchange_id:
            return "inbox"
        standard = self._standard_folders(account)
        for alias, standard_folder in standard.items():
            if _normalize_text(getattr(standard_folder, "id", None)) == parent_exchange_id:
                return alias
        return self._encode_folder_id("mailbox", parent_exchange_id)

    def _locate_message_item(
        self,
        account,
        *,
        folder_key: str,
        exchange_id: str,
        only_fields: tuple[str, ...] | None = None,
    ) -> tuple[Any, str, Any]:
        if is_item_scoped_folder(folder_key):
            fetch_fields = only_fields
            if only_fields and "parent_folder_id" not in only_fields:
                fetch_fields = (*only_fields, "parent_folder_id")
            try:
                item = self._fetch_item_by_exchange_id(account, exchange_id, only_fields=fetch_fields)
            except MailServiceError:
                if not only_fields:
                    raise
                item = self._fetch_item_by_exchange_id(account, exchange_id, only_fields=None)
            resolved_folder_key = self._folder_key_from_item(account, item)
            return getattr(item, "folder", None), resolved_folder_key, item
        folder_obj, resolved_folder_key = self._resolve_folder(account, folder_key)
        item = None
        if only_fields:
            try:
                item = folder_obj.all().only(*only_fields).get(id=exchange_id)
            except Exception:
                item = None
        if item is None:
            try:
                queryset = folder_obj.all()
            except Exception:
                queryset = folder_obj
            try:
                item = queryset.get(id=exchange_id)
            except Exception as exc:
                raise MailServiceError(f"Message not found: {exchange_id}") from exc
        return folder_obj, resolved_folder_key, item

    def _search_target_folders(self, account, *, folder: str, folder_scope: str = "current") -> list[tuple[Any, str]]:
        if _normalize_text(folder_scope, "current").lower() != "all":
            folder_obj, folder_key = self._resolve_folder(account, folder)
            return [(folder_obj, folder_key)]
        return [
            (folder_obj, folder_key)
            for folder_obj, folder_key, _ in self._walk_folder_targets(account)
            if self._is_mail_folder_visible_in_tree(folder_obj)
        ]

    def _listing_search_target_folders(
        self, account, *, folder: str = "inbox", folder_scope: str = "current",
    ) -> list[tuple[Any, str]]:
        if _normalize_text(folder_scope, "current").lower() != "all":
            return self._search_target_folders(account, folder=folder, folder_scope=folder_scope)
        unavailable: dict[str, Exception] = {}
        targets = [
            (obj, key)
            for obj, key, _ in self._walk_folder_targets(account, unavailable=unavailable)
            if self._is_mail_folder_visible_in_tree(obj)
        ]
        targets.extend((error, f"hierarchy:{scope}") for scope, error in unavailable.items())
        return targets

    def _custom_folder_root(self, account, scope_key: str):
        normalized_scope = _normalize_text(scope_key, "mailbox").lower()
        if normalized_scope == "archive":
            archive_inbox = self._safe_folder_attr(account, "archive_inbox")
            archive_parent = self._safe_folder_attr(archive_inbox, "parent") if archive_inbox is not None else None
            if archive_parent is not None:
                return archive_parent
            return self._safe_folder_attr(account, "archive_msg_folder_root")
        inbox = self._safe_folder_attr(account, "inbox")
        inbox_parent = self._safe_folder_attr(inbox, "parent") if inbox is not None else None
        if inbox_parent is not None:
            return inbox_parent
        return self._safe_folder_attr(account, "msg_folder_root")

    def _find_existing_child_folder(self, parent_folder, folder_name: str):
        target_name = _normalize_text(folder_name).lower()
        parent_exchange_id = _normalize_text(getattr(parent_folder, "id", None))
        if not target_name or not parent_exchange_id:
            return None
        try:
            for folder_obj in parent_folder.walk():
                exchange_id = _normalize_text(getattr(folder_obj, "id", None))
                if not exchange_id:
                    continue
                current_parent_id = _normalize_text(getattr(getattr(folder_obj, "parent", None), "id", None))
                if current_parent_id != parent_exchange_id:
                    continue
                if _normalize_text(getattr(folder_obj, "name", None)).lower() == target_name:
                    return folder_obj
        except Exception:
            return None
        return None

    @staticmethod
    def _serialize_person(value: Any) -> dict[str, str | None]:
        return serialize_person(value)

    @staticmethod
    def _person_lookup_key(person: dict[str, Any] | None) -> str:
        return person_lookup_key(person)

    @classmethod
    def _item_sender_person(cls, item) -> dict[str, str | None]:
        return item_sender_person(item)

    @classmethod
    def _item_sender(cls, item) -> str:
        return item_sender(item)

    @classmethod
    def _item_recipient_people(cls, item, attrs: tuple[str, ...] = ("to_recipients", "cc_recipients")) -> list[dict[str, str | None]]:
        return item_recipient_people(item, attrs=attrs)

    @classmethod
    def _item_recipients(cls, item) -> list[str]:
        return item_recipients(item)

    @classmethod
    def _item_bcc_recipient_people(cls, item) -> list[dict[str, str | None]]:
        return item_bcc_recipient_people(item)

    @classmethod
    def _item_bcc_recipients(cls, item) -> list[str]:
        return item_bcc_recipients(item)

    @staticmethod
    def _item_message_id(item) -> str:
        return item_message_id(item)

    @staticmethod
    def _normalize_subject_for_conversation(subject: Any) -> str:
        return normalize_subject_for_conversation(subject)

    def _item_conversation_key(self, item) -> str:
        return item_conversation_key(item)

    @staticmethod
    def _item_importance(item) -> str:
        return item_importance(item)

    @staticmethod
    def _message_sort_attr(folder_key: str) -> str:
        return "-datetime_created" if folder_key == "drafts" else "-datetime_received"

    def _folder_queryset(
        self,
        folder_obj,
        folder_key: str,
        *,
        preview_only: bool = False,
        scan_only: bool = False,
    ):
        queryset = folder_obj.all().order_by(self._message_sort_attr(folder_key))
        if scan_only:
            try:
                return queryset.only(
                    "subject",
                    "datetime_received",
                    "datetime_created",
                    "is_read",
                    "conversation_id",
                )
            except Exception:
                return queryset
        if not preview_only:
            return queryset
        try:
            return queryset.only(
                "subject",
                "text_body",
                "datetime_received",
                "datetime_created",
                "is_read",
                "sender",
                "author",
                "to_recipients",
                "cc_recipients",
                "categories",
                "importance",
                "has_attachments",
                "attachments",
                "conversation_id",
            )
        except Exception:
            return queryset

    _MULTI_FOLDER_PREVIEW_FIELDS = (
        "subject",
        "text_body",
        "datetime_received",
        "datetime_created",
        "is_read",
        "sender",
        "author",
        "to_recipients",
        "cc_recipients",
        "categories",
        "importance",
        "has_attachments",
        "attachments",
        "conversation_id",
        "parent_folder_id",
    )

    def _multi_folder_queryset(
        self,
        account,
        folder_objs,
        restriction,
        *,
        preview_only: bool = True,
        unread_only: bool = False,
    ):
        try:
            from exchangelib import FolderCollection
        except Exception as exc:
            raise MailServiceError("exchangelib package is not installed") from exc
        queryset = (
            FolderCollection(account=account, folders=list(folder_objs))
            .all()
            .depth("Shallow")
            .order_by("-datetime_received")
        )
        if restriction is not None:
            queryset = queryset.filter(restriction)
        if unread_only:
            queryset = queryset.filter(is_read=False)
        if preview_only:
            try:
                queryset = queryset.only(*self._MULTI_FOLDER_PREVIEW_FIELDS)
            except Exception:
                pass
        return queryset

    def _probe_inbox_sample(self, account) -> list[Any]:
        inbox = self._safe_folder_attr(account, "inbox")
        if inbox is None:
            raise MailServiceError("Inbox is not available")
        queryset = self._folder_queryset(inbox, "inbox", scan_only=True)
        return list(queryset[:1])

    def _hydrate_conversation_items(self, *, account, items_raw: list[tuple[Any, str]]) -> list[tuple[Any, str]]:
        ids: list[tuple[str, None]] = []
        folder_by_id: dict[str, str] = {}
        for item, folder_key in items_raw:
            exchange_id = _normalize_text(getattr(item, "id", None))
            if not exchange_id or exchange_id in folder_by_id:
                continue
            ids.append((exchange_id, None))
            folder_by_id[exchange_id] = folder_key
        if not ids:
            return items_raw
        try:
            fetched = list(
                account.fetch(
                    ids=ids,
                    only_fields=list(self._MESSAGE_DETAIL_FIELDS),
                )
            )
        except Exception as exc:
            raise MailServiceError(
                "Не удалось загрузить содержимое цепочки. Попробуйте открыть её ещё раз.",
                code="MAIL_CONVERSATION_UNAVAILABLE",
                status_code=503,
            ) from exc
        hydrated_by_id: dict[str, Any] = {}
        for item in fetched:
            if isinstance(item, Exception):
                continue
            exchange_id = _normalize_text(getattr(item, "id", None))
            if exchange_id:
                hydrated_by_id[exchange_id] = item
        if not all(exchange_id in hydrated_by_id for exchange_id, _ in ids):
            raise MailServiceError(
                "Не удалось загрузить содержимое цепочки. Попробуйте открыть её ещё раз.",
                code="MAIL_CONVERSATION_UNAVAILABLE",
                status_code=503,
            )
        return [
            (
                hydrated_by_id.get(_normalize_text(getattr(item, "id", None))) or item,
                folder_key,
            )
            for item, folder_key in items_raw
        ]

    def _build_quote_html(self, item) -> str:
        return self._message_serializer.build_quote_html(item)

    def _should_embed_inline_attachment(self, attachment) -> bool:
        return self._message_serializer.should_embed_inline_attachment(attachment)

    def _prefetch_inline_attachment_content(self, *, item, account) -> None:
        try:
            from exchangelib.attachments import FileAttachment
        except Exception:
            return
        candidates = []
        for attachment in (getattr(item, "attachments", None) or []):
            if not isinstance(attachment, FileAttachment):
                continue
            if not self._should_embed_inline_attachment(attachment):
                continue
            try:
                content = attachment.content
            except Exception:
                content = b""
            if content:
                continue
            candidates.append(attachment)
        if not candidates:
            return
        try:
            account.protocol.get_attachments(candidates)
        except Exception:
            return

    def _build_inline_attachment_data_url(self, attachment) -> str | None:
        return self._message_serializer.build_inline_attachment_data_url(attachment)

    def build_compose_context(
        self,
        item,
        mailbox_email: str,
        mailbox_id: str | None = None,
        folder_key: str = "",
    ) -> dict[str, Any]:
        return self._message_serializer.build_compose_context(item, mailbox_email, mailbox_id, folder_key)

    def _serialize_message_detail(
        self,
        *,
        item,
        folder_key: str,
        mailbox_id: str | None = None,
        mailbox_email: str,
        restore_hint_folder: str | None = None,
        draft_context: dict[str, Any] | None = None,
        include_inline_data_urls: bool = False,
        inline_embed_budget: int | None = None,
    ) -> dict[str, Any]:
        return self._message_serializer.serialize_message_detail(
            item=item,
            folder_key=folder_key,
            mailbox_id=mailbox_id,
            mailbox_email=mailbox_email,
            restore_hint_folder=restore_hint_folder,
            draft_context=draft_context,
            include_inline_data_urls=include_inline_data_urls,
            inline_embed_budget=inline_embed_budget,
        )

    def _set_restore_hint(
        self,
        *,
        user_id: int,
        mailbox_id: str | None = None,
        trash_exchange_id: str,
        restore_folder: str,
        source_exchange_id: str | None = None,
    ) -> None:
        self._metadata_store.set_restore_hint(
            user_id=int(user_id),
            mailbox_id=mailbox_id,
            trash_exchange_id=trash_exchange_id,
            restore_folder=restore_folder,
            source_exchange_id=source_exchange_id,
        )

    def _get_restore_hint(self, *, user_id: int, mailbox_id: str | None = None, trash_exchange_id: str) -> dict[str, Any] | None:
        return self._metadata_store.get_restore_hint(
            user_id=int(user_id),
            mailbox_id=mailbox_id,
            trash_exchange_id=trash_exchange_id,
        )

    def _delete_restore_hint(self, *, user_id: int, mailbox_id: str | None = None, trash_exchange_id: str) -> None:
        self._metadata_store.delete_restore_hint(
            user_id=int(user_id),
            mailbox_id=mailbox_id,
            trash_exchange_id=trash_exchange_id,
        )

    def _save_draft_context(
        self,
        *,
        user_id: int,
        mailbox_id: str | None = None,
        draft_exchange_id: str,
        compose_mode: str,
        reply_to_message_id: str | None = None,
        forward_message_id: str | None = None,
        compose_mailbox_id: str | None = None,
        forward_attachment_refs: list[str] | None = None,
    ) -> None:
        self._metadata_store.save_draft_context(
            user_id=int(user_id),
            mailbox_id=mailbox_id,
            draft_exchange_id=draft_exchange_id,
            compose_mode=compose_mode,
            reply_to_message_id=reply_to_message_id,
            forward_message_id=forward_message_id,
            compose_mailbox_id=compose_mailbox_id,
            forward_attachment_refs=forward_attachment_refs,
        )

    def _get_draft_context(self, *, user_id: int, mailbox_id: str | None = None, draft_exchange_id: str) -> dict[str, Any] | None:
        return self._metadata_store.get_draft_context(
            user_id=int(user_id),
            mailbox_id=mailbox_id,
            draft_exchange_id=draft_exchange_id,
        )

    def _delete_draft_context(self, *, mailbox_id: str | None = None, draft_exchange_id: str) -> None:
        self._metadata_store.delete_draft_context(
            mailbox_id=mailbox_id,
            draft_exchange_id=draft_exchange_id,
        )

    def _serialize_message_preview(self, item, folder_key: str) -> dict[str, Any]:
        return self._serialize_message_preview_for_mailbox(item=item, folder_key=folder_key, mailbox_id="")

    def _serialize_message_preview_for_mailbox(
        self,
        *,
        item,
        folder_key: str,
        mailbox_id: str | None = None,
        mailbox_email: str = "",
    ) -> dict[str, Any]:
        return self._message_serializer.serialize_message_preview(
            item=item,
            folder_key=folder_key,
            mailbox_id=mailbox_id,
            mailbox_email=_normalize_text(mailbox_email),
        )

    def _message_matches_filters(
        self,
        item,
        *,
        query_text: str = "",
        has_attachments: bool = False,
        date_from: date | None = None,
        date_to: date | None = None,
        from_filter: str = "",
        to_filter: str = "",
        subject_filter: str = "",
        body_filter: str = "",
        importance_filter: str = "",
    ) -> bool:
        # Sender/recipient serialization includes avatar resolution. Compute it
        # once per scanned item and derive every filter haystack from the same
        # person objects; the filtered values remain identical.
        sender_person = self._item_sender_person(item)
        recipient_people = self._item_recipient_people(item)
        sender_email = _normalize_text(sender_person.get("email")).lower()
        recipient_emails = [
            _normalize_text(person.get("email")).lower()
            for person in recipient_people
            if _normalize_text(person.get("email"))
        ]
        return message_matches_filters(
            item,
            item_sender=lambda _candidate: sender_email,
            item_recipients=lambda _candidate: recipient_emails,
            item_importance=self._item_importance,
            item_sender_display=lambda _candidate: _normalize_text(sender_person.get("display")),
            item_recipient_displays=lambda _candidate: [
                _normalize_text(person.get("display"))
                for person in recipient_people
                if _normalize_text(person.get("display"))
            ],
            query_text=query_text,
            has_attachments=has_attachments,
            date_from=date_from,
            date_to=date_to,
            from_filter=from_filter,
            to_filter=to_filter,
            subject_filter=subject_filter,
            body_filter=body_filter,
            importance_filter=importance_filter,
        )

    def _list_messages_from_account(
        self,
        *,
        account,
        mailbox_id: str | None = None,
        mailbox_email: str = "",
        folder: str = "inbox",
        folder_scope: str = "current",
        limit: int = 50,
        offset: int = 0,
        q: str = "",
        unread_only: bool = False,
        has_attachments: bool = False,
        date_from: str = "",
        date_to: str = "",
        from_filter: str = "",
        to_filter: str = "",
        subject_filter: str = "",
        body_filter: str = "",
        importance: str = "",
    ) -> dict[str, Any]:
        result = self._message_listing.list_messages(
            account=account,
            mailbox_id=mailbox_id,
            mailbox_email=mailbox_email,
            folder=folder,
            folder_scope=folder_scope,
            limit=limit,
            offset=offset,
            q=q,
            unread_only=unread_only,
            has_attachments=has_attachments,
            date_from=date_from,
            date_to=date_to,
            from_filter=from_filter,
            to_filter=to_filter,
            subject_filter=subject_filter,
            body_filter=body_filter,
            importance=importance,
        )
        self._set_request_metric("searched_window", result.searched_window)
        self._set_request_metric("search_limited", int(result.search_limited))
        self._set_request_metric("folders_skipped", int(result.skipped_folders))
        return result.payload

    def _list_folder_summary_from_account(self, *, account) -> dict[str, dict[str, int]]:
        return self._folder_tree_builder.list_folder_summary(
            standard_folders=self._standard_folders(account),
        )

    def _list_folder_tree_from_account(
        self,
        *,
        user_id: int,
        mailbox_id: str | None = None,
        account,
        summary: dict[str, dict[str, int]] | None = None,
    ) -> dict[str, Any]:
        favorites = self._list_favorite_folder_ids(user_id=int(user_id), mailbox_id=mailbox_id)
        persisted_custom_folder_ids = self._list_visible_custom_folder_ids(user_id=int(user_id), mailbox_id=mailbox_id)
        result = self._folder_tree_builder.build_tree(
            account=account,
            standard_folders=self._standard_folders(account),
            walked_folders=self._walk_folder_targets(account),
            favorite_ids=favorites,
            persisted_custom_folder_ids=persisted_custom_folder_ids,
            summary=summary,
        )
        if result.stale_folder_ids:
            self._purge_custom_folder_visibility(user_id=int(user_id), folder_ids=result.stale_folder_ids)
        return result.payload

    def _get_unread_count_from_account(self, *, account) -> int:
        # Do not fabricate zero on an Exchange error: callers cache the result
        # as a fresh count, so a transient failure must propagate instead of
        # being stored as a false "no unread" for the whole TTL.
        return int(account.inbox.filter(is_read=False).count())

    def list_messages(
        self,
        *,
        user_id: int,
        mailbox_id: str | None = None,
        folder: str = "inbox",
        folder_scope: str = "current",
        limit: int = 50,
        offset: int = 0,
        q: str = "",
        unread_only: bool = False,
        has_attachments: bool = False,
        date_from: str = "",
        date_to: str = "",
        from_filter: str = "",
        to_filter: str = "",
        subject_filter: str = "",
        body_filter: str = "",
        importance: str = "",
    ) -> dict[str, Any]:
        self._set_request_metric("singleflight_hit", 0)
        cacheable = not any([
            _normalize_text(q),
            bool(has_attachments),
            _normalize_text(date_from),
            _normalize_text(date_to),
            _normalize_text(from_filter),
            _normalize_text(to_filter),
            _normalize_text(subject_filter),
            _normalize_text(body_filter),
            _normalize_text(importance),
        ])
        safe_limit = max(1, min(200, int(limit or 50)))
        safe_offset = max(0, int(offset or 0))
        normalized_folder = _normalize_text(folder, "inbox")
        normalized_scope = _normalize_text(folder_scope, "current")
        resolved_profile = self._resolve_mail_profile(
            user_id=int(user_id),
            mailbox_id=mailbox_id,
            require_password=False,
        )
        resolved_mailbox_id = _normalize_text(resolved_profile.get("mailbox_id"))
        filtered_path = int(
            not (
                cacheable
                and normalized_scope.lower() != "all"
            )
        )
        self._set_request_metric("filtered_path", filtered_path)
        if cacheable:
            cached = self._cached_messages(
                user_id=int(user_id),
                mailbox_id=resolved_mailbox_id,
                folder=normalized_folder,
                folder_scope=normalized_scope,
                limit=safe_limit,
                offset=safe_offset,
                unread_only=bool(unread_only),
            )
            if cached is not None:
                self._set_request_metric("cache_hit", 1)
                return cached
        self._set_request_metric("cache_hit", 0)
        singleflight_key = self._singleflight_key(
            user_id=int(user_id),
            bucket="messages",
            extra=f"{normalized_folder}|{normalized_scope}|{safe_limit}|{safe_offset}|{int(bool(unread_only))}|{_normalize_text(q)}|{int(bool(has_attachments))}|{_normalize_text(date_from)}|{_normalize_text(date_to)}|{_normalize_text(from_filter)}|{_normalize_text(to_filter)}|{_normalize_text(subject_filter)}|{_normalize_text(body_filter)}|{_normalize_text(importance)}",
            mailbox_scope=resolved_mailbox_id,
        )

        def _produce() -> dict[str, Any]:
            mail_context = self._resolve_account_context(
                user_id=int(user_id),
                mailbox_id=resolved_mailbox_id,
                require_password=True,
            )
            account = mail_context["account"]
            profile = mail_context["profile"]
            result = self._list_messages_from_account(
                account=account,
                mailbox_id=resolved_mailbox_id,
                mailbox_email=_normalize_text(profile.get("email")),
                folder=normalized_folder,
                folder_scope=normalized_scope,
                limit=safe_limit,
                offset=safe_offset,
                q=q,
                unread_only=bool(unread_only),
                has_attachments=bool(has_attachments),
                date_from=date_from,
                date_to=date_to,
                from_filter=from_filter,
                to_filter=to_filter,
                subject_filter=subject_filter,
                body_filter=body_filter,
                importance=importance,
            )
            if cacheable:
                return self._cache_set(
                    user_id=int(user_id),
                    bucket="messages",
                    extra=f"{normalized_folder}|{normalized_scope}|{safe_limit}|{safe_offset}|{int(bool(unread_only))}",
                    value=result,
                    mailbox_scope=resolved_mailbox_id,
                )
            return result

        return self._run_singleflight(key=singleflight_key, producer=_produce)

    def list_folder_summary(self, *, user_id: int, mailbox_id: str | None = None) -> dict[str, dict[str, int]]:
        self._set_request_metric("singleflight_hit", 0)
        resolved_profile = self._resolve_mail_profile(
            user_id=int(user_id),
            mailbox_id=mailbox_id,
            require_password=False,
        )
        resolved_mailbox_id = _normalize_text(resolved_profile.get("mailbox_id"))
        cached = self._cached_summary(user_id=int(user_id), mailbox_id=resolved_mailbox_id)
        if cached is not None:
            self._set_request_metric("cache_hit", 1)
            return cached
        self._set_request_metric("cache_hit", 0)
        singleflight_key = self._singleflight_key(
            user_id=int(user_id),
            bucket="folder_summary",
            mailbox_scope=resolved_mailbox_id,
        )

        def _produce() -> dict[str, dict[str, int]]:
            mail_context = self._resolve_account_context(
                user_id=int(user_id),
                mailbox_id=resolved_mailbox_id,
                require_password=True,
            )
            account = mail_context["account"]
            result = self._list_folder_summary_from_account(account=account)
            return self._cache_set(
                user_id=int(user_id),
                bucket="folder_summary",
                value=result,
                mailbox_scope=resolved_mailbox_id,
            )

        return self._run_singleflight(key=singleflight_key, producer=_produce)

    def _folder_counts(self, folder_obj) -> tuple[int, int]:
        return self._folder_tree_builder.folder_counts(folder_obj)

    def _folder_counts_from_hints(self, folder_obj, *, fallback: bool = True) -> tuple[int, int]:
        return self._folder_tree_builder.folder_counts_from_hints(folder_obj, fallback=fallback)

    def _folder_total_hint(self, folder_obj, *, unread_only: bool = False) -> int | None:
        return self._folder_tree_builder.folder_total_hint(folder_obj, unread_only=unread_only)

    def _serialize_folder_node(
        self,
        account,
        folder_obj,
        *,
        folder_key: str,
        scope: str,
        parent_id: str | None,
        favorite_ids: set[str],
        counts: tuple[int, int] | None = None,
    ) -> dict[str, Any]:
        return self._folder_tree_builder.serialize_folder_node(
            folder_obj,
            folder_key=folder_key,
            scope=scope,
            parent_id=parent_id,
            favorite_ids=favorite_ids,
            counts=counts,
        )

    def list_folder_tree(self, *, user_id: int, mailbox_id: str | None = None) -> dict[str, Any]:
        self._set_request_metric("singleflight_hit", 0)
        resolved_profile = self._resolve_mail_profile(
            user_id=int(user_id),
            mailbox_id=mailbox_id,
            require_password=False,
        )
        resolved_mailbox_id = _normalize_text(resolved_profile.get("mailbox_id"))
        cached = self._cached_tree(user_id=int(user_id), mailbox_id=resolved_mailbox_id)
        if cached is not None:
            self._set_request_metric("cache_hit", 1)
            return cached
        self._set_request_metric("cache_hit", 0)
        singleflight_key = self._singleflight_key(
            user_id=int(user_id),
            bucket="folder_tree",
            mailbox_scope=resolved_mailbox_id,
        )

        def _produce() -> dict[str, Any]:
            mail_context = self._resolve_account_context(
                user_id=int(user_id),
                mailbox_id=resolved_mailbox_id,
                require_password=True,
            )
            account = mail_context["account"]
            summary = self._cached_summary(user_id=int(user_id), mailbox_id=resolved_mailbox_id)
            if summary is None:
                summary = self._cache_set(
                    user_id=int(user_id),
                    bucket="folder_summary",
                    value=self._list_folder_summary_from_account(account=account),
                    mailbox_scope=resolved_mailbox_id,
                )
            result = self._list_folder_tree_from_account(
                user_id=int(user_id),
                mailbox_id=resolved_mailbox_id,
                account=account,
                summary=summary,
            )
            return self._cache_set(
                user_id=int(user_id),
                bucket="folder_tree",
                value=result,
                mailbox_scope=resolved_mailbox_id,
            )

        return self._run_singleflight(key=singleflight_key, producer=_produce)

    def create_folder(
        self,
        *,
        user_id: int,
        mailbox_id: str | None = None,
        name: str,
        parent_folder_id: str = "",
        scope: str = "mailbox",
    ) -> dict[str, Any]:
        profile = self._resolve_mail_profile(user_id=int(user_id), mailbox_id=mailbox_id, require_password=True)
        account = self._create_account(
            email=profile["email"],
            login=profile["login"],
            password=profile["password"],
        )
        resolved_mailbox_id = _normalize_text(profile.get("mailbox_id"))
        try:
            result = self._folder_mutations.create_folder(
                account=account,
                name=name,
                parent_folder_id=parent_folder_id,
                scope=scope,
                favorite_ids=self._list_favorite_folder_ids(user_id=int(user_id), mailbox_id=resolved_mailbox_id),
            )
        except MailFolderMutationError as exc:
            raise MailServiceError(str(exc)) from exc
        self._set_custom_folder_visible(
            user_id=int(user_id),
            mailbox_id=resolved_mailbox_id,
            folder_id=result.folder_id,
            visible=True,
        )
        self.invalidate_user_cache(
            user_id=int(user_id),
            prefixes=("folder_tree", "folder_summary", "bootstrap", "messages", "message_detail", "conversation_detail"),
        )
        return result.payload

    def rename_folder(self, *, user_id: int, mailbox_id: str | None = None, folder_id: str, name: str) -> dict[str, Any]:
        profile = self._resolve_mail_profile(user_id=int(user_id), mailbox_id=mailbox_id, require_password=True)
        resolved_mailbox_id = _normalize_text(profile.get("mailbox_id"))
        account = self._create_account(
            email=profile["email"],
            login=profile["login"],
            password=profile["password"],
        )
        try:
            result = self._folder_mutations.rename_folder(
                account=account,
                folder_id=folder_id,
                name=name,
                favorite_ids=self._list_favorite_folder_ids(user_id=int(user_id), mailbox_id=resolved_mailbox_id),
            )
        except MailFolderMutationError as exc:
            raise MailServiceError(str(exc)) from exc
        self.invalidate_user_cache(
            user_id=int(user_id),
            prefixes=("folder_tree", "bootstrap", "message_detail", "conversation_detail"),
        )
        return result.payload

    def delete_folder(self, *, user_id: int, mailbox_id: str | None = None, folder_id: str) -> dict[str, Any]:
        profile = self._resolve_mail_profile(user_id=int(user_id), mailbox_id=mailbox_id, require_password=True)
        resolved_mailbox_id = _normalize_text(profile.get("mailbox_id"))
        account = self._create_account(
            email=profile["email"],
            login=profile["login"],
            password=profile["password"],
        )
        try:
            folder_key = self._folder_mutations.delete_folder(account=account, folder_id=folder_id)
        except MailFolderMutationError as exc:
            raise MailServiceError(str(exc)) from exc
        self.set_folder_favorite(
            user_id=int(user_id),
            mailbox_id=resolved_mailbox_id,
            folder_id=folder_key,
            favorite=False,
        )
        self._set_custom_folder_visible(
            user_id=int(user_id),
            mailbox_id=resolved_mailbox_id,
            folder_id=folder_key,
            visible=False,
        )
        self.invalidate_user_cache(
            user_id=int(user_id),
            prefixes=("folder_tree", "folder_summary", "bootstrap", "messages", "message_detail", "conversation_detail"),
        )
        return {"ok": True, "folder_id": folder_key}

    def _get_message_context(
        self,
        *,
        user_id: int,
        mailbox_id: str | None = None,
        message_id: str,
        only_fields: tuple[str, ...] | None = _MESSAGE_DETAIL_FIELDS,
    ) -> dict[str, Any]:
        folder_key, exchange_id, encoded_mailbox_id = self._decode_message_ref(message_id)
        resolved_mailbox_id = self._resolve_mailbox_scope(mailbox_id, encoded_mailbox_id)
        mail_context = self._resolve_account_context(
            user_id=int(user_id),
            mailbox_id=resolved_mailbox_id,
            require_password=True,
        )
        profile = mail_context["profile"]
        account = mail_context["account"]
        folder_obj, folder_key, item = self._locate_message_item(
            account,
            folder_key=folder_key,
            exchange_id=exchange_id,
            only_fields=only_fields,
        )
        return {
            "account": account,
            "profile": profile,
            "folder_obj": folder_obj,
            "folder_key": folder_key,
            "exchange_id": exchange_id,
            "item": item,
        }

    def get_message(self, *, user_id: int, mailbox_id: str | None = None, message_id: str,
                    fresh: bool = False) -> dict[str, Any]:
        resolved_mailbox_id = self._resolve_mailbox_id_from_message(mailbox_id=mailbox_id, message_id=message_id)
        self._set_request_metric("singleflight_hit", 0)
        cached = None if fresh else self._cached_message_detail(
            user_id=int(user_id),
            mailbox_id=resolved_mailbox_id,
            message_id=message_id,
        )
        if cached is not None:
            self._set_request_metric("cache_hit", 1)
            return cached
        self._set_request_metric("cache_hit", 0)
        singleflight_key = self._singleflight_key(
            user_id=int(user_id),
            bucket="message_detail",
            extra=_normalize_text(message_id),
            mailbox_scope=resolved_mailbox_id,
        )

        def _produce() -> dict[str, Any]:
            if resolved_mailbox_id:
                context = self._get_message_context(
                    user_id=int(user_id),
                    mailbox_id=resolved_mailbox_id,
                    message_id=message_id,
                )
            else:
                context = self._get_message_context(
                    user_id=int(user_id),
                    message_id=message_id,
                )
            item = context["item"]
            folder_key = context["folder_key"]
            profile = context["profile"]
            exchange_id = context["exchange_id"]
            detail_mailbox_id = _normalize_text((profile or {}).get("mailbox_id")) or resolved_mailbox_id
            restore_hint = (
                self._get_restore_hint(
                    user_id=int(user_id),
                    mailbox_id=detail_mailbox_id,
                    trash_exchange_id=exchange_id,
                )
                if folder_key == "trash"
                else None
            )
            draft_context = (
                self._get_draft_context(
                    user_id=int(user_id),
                    mailbox_id=detail_mailbox_id,
                    draft_exchange_id=exchange_id,
                )
                if folder_key == "drafts"
                else None
            )
            detail = self._serialize_message_detail(
                item=item,
                folder_key=folder_key,
                mailbox_id=detail_mailbox_id,
                mailbox_email=profile["email"],
                restore_hint_folder=(restore_hint or {}).get("restore_folder"),
                draft_context=draft_context,
                include_inline_data_urls=True,
                inline_embed_budget=self._INLINE_ATTACHMENT_EMBED_TOTAL_MAX,
            )
            if fresh:
                return detail
            return self._cache_set(
                user_id=int(user_id),
                bucket="message_detail",
                extra=_normalize_text(message_id),
                value=detail,
                ttl_sec=self.mail_detail_cache_ttl_sec,
                mailbox_scope=detail_mailbox_id,
            )

        # Confirmation must not join a read that started before the user reviewed the card.
        if fresh:
            return _produce()
        return self._run_singleflight(key=singleflight_key, producer=_produce)

    def _find_conversation_items(
        self,
        *,
        account,
        conversation_id: str,
        folder: str = "inbox",
        folder_scope: str = "current",
        require_complete: bool = False,
    ) -> tuple[str, list[tuple[Any, str]], str]:
        try:
            return self._conversation_finder.find(
                account=account,
                conversation_id=conversation_id,
                folder=folder,
                folder_scope=folder_scope,
                require_complete=require_complete,
            )
        except MailConversationFinderError as exc:
            raise MailServiceError(str(exc)) from exc

    def mark_as_read(self, *, user_id: int, mailbox_id: str | None = None, message_id: str) -> bool:
        """Mark a message as read in the Exchange server."""
        folder_key, exchange_id, encoded_mailbox_id = self._decode_message_ref(message_id)
        profile = self._resolve_mail_profile(
            user_id=int(user_id),
            mailbox_id=self._resolve_mailbox_scope(mailbox_id, encoded_mailbox_id),
            require_password=False,
        )
        resolved_mailbox_id = _normalize_text(profile.get("mailbox_id"))
        mail_context = self._resolve_account_context(
            user_id=int(user_id),
            mailbox_id=resolved_mailbox_id,
            require_password=True,
        )
        account = mail_context["account"]
        try:
            self._message_actions.set_read_state(
                account=account,
                folder_key=folder_key,
                exchange_id=exchange_id,
                is_read=True,
            )
            self._update_cached_message_detail_read_state(
                user_id=int(user_id),
                mailbox_id=resolved_mailbox_id,
                message_id=message_id,
                is_read=True,
            )
            self.invalidate_user_cache(
                user_id=int(user_id),
                prefixes=("unread_count", "folder_summary", "messages", "notification_feed", "bootstrap", "conversation_detail"),
            )
            return True
        except MailMessageActionError as exc:
            raise MailServiceError(str(exc)) from exc

    def mark_as_unread(self, *, user_id: int, mailbox_id: str | None = None, message_id: str) -> bool:
        folder_key, exchange_id, encoded_mailbox_id = self._decode_message_ref(message_id)
        profile = self._resolve_mail_profile(
            user_id=int(user_id),
            mailbox_id=self._resolve_mailbox_scope(mailbox_id, encoded_mailbox_id),
            require_password=False,
        )
        resolved_mailbox_id = _normalize_text(profile.get("mailbox_id"))
        mail_context = self._resolve_account_context(
            user_id=int(user_id),
            mailbox_id=resolved_mailbox_id,
            require_password=True,
        )
        account = mail_context["account"]
        try:
            self._message_actions.set_read_state(
                account=account,
                folder_key=folder_key,
                exchange_id=exchange_id,
                is_read=False,
            )
            self._update_cached_message_detail_read_state(
                user_id=int(user_id),
                mailbox_id=resolved_mailbox_id,
                message_id=message_id,
                is_read=False,
            )
            self.invalidate_user_cache(
                user_id=int(user_id),
                prefixes=("unread_count", "folder_summary", "messages", "notification_feed", "bootstrap", "conversation_detail"),
            )
            return True
        except MailMessageActionError as exc:
            raise MailServiceError(str(exc)) from exc

    def _update_cached_message_detail_importance(
        self,
        *,
        user_id: int,
        mailbox_id: str = "",
        message_id: str,
        importance: str,
    ) -> None:
        cache_key = self._cache_key(
            user_id=int(user_id),
            bucket="message_detail",
            extra=_normalize_text(message_id),
            mailbox_scope=mailbox_id,
        )
        self._runtime_cache.update_dict_value(cache_key, {"importance": _normalize_text(importance, "normal").lower()})

    def set_message_importance(
        self,
        *,
        user_id: int,
        mailbox_id: str | None = None,
        message_id: str,
        importance: str,
    ) -> dict[str, Any]:
        normalized_importance = _normalize_text(importance, "normal").lower()
        if normalized_importance not in {"high", "normal", "low"}:
            raise MailServiceError("Unsupported importance value.")

        folder_key, exchange_id, encoded_mailbox_id = self._decode_message_ref(message_id)
        profile = self._resolve_mail_profile(
            user_id=int(user_id),
            mailbox_id=self._resolve_mailbox_scope(mailbox_id, encoded_mailbox_id),
            require_password=False,
        )
        resolved_mailbox_id = _normalize_text(profile.get("mailbox_id"))
        mail_context = self._resolve_account_context(
            user_id=int(user_id),
            mailbox_id=resolved_mailbox_id,
            require_password=True,
        )
        account = mail_context["account"]
        try:
            self._message_actions.set_importance(
                account=account,
                folder_key=folder_key,
                exchange_id=exchange_id,
                importance=normalized_importance,
            )
            self._update_cached_message_detail_importance(
                user_id=int(user_id),
                mailbox_id=resolved_mailbox_id,
                message_id=message_id,
                importance=normalized_importance,
            )
            self.invalidate_user_cache(
                user_id=int(user_id),
                prefixes=("messages", "message_detail", "notification_feed", "bootstrap"),
            )
            return {"ok": True, "importance": normalized_importance}
        except MailMessageActionError as exc:
            raise MailServiceError(str(exc)) from exc

    def _update_cached_message_detail_flag(
        self,
        *,
        user_id: int,
        mailbox_id: str = "",
        message_id: str,
        flagged: bool,
    ) -> None:
        cache_key = self._cache_key(
            user_id=int(user_id),
            bucket="message_detail",
            extra=_normalize_text(message_id),
            mailbox_scope=mailbox_id,
        )
        self._runtime_cache.update_dict_value(cache_key, {"is_flagged": bool(flagged)})

    def set_message_flag(
        self,
        *,
        user_id: int,
        mailbox_id: str | None = None,
        message_id: str,
        flagged: bool,
    ) -> dict[str, Any]:
        folder_key, exchange_id, encoded_mailbox_id = self._decode_message_ref(message_id)
        profile = self._resolve_mail_profile(
            user_id=int(user_id),
            mailbox_id=self._resolve_mailbox_scope(mailbox_id, encoded_mailbox_id),
            require_password=False,
        )
        resolved_mailbox_id = _normalize_text(profile.get("mailbox_id"))
        mail_context = self._resolve_account_context(
            user_id=int(user_id),
            mailbox_id=resolved_mailbox_id,
            require_password=True,
        )
        account = mail_context["account"]
        try:
            self._message_actions.set_flag(
                account=account,
                folder_key=folder_key,
                exchange_id=exchange_id,
                flagged=bool(flagged),
            )
            self._update_cached_message_detail_flag(
                user_id=int(user_id),
                mailbox_id=resolved_mailbox_id,
                message_id=message_id,
                flagged=bool(flagged),
            )
            self.invalidate_user_cache(
                user_id=int(user_id),
                prefixes=("messages", "message_detail", "notification_feed", "bootstrap"),
            )
            return {"ok": True, "is_flagged": bool(flagged)}
        except MailMessageActionError as exc:
            raise MailServiceError(str(exc)) from exc

    def summarize_message(
        self,
        *,
        user_id: int,
        mailbox_id: str | None = None,
        message_id: str,
    ) -> dict[str, str]:
        from backend.services.mail_ai_service import MailAiServiceError, mail_ai_service, require_mail_ai_access

        try:
            require_mail_ai_access(user_id=int(user_id))
        except MailAiServiceError as exc:
            raise MailServiceError(str(exc), code=exc.code, status_code=exc.status_code) from exc
        detail = self.get_message(user_id=int(user_id), mailbox_id=mailbox_id, message_id=message_id)
        try:
            return mail_ai_service.summarize_message(detail)
        except MailAiServiceError as exc:
            raise MailServiceError(str(exc), code=exc.code, status_code=exc.status_code) from exc

    def smart_replies_for_message(
        self,
        *,
        user_id: int,
        mailbox_id: str | None = None,
        message_id: str,
    ) -> dict[str, list[str]]:
        from backend.services.mail_ai_service import MailAiServiceError, mail_ai_service, require_mail_ai_access

        try:
            require_mail_ai_access(user_id=int(user_id))
        except MailAiServiceError as exc:
            raise MailServiceError(str(exc), code=exc.code, status_code=exc.status_code) from exc
        detail = self.get_message(user_id=int(user_id), mailbox_id=mailbox_id, message_id=message_id)
        try:
            return mail_ai_service.smart_replies(detail)
        except MailAiServiceError as exc:
            raise MailServiceError(str(exc), code=exc.code, status_code=exc.status_code) from exc

    def _set_conversation_read_state(
        self,
        *,
        user_id: int,
        mailbox_id: str | None = None,
        conversation_id: str,
        folder: str = "inbox",
        folder_scope: str = "current",
        is_read: bool,
    ) -> dict[str, Any]:
        profile = self._resolve_mail_profile(user_id=int(user_id), mailbox_id=mailbox_id, require_password=True)
        account = self._create_account(
            email=profile["email"],
            login=profile["login"],
            password=profile["password"],
        )
        conversation_key, items_raw, _last_folder_key = self._find_conversation_items(
            account=account,
            conversation_id=conversation_id,
            folder=folder,
            folder_scope=folder_scope,
            require_complete=True,
        )
        read_result = self._message_actions.set_items_read_state(
            items=(item for item, _folder_key in items_raw),
            is_read=bool(is_read),
        )
        self.invalidate_user_cache(
            user_id=int(user_id),
            prefixes=("unread_count", "folder_summary", "messages", "notification_feed", "bootstrap", "message_detail", "conversation_detail"),
        )
        return {
            "ok": read_result.failed == 0,
            "changed": read_result.changed,
            "failed": read_result.failed,
            "conversation_id": conversation_key,
            "folder": _normalize_text(folder, "inbox"),
            "folder_scope": _normalize_text(folder_scope, "current"),
            "is_read": bool(is_read),
        }

    def mark_conversation_as_read(
        self,
        *,
        user_id: int,
        mailbox_id: str | None = None,
        conversation_id: str,
        folder: str = "inbox",
        folder_scope: str = "current",
    ) -> dict[str, Any]:
        return self._set_conversation_read_state(
            user_id=int(user_id),
            mailbox_id=mailbox_id,
            conversation_id=conversation_id,
            folder=folder,
            folder_scope=folder_scope,
            is_read=True,
        )

    def mark_conversation_as_unread(
        self,
        *,
        user_id: int,
        mailbox_id: str | None = None,
        conversation_id: str,
        folder: str = "inbox",
        folder_scope: str = "current",
    ) -> dict[str, Any]:
        return self._set_conversation_read_state(
            user_id=int(user_id),
            mailbox_id=mailbox_id,
            conversation_id=conversation_id,
            folder=folder,
            folder_scope=folder_scope,
            is_read=False,
        )

    def mark_all_as_read(
        self,
        *,
        user_id: int,
        mailbox_id: str | None = None,
        folder: str = "inbox",
        folder_scope: str = "current",
    ) -> dict[str, Any]:
        profile = self._resolve_mail_profile(user_id=int(user_id), mailbox_id=mailbox_id, require_password=True)
        account = self._create_account(
            email=profile["email"],
            login=profile["login"],
            password=profile["password"],
        )
        read_result = self._message_actions.mark_all_read(
            folder_targets=self._listing_search_target_folders(
                account,
                folder=_normalize_text(folder, "inbox"),
                folder_scope=_normalize_text(folder_scope, "current"),
            ),
        )
        self.invalidate_user_cache(
            user_id=int(user_id),
            prefixes=("unread_count", "folder_summary", "messages", "notification_feed", "bootstrap", "message_detail", "conversation_detail"),
        )
        return {
            "ok": read_result.failed == 0,
            "changed": read_result.changed,
            "failed": read_result.failed,
            "folder": _normalize_text(folder, "inbox"),
            "folder_scope": _normalize_text(folder_scope, "current"),
        }

    def bulk_message_action(
        self,
        *,
        user_id: int,
        mailbox_id: str | None = None,
        message_ids: list[str],
        action: str,
        target_folder: str = "",
        permanent: bool = False,
    ) -> dict[str, Any]:
        normalized_action = _normalize_text(action).lower()
        valid_actions = {"mark_read", "mark_unread", "move", "delete", "archive"}
        if normalized_action not in valid_actions:
            raise MailServiceError(f"Unsupported bulk action: {normalized_action}")
        items = [_normalize_text(item) for item in (message_ids or []) if _normalize_text(item)]
        if not items:
            raise MailServiceError("At least one message id is required")
        results: list[dict[str, Any]] = []
        errors: list[dict[str, Any]] = []
        for message_id in items:
            try:
                if normalized_action == "mark_read":
                    result = {"ok": self.mark_as_read(user_id=int(user_id), mailbox_id=mailbox_id, message_id=message_id)}
                elif normalized_action == "mark_unread":
                    result = {"ok": self.mark_as_unread(user_id=int(user_id), mailbox_id=mailbox_id, message_id=message_id)}
                elif normalized_action == "move":
                    result = self.move_message(
                        user_id=int(user_id),
                        mailbox_id=mailbox_id,
                        message_id=message_id,
                        target_folder=_normalize_text(target_folder, "inbox"),
                    )
                elif normalized_action == "archive":
                    result = self.move_message(user_id=int(user_id), mailbox_id=mailbox_id, message_id=message_id, target_folder="archive")
                else:
                    result = self.delete_message(
                        user_id=int(user_id),
                        mailbox_id=mailbox_id,
                        message_id=message_id,
                        permanent=bool(permanent),
                    )
                results.append({"message_id": message_id, "result": result})
            except MailServiceError as exc:
                errors.append({"message_id": message_id, "detail": str(exc)})
        return {
            "ok": len(errors) == 0,
            "action": normalized_action,
            "processed": len(items),
            "succeeded": len(results),
            "failed": len(errors),
            "results": results,
            "errors": errors,
        }

    def _mail_message_content(self) -> MailMessageContent:
        content = getattr(self, "_message_content", None)
        if isinstance(content, MailMessageContent):
            return content
        return MailMessageContent()

    def _mail_send_pipeline(self) -> MailSendPipeline:
        pipeline = getattr(self, "_send_pipeline", None)
        if isinstance(pipeline, MailSendPipeline):
            return pipeline
        return MailSendPipeline()

    def _mail_attachment_download(self) -> MailAttachmentDownload:
        downloader = getattr(self, "_attachment_download", None)
        if isinstance(downloader, MailAttachmentDownload):
            return downloader
        return MailAttachmentDownload()

    def _message_mime_content(self, item) -> bytes:
        return self._mail_message_content().message_mime_content(item)

    @staticmethod
    def _is_downloadable_attachment(attachment: Any) -> bool:
        return MailMessageContent.is_downloadable_attachment(attachment)

    @staticmethod
    def _attachment_download_filename(name: Any, *, default_name: str, preferred_extension: str = "") -> str:
        return MailMessageContent.attachment_download_filename(
            name,
            default_name=default_name,
            preferred_extension=preferred_extension,
        )

    def _build_attachment_download_payload(self, *, attachment: Any, account: Any) -> tuple[str, str, bytes] | None:
        try:
            return self._mail_message_content().build_attachment_download_payload(
                attachment=attachment,
                account=account,
            )
        except MailMessageContentError as exc:
            raise MailServiceError(str(exc)) from exc

    def _require_send_attachment_payload(self, *, attachment: Any, account: Any) -> tuple[str, str, bytes]:
        # Size errors keep their own meaning and credential failures propagate
        # unchanged so the API layer can still classify them; every other download
        # problem happens strictly before the send and is safe to retry.
        try:
            payload = self._build_attachment_download_payload(attachment=attachment, account=account)
        except MailPayloadTooLargeError:
            raise
        except Exception as exc:
            if self.classify_mail_error_code(exc):
                raise
            raise MailSendPipelineError(
                "Не удалось получить все вложения. Проверьте файлы и откройте исходное письмо заново.",
                code="MAIL_SEND_SOURCE_UNAVAILABLE",
            ) from exc
        if payload is None:
            raise MailSendPipelineError(
                "Не удалось получить все вложения. Проверьте файлы и откройте исходное письмо заново.",
                code="MAIL_SEND_SOURCE_UNAVAILABLE",
            )
        return payload

    @staticmethod
    def assistant_attachment_selection(binding_id: str, source: dict, digest: str, size: int) -> str:
        """Bind the byte version to the exact portal selection even for duplicate content."""
        import hmac
        import json
        from backend.config import config

        key = str(config.jwt.secret_key or "").encode("utf-8")
        if not key:
            raise MailServiceError("Selection signing unavailable")
        data = json.dumps([binding_id, source, digest, size], separators=(",", ":"), sort_keys=True).encode("utf-8")
        return hmac.new(key, b"hub-portal-assistant-attachment-v1\x00" + data, hashlib.sha256).hexdigest()

    def read_assistant_attachment(
        self, *, user_id: int, mailbox_id: str, message_id: str, attachment_id: str, name: str, size: int,
    ) -> tuple[str, bytes]:
        """Resolve exactly one regular Exchange attachment, bypassing message and preview caches."""
        import unicodedata
        from exchangelib.attachments import FileAttachment

        mime_types = {
            "xlsx": {"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"},
            "docx": {"application/vnd.openxmlformats-officedocument.wordprocessingml.document"},
            "pdf": {"application/pdf"},
            "txt": {"text/plain"},
            "csv": {"text/csv", "text/plain", "application/csv", "application/vnd.ms-excel"},
            "tsv": {"text/tab-separated-values", "text/plain"},
        }
        stem, _, ext = name.rpartition(".")
        allowed = mime_types.get(ext.lower())
        if (
            not allowed or not stem.strip(" .") or name.strip() != name
            or any(c in '<>:"/\\|?*' or unicodedata.category(c).startswith("C") for c in name)
        ):
            raise MailServiceError("Unsupported document name")
        limit = min(8 * 1024 * 1024, self.max_mail_file_size)
        if not 0 < size <= limit:
            raise MailPayloadTooLargeError("Unsupported attachment size")
        _, exchange_id, encoded_mailbox = self._decode_message_ref(message_id)
        if not exchange_id or not mailbox_id or encoded_mailbox != mailbox_id:
            raise MailServiceError("Mailbox mismatch")
        context = self._get_message_context(
            user_id=user_id, mailbox_id=mailbox_id, message_id=message_id, only_fields=("attachments", "body"),
        )
        item = context["item"]
        if (
            context["profile"].get("mailbox_id") != mailbox_id
            or context["exchange_id"] != exchange_id or getattr(item, "id", None) != exchange_id
        ):
            raise MailServiceError("Message mismatch")
        matches = [
            part for part in getattr(item, "attachments", None) or []
            if self._extract_attachment_raw_id(part) == attachment_id
        ]
        if len(matches) != 1 or not isinstance(matches[0], FileAttachment):
            raise MailServiceError("Unknown attachment")
        part = matches[0]
        mime = str(part.content_type or "").partition(";")[0].strip().lower()
        cid = self._normalize_attachment_content_id(part.content_id)
        if (
            part.is_inline or cid in referenced_inline_content_ids(getattr(item, "body", None))
            or name != part.name or size != part.size or mime not in allowed | {"application/octet-stream"}
        ):
            raise MailServiceError("Attachment metadata changed")
        payload = self._build_attachment_download_payload(attachment=part, account=context["account"])
        if payload is None or payload[0] != name or not payload[2]:
            raise MailServiceError("Attachment content unavailable")
        if len(payload[2]) > limit:
            raise MailPayloadTooLargeError("Unsupported attachment size")
        if not isinstance(payload[2], bytes):
            raise MailServiceError("Attachment content unavailable")
        return hashlib.sha256(payload[2]).hexdigest(), payload[2]

    def forward_attachments(
        self, *, user_id: int, mailbox_id: str, message_id: str, message: dict,
    ) -> tuple[list[dict], list[tuple[str, bytes]]]:
        """Pin the exact regular files read for a plain-text assistant forward."""
        mailbox_id = _normalize_text(mailbox_id)
        encoded_mailbox = self._resolve_mailbox_id_from_message(message_id=message_id)
        if (
            not mailbox_id or mailbox_id != message.get("mailbox_id")
            or (encoded_mailbox and encoded_mailbox != mailbox_id)
            or not message_id or message_id != message.get("id")
        ):
            raise MailServiceError("Forward source message or mailbox mismatch")

        details = message.get("attachments")
        if not isinstance(details, list) or any(not isinstance(part, dict) for part in details):
            raise MailServiceError("Invalid forward attachment list")
        files = [part for part in details if not part.get("is_inline")]
        if not files:
            return [], []
        if any(not part.get("downloadable") for part in files):
            raise MailServiceError("Unsupported forward attachment")
        # Bound the work before requesting content; EWS sizes are not authoritative.
        sizes = [part.get("size") for part in files]
        if any(not isinstance(size, int) or size < 0 for size in sizes):
            raise MailServiceError("Invalid forward attachment size")
        if (
            len(files) > self.max_mail_files or max(sizes) > self.max_mail_file_size
            or sum(sizes) > self.max_mail_total_size
        ):
            raise MailPayloadTooLargeError("Forward attachments exceed mail limits")

        context = self._get_message_context(
            user_id=user_id, mailbox_id=mailbox_id, message_id=message_id, only_fields=("attachments", "body"),
        )
        item = context["item"]
        if (
            context["profile"].get("mailbox_id") != mailbox_id
            or context["exchange_id"] != message.get("exchange_id")
            or getattr(item, "id", None) != context["exchange_id"]
        ):
            raise MailServiceError("Forward source message or mailbox mismatch")

        # Match by EWS ID, never by filename or list position. A stray Content-ID
        # alone does not make a regular file inline (see serialize_message_detail).
        parts = getattr(item, "attachments", None) or []
        by_id = {self._extract_attachment_raw_id(part): part for part in parts}
        if (
            len(parts) != len(details) or len(by_id) != len(parts)
            or "" in by_id or by_id.keys() != {part.get("id") for part in details}
        ):
            raise MailServiceError("Forward attachment list changed")
        referenced = referenced_inline_content_ids(getattr(item, "body", None))
        for detail in details:
            part = by_id[detail["id"]]
            cid = self._normalize_attachment_content_id(getattr(part, "content_id", None))
            inline = bool(getattr(part, "is_inline", False) or cid in referenced)
            if (
                inline != detail.get("is_inline") or cid != detail.get("content_id")
                or _normalize_text(getattr(part, "name", "attachment.bin")) != detail.get("name")
                or _normalize_text(getattr(part, "content_type", "")) != detail.get("content_type")
                or int(getattr(part, "size", 0) or 0) != detail.get("size")
            ):
                raise MailServiceError("Forward attachment metadata changed")

        pins, pairs = [], []
        for detail in files:
            part = by_id[detail["id"]]
            try:
                payload = self._build_attachment_download_payload(attachment=part, account=context["account"])
            except Exception as exc:
                raise MailServiceError("Cannot read forward attachment") from exc
            if payload is None or (detail["size"] and not payload[2]):
                raise MailServiceError("Cannot read forward attachment")
            filename, mime, content = payload
            pairs.append((filename, content))
            self._validate_outgoing_attachments_dynamic(pairs)
            pins.append({
                "attachment_id": detail["id"],
                "file_name": filename,
                "mime": mime or "application/octet-stream",
                "size_bytes": len(content),
                "sha256": hashlib.sha256(content).hexdigest(),
            })
        return pins, pairs

    def _collect_forwarded_attachments(
        self,
        *,
        item: Any,
        account: Any,
        body_html: str = "",
        retain_attachment_ids: set[str] | None = None,
        inline_only: bool = False,
        reserved_content_ids: Collection[str] | None = None,
    ) -> list[Any]:
        from backend.services.mail_outgoing_attachment import MailOutgoingAttachment

        forwarded_attachments: list[Any] = []
        missing_ids = set(retain_attachment_ids or ())
        referenced_content_ids = referenced_inline_content_ids(body_html)
        used_content_ids = {
            normalize_attachment_content_id(value)
            for value in (reserved_content_ids or ())
        }
        used_content_ids.discard("")
        for attachment in (getattr(item, "attachments", None) or []):
            attachment_id = self._extract_attachment_raw_id(attachment)
            raw_content_id = _normalize_text(getattr(attachment, "content_id", None))
            if raw_content_id.lower().startswith("cid:"):
                raw_content_id = raw_content_id[4:].strip()
            raw_content_id = raw_content_id.strip("<>").strip()
            content_id = self._normalize_attachment_content_id(raw_content_id)
            content_type = _normalize_text(getattr(attachment, "content_type", "")).lower()
            is_image = content_type.startswith("image/")
            is_inline = bool(getattr(attachment, "is_inline", False))
            is_referenced_inline = bool(content_id and content_id in referenced_content_ids)
            # The client allowlist can drop regular source files, but never the
            # inline parts that the quoted body still displays.
            if (
                retain_attachment_ids is not None
                and not is_referenced_inline
                and attachment_id not in retain_attachment_ids
            ):
                continue
            if is_referenced_inline and content_id in used_content_ids:
                # A shared Content-ID alone does not prove identical bytes: an
                # explicitly selected file stays in missing_ids and fails the send
                # instead of being silently replaced by another part.
                logger.warning(
                    "Mail inline attachment Content-ID is duplicated; keeping the first part: "
                    "name=%s content_id=%s",
                    _normalize_text(getattr(attachment, "name", "attachment.bin")),
                    content_id,
                )
                continue
            if not is_referenced_inline:
                # Reply keeps only inline parts referenced by the quoted body.
                if inline_only:
                    continue
                # Outlook/Exchange may stamp Content-ID on true inline images. Unused
                # inline images stay inline only; regular files with a stray Content-ID
                # (including images) are still forwarded as files.
                if is_image and is_inline:
                    logger.debug(
                        "Mail forward skips an unreferenced inline image: name=%s content_id=%s",
                        _normalize_text(getattr(attachment, "name", "attachment.bin")),
                        content_id,
                    )
                    continue
            if not self._is_downloadable_attachment(attachment):
                continue
            payload = self._require_send_attachment_payload(attachment=attachment, account=account)
            missing_ids.discard(attachment_id)
            filename, payload_content_type, content = payload
            if not content and is_referenced_inline:
                # Keep the file so the quoted body's cid reference does not
                # silently lose its part; the warning stays for observability.
                logger.warning(
                    "Mail inline attachment has no content: name=%s content_id=%s",
                    filename,
                    content_id,
                )
            if is_referenced_inline:
                used_content_ids.add(content_id)
                forwarded_attachments.append(
                    MailOutgoingAttachment(
                        filename=filename,
                        content=content,
                        content_type=payload_content_type or content_type,
                        content_id=raw_content_id,
                        is_inline=True,
                    )
                )
                continue
            forwarded_attachments.append(
                MailOutgoingAttachment(
                    filename=filename,
                    content=content,
                    content_type=payload_content_type or content_type,
                )
            )
        if missing_ids:
            raise MailSendPipelineError(
                "Не удалось получить все вложения. Проверьте файлы и откройте исходное письмо заново.",
                code="MAIL_SEND_SOURCE_UNAVAILABLE",
            )
        return forwarded_attachments

    def _collect_draft_attachments(
        self,
        *,
        item: Any,
        account: Any,
        retain_attachment_ids: set[str] | None = None,
    ) -> list[Any]:
        from backend.services.mail_outgoing_attachment import MailOutgoingAttachment

        retained: list[Any] = []
        missing_ids = set(retain_attachment_ids or ())
        for attachment in (getattr(item, "attachments", None) or []):
            attachment_id = self._extract_attachment_raw_id(attachment)
            if retain_attachment_ids is not None and attachment_id not in retain_attachment_ids:
                continue
            if not self._is_downloadable_attachment(attachment):
                continue
            payload = self._require_send_attachment_payload(attachment=attachment, account=account)
            missing_ids.discard(attachment_id)
            filename, content_type, content = payload
            retained.append(
                MailOutgoingAttachment(
                    filename=filename,
                    content=content,
                    content_type=content_type,
                    content_id=self._normalize_attachment_content_id(getattr(attachment, "content_id", None)),
                    is_inline=bool(getattr(attachment, "is_inline", False)),
                )
            )
        if missing_ids:
            raise MailSendPipelineError(
                "Не удалось получить все вложения. Проверьте файлы и откройте исходное письмо заново.",
                code="MAIL_SEND_SOURCE_UNAVAILABLE",
            )
        return retained

    def get_message_source(self, *, user_id: int, mailbox_id: str | None = None, message_id: str) -> tuple[str, bytes]:
        context = self._get_message_context(
            user_id=int(user_id),
            mailbox_id=mailbox_id,
            message_id=message_id,
            only_fields=self._MESSAGE_SOURCE_FIELDS,
        )
        try:
            return self._mail_message_content().message_source_payload(item=context["item"])
        except MailMessageContentError:
            context = self._get_message_context(
                user_id=int(user_id),
                mailbox_id=mailbox_id,
                message_id=message_id,
                only_fields=None,
            )
            try:
                return self._mail_message_content().message_source_payload(item=context["item"])
            except MailMessageContentError as exc:
                raise MailServiceError(str(exc)) from exc

    def get_message_headers(self, *, user_id: int, mailbox_id: str | None = None, message_id: str) -> dict[str, Any]:
        filename, source = self.get_message_source(user_id=int(user_id), mailbox_id=mailbox_id, message_id=message_id)
        return self._mail_message_content().message_headers_payload(
            message_id=message_id,
            source_name=filename,
            source=source,
        )

    def move_message(self, *, user_id: int, mailbox_id: str | None = None, message_id: str, target_folder: str) -> dict[str, Any]:
        folder_key, exchange_id, encoded_mailbox_id = self._decode_message_ref(message_id)
        normalized_target = _normalize_text(target_folder, "inbox")
        profile = self._resolve_mail_profile(
            user_id=int(user_id),
            mailbox_id=self._resolve_mailbox_scope(mailbox_id, encoded_mailbox_id),
            require_password=True,
        )
        resolved_mailbox_id = _normalize_text(profile.get("mailbox_id"))
        account = self._create_account(
            email=profile["email"],
            login=profile["login"],
            password=profile["password"],
        )
        try:
            result = self._message_actions.move_message(
                account=account,
                folder_key=folder_key,
                exchange_id=exchange_id,
                target_folder=normalized_target,
                mailbox_id=resolved_mailbox_id,
            )
            if result.folder == "trash":
                self._set_restore_hint(
                    user_id=int(user_id),
                    mailbox_id=resolved_mailbox_id,
                    trash_exchange_id=result.target_exchange_id,
                    restore_folder=result.source_folder,
                    source_exchange_id=exchange_id,
                )
            elif result.source_folder == "trash":
                self._delete_restore_hint(
                    user_id=int(user_id),
                    mailbox_id=resolved_mailbox_id,
                    trash_exchange_id=exchange_id,
                )
            self.invalidate_user_cache(
                user_id=int(user_id),
                prefixes=("unread_count", "folder_summary", "folder_tree", "messages", "notification_feed", "bootstrap", "message_detail", "conversation_detail"),
            )
            return {
                "ok": True,
                "message_id": result.message_id,
                "folder": result.folder,
                "source_folder": result.source_folder,
            }
        except MailMessageActionError as exc:
            raise MailServiceError(str(exc)) from exc

    def delete_message(
        self,
        *,
        user_id: int,
        mailbox_id: str | None = None,
        message_id: str,
        permanent: bool = False,
    ) -> dict[str, Any]:
        folder_key, exchange_id, encoded_mailbox_id = self._decode_message_ref(message_id)
        resolved_mailbox_id = self._resolve_mailbox_scope(mailbox_id, encoded_mailbox_id)
        if is_item_scoped_folder(folder_key):
            mail_context = self._resolve_account_context(
                user_id=int(user_id),
                mailbox_id=resolved_mailbox_id,
                require_password=True,
            )
            _folder_obj, folder_key, _item = self._locate_message_item(
                mail_context["account"],
                folder_key=folder_key,
                exchange_id=exchange_id,
                only_fields=("parent_folder_id",),
            )
        if permanent and folder_key != "trash":
            raise MailServiceError("Permanent delete is allowed only from trash")
        if not permanent:
            if folder_key == "trash":
                raise MailServiceError("Письмо уже в «Удалённых». Подтвердите безвозвратное удаление отдельно.")
            return self.move_message(
                user_id=int(user_id),
                mailbox_id=resolved_mailbox_id,
                message_id=message_id,
                target_folder="trash",
            )

        profile = self._resolve_mail_profile(
            user_id=int(user_id),
            mailbox_id=resolved_mailbox_id,
            require_password=True,
        )
        resolved_mailbox_id = _normalize_text(profile.get("mailbox_id"))
        account = self._create_account(
            email=profile["email"],
            login=profile["login"],
            password=profile["password"],
        )
        try:
            self._message_actions.delete_message(
                account=account,
                folder_key=folder_key,
                exchange_id=exchange_id,
            )
            self._delete_restore_hint(
                user_id=int(user_id),
                mailbox_id=resolved_mailbox_id,
                trash_exchange_id=exchange_id,
            )
            self._delete_draft_context(
                mailbox_id=resolved_mailbox_id,
                draft_exchange_id=exchange_id,
            )
            self.invalidate_user_cache(
                user_id=int(user_id),
                prefixes=("unread_count", "folder_summary", "folder_tree", "messages", "notification_feed", "bootstrap", "message_detail", "conversation_detail"),
            )
            return {"ok": True, "permanent": True}
        except MailMessageActionError as exc:
            raise MailServiceError(str(exc)) from exc

    def restore_message(
        self,
        *,
        user_id: int,
        mailbox_id: str | None = None,
        message_id: str,
        target_folder: str = "",
    ) -> dict[str, Any]:
        folder_key, exchange_id, encoded_mailbox_id = self._decode_message_ref(message_id)
        resolved_mailbox_id = self._resolve_mailbox_scope(mailbox_id, encoded_mailbox_id)
        if is_item_scoped_folder(folder_key):
            mail_context = self._resolve_account_context(
                user_id=int(user_id),
                mailbox_id=resolved_mailbox_id,
                require_password=True,
            )
            _folder_obj, folder_key, _item = self._locate_message_item(
                mail_context["account"],
                folder_key=folder_key,
                exchange_id=exchange_id,
                only_fields=("parent_folder_id",),
            )
        if folder_key != "trash":
            raise MailServiceError("Only messages from trash can be restored")
        hint = self._get_restore_hint(
            user_id=int(user_id),
            mailbox_id=resolved_mailbox_id,
            trash_exchange_id=exchange_id,
        ) or {}
        restore_folder = _normalize_text(target_folder, hint.get("restore_folder") or "inbox")
        return self.move_message(
            user_id=int(user_id),
            mailbox_id=resolved_mailbox_id,
            message_id=message_id,
            target_folder=restore_folder,
        )

    def get_unread_count(self, *, user_id: int, mailbox_id: str | None = None) -> int:
        """Get unread count for a mailbox or an aggregate across all active mailboxes.

        Transient failures propagate: callers surface this value as a measured
        count (badge, feed total, cache), so fabricating zero would hide real
        mail. Tolerant callers should use _best_effort_unread_count instead.
        """
        normalized_mailbox_id = _normalize_text(mailbox_id)
        if normalized_mailbox_id:
            self._set_request_metric("cache_hit", 0)
            return self._get_mailbox_unread_count(user_id=int(user_id), mailbox_id=normalized_mailbox_id)
        cached = self._cached_unread_count(user_id=int(user_id), mailbox_scope="aggregate")
        if cached is not None:
            self._set_request_metric("cache_hit", 1)
            return int(cached)
        self._set_request_metric("cache_hit", 0)
        total, failed_mailbox_ids = self._aggregate_unread_count_tracked(user_id=int(user_id))
        if failed_mailbox_ids:
            raise MailServiceError("Unread count is unavailable for some mailboxes")
        self._cache_set(
            user_id=int(user_id),
            bucket="unread_count",
            mailbox_scope="aggregate",
            value=int(total),
        )
        return int(total)

    def _best_effort_unread_count(self, *, user_id: int) -> int:
        """Partial tolerant total for feeds/bootstrap; never caches a partial result."""
        try:
            return self.get_unread_count(user_id=int(user_id))
        except Exception:
            return self._aggregate_unread_count(user_id=int(user_id))

    @staticmethod
    def _inbox_unread_from_summary(summary: dict[str, Any] | None) -> int | None:
        try:
            unread = (summary or {}).get("inbox", {}).get("unread")
        except Exception:
            return None
        if unread is None:
            return None
        try:
            return max(0, int(unread))
        except Exception:
            return None

    def _aggregate_unread_count(
        self,
        *,
        user_id: int,
        current_mailbox_id: str | None = None,
        current_inbox_unread: int | None = None,
        skip_mailbox_ids: Collection[str] | None = None,
    ) -> int:
        total, _failed_mailbox_ids = self._aggregate_unread_count_tracked(
            user_id=user_id,
            current_mailbox_id=current_mailbox_id,
            current_inbox_unread=current_inbox_unread,
            skip_mailbox_ids=skip_mailbox_ids,
        )
        return total

    def _aggregate_unread_count_tracked(
        self,
        *,
        user_id: int,
        current_mailbox_id: str | None = None,
        current_inbox_unread: int | None = None,
        skip_mailbox_ids: Collection[str] | None = None,
        deadline_monotonic: float | None = None,
        timed_out_mailbox_ids: set[str] | None = None,
    ) -> tuple[int, frozenset[str]]:
        total = 0
        current_id = _normalize_text(current_mailbox_id)
        skipped = {_normalize_text(item) for item in (skip_mailbox_ids or ())}
        jobs: list[tuple[str, Any]] = []
        for row in self._list_user_mailboxes_rows(user_id=int(user_id), include_inactive=False):
            row_id = _normalize_text(row.get("id"))
            if not row_id or row_id in skipped:
                continue
            if current_id and row_id == current_id and current_inbox_unread is not None:
                total += max(0, int(current_inbox_unread))
                continue
            jobs.append(
                (
                    row_id,
                    lambda row_id=row_id: int(
                        self._get_mailbox_unread_count(user_id=int(user_id), mailbox_id=row_id)
                    ),
                )
            )
        results, errors, timed_out, _wall_exceeded = self._run_mailbox_fanout(
            jobs=jobs,
            wall_timeout_sec=self.mailbox_fanout_wall_timeout_sec,
            per_mailbox_timeout_sec=self.mailbox_fanout_mailbox_timeout_sec,
            max_workers=self.mailbox_fanout_workers,
            deadline_monotonic=deadline_monotonic,
        )
        for count in results.values():
            total += max(0, int(count))
        failed_mailbox_ids = set(errors) | set(timed_out)
        if timed_out_mailbox_ids is not None:
            timed_out_mailbox_ids.update(timed_out)
        return int(total), frozenset(failed_mailbox_ids)

    def list_notification_feed(
        self,
        *,
        user_id: int,
        limit: int = 20,
        unread_only: bool = True,
        skip_mailbox_ids: Collection[str] | None = None,
        auth_failed_mailbox_ids: list[str] | None = None,
        deadline_monotonic: float | None = None,
    ) -> dict[str, Any]:
        """Aggregate recent inbox items across the user's active mailboxes.

        ``skip_mailbox_ids`` lets a background poller leave out mailboxes whose
        credentials are known to be rejected, so Exchange is not hit with a bad
        password again. ``auth_failed_mailbox_ids`` is an out-list that receives
        mailboxes rejected with MAIL_AUTH_INVALID during this call. A call with
        skipped mailboxes bypasses the shared cache in both directions: its
        payload is incomplete and must not be served to other readers.
        """
        safe_limit = max(1, min(50, int(limit or 20)))
        skipped = {_normalize_text(item) for item in (skip_mailbox_ids or ()) if _normalize_text(item)}
        use_cache = not skipped
        cached = (
            self._cache_get(
                user_id=int(user_id),
                bucket="notification_feed",
                extra=f"{safe_limit}:{int(bool(unread_only))}",
                mailbox_scope="aggregate",
            )
            if use_cache
            else None
        )
        if cached is not None:
            return cached

        wall_deadline = time.monotonic() + self.mailbox_fanout_wall_timeout_sec
        if deadline_monotonic is not None:
            try:
                wall_deadline = min(wall_deadline, float(deadline_monotonic))
            except Exception:
                pass

        user = user_service.get_by_id(int(user_id))
        rows: list[tuple[str, dict[str, Any]]] = []
        for row in self._list_user_mailboxes_rows(user_id=int(user_id), include_inactive=False):
            row_id = _normalize_text(row.get("id"))
            if row_id and row_id not in skipped:
                rows.append((row_id, row))

        listing_jobs = [
            (
                row_id,
                lambda row_id=row_id: self.list_messages(
                    user_id=int(user_id),
                    mailbox_id=row_id,
                    folder="inbox",
                    folder_scope="current",
                    unread_only=bool(unread_only),
                    limit=safe_limit,
                    offset=0,
                ),
            )
            for row_id, _row in rows
        ]
        listing_results, listing_errors, listing_timed_out, wall_deadline_exceeded = self._run_mailbox_fanout(
            jobs=listing_jobs,
            wall_timeout_sec=self.mailbox_fanout_wall_timeout_sec,
            per_mailbox_timeout_sec=self.mailbox_fanout_mailbox_timeout_sec,
            max_workers=self.mailbox_fanout_workers,
            deadline_monotonic=wall_deadline,
        )

        items: list[dict[str, Any]] = []
        blocked = set(skipped)
        listing_failed_ids = set(listing_errors) | set(listing_timed_out)
        for row_id, row in rows:
            if row_id in listing_failed_ids:
                blocked.add(row_id)
                exc = listing_errors.get(row_id)
                if exc is not None:
                    resolved_code = (
                        self.classify_mail_error_code(str(exc))
                        or self.classify_mail_error_code(getattr(exc, "__cause__", None))
                        or str(getattr(exc, "code", "") or "").strip()
                    )
                    if resolved_code == "MAIL_AUTH_INVALID" and auth_failed_mailbox_ids is not None:
                        auth_failed_mailbox_ids.append(row_id)
                continue
            listing = listing_results.get(row_id)
            if listing is None:
                # Defensive truthfulness: a missing worker result is incomplete,
                # never an empty mailbox.
                blocked.add(row_id)
                continue
            mailbox_entry = self._serialize_mailbox_entry(
                user=user or {},
                mailbox_row=row,
                unread_count=0,
                selected=False,
            )
            for item in (listing.get("items") or []):
                items.append(
                    {
                        "id": item.get("id"),
                        "internet_message_id": item.get("internet_message_id"),
                        "subject": item.get("subject"),
                        "sender": item.get("sender"),
                        "received_at": item.get("received_at"),
                        "is_read": bool(item.get("is_read")),
                        "has_attachments": bool(item.get("has_attachments")),
                        "body_preview": item.get("body_preview"),
                        "mailbox_id": row_id,
                        "mailbox_label": mailbox_entry.get("label"),
                        "mailbox_email": mailbox_entry.get("mailbox_email"),
                    }
                )
        items.sort(
            key=lambda item: (
                received_at_epoch(item.get("received_at")),
                str(item.get("received_at") or ""),
            ),
            reverse=True,
        )
        items = items[:safe_limit]

        unread_timed_out: set[str] = set()
        unread_failed: frozenset[str] = frozenset()
        cached_unread = (
            self._cached_unread_count(user_id=int(user_id), mailbox_scope="aggregate")
            if not blocked
            else None
        )
        if cached_unread is not None:
            total_unread = int(cached_unread)
        else:
            total_unread, unread_failed = self._aggregate_unread_count_tracked(
                user_id=int(user_id),
                skip_mailbox_ids=blocked,
                deadline_monotonic=wall_deadline,
                timed_out_mailbox_ids=unread_timed_out,
            )
            if use_cache and not blocked and not unread_failed:
                self._cache_set(
                    user_id=int(user_id),
                    bucket="unread_count",
                    mailbox_scope="aggregate",
                    value=int(total_unread),
                )

        incomplete_mailbox_ids = set(blocked) | set(unread_failed)
        deadline_exceeded = bool(wall_deadline_exceeded or listing_timed_out or unread_timed_out)
        payload = {
            "items": items,
            "total_unread": int(total_unread),
            "limit": safe_limit,
        }
        if incomplete_mailbox_ids or deadline_exceeded:
            # Truthfulness metadata is additive only for incomplete responses;
            # a complete feed keeps the exact pre-existing payload shape.
            payload.update(
                {
                    "partial": True,
                    "incomplete_mailboxes": sorted(incomplete_mailbox_ids),
                    "deadline_exceeded": deadline_exceeded,
                }
            )
        if not use_cache or incomplete_mailbox_ids:
            return payload
        return self._cache_set(
            user_id=int(user_id),
            bucket="notification_feed",
            extra=f"{safe_limit}:{int(bool(unread_only))}",
            value=payload,
            ttl_sec=max(10, min(self.mail_cache_ttl_sec, 30)),
            mailbox_scope="aggregate",
        )

    def get_bootstrap(
        self,
        *,
        user_id: int,
        mailbox_id: str | None = None,
        folder: str = "inbox",
        folder_scope: str = "current",
        limit: int | None = None,
    ) -> dict[str, Any]:
        safe_limit = max(10, min(100, int(limit or self.mail_bootstrap_default_limit)))
        normalized_folder = _normalize_text(folder, "inbox")
        normalized_scope = _normalize_text(folder_scope, "current")
        self._set_request_metric("singleflight_hit", 0)
        config_payload = self.get_my_config(user_id=int(user_id), mailbox_id=mailbox_id)
        resolved_mailbox_id = _normalize_text(config_payload.get("id") or config_payload.get("mailbox_id"))
        mailbox_items = self.list_user_mailboxes(
            user_id=int(user_id),
            include_inactive=True,
            include_unread=False,
            active_mailbox_id=resolved_mailbox_id or None,
        )
        preferences_payload = self.get_preferences(user_id=int(user_id))
        mail_requires_password = bool(config_payload.get("mail_requires_password"))
        mail_requires_relogin = bool(config_payload.get("mail_requires_relogin"))
        access_ready = bool(config_payload.get("mail_is_configured")) and not mail_requires_password and not mail_requires_relogin
        if not access_ready:
            return {
                "selected_mailbox": config_payload,
                "mailboxes": mailbox_items,
                "mailboxInfo": config_payload,
                "preferences": preferences_payload,
                "unread_count": 0,
                "folder_summary": {},
                "folder_tree": {"items": [], "favorites": []},
                "messages": {
                    "items": [],
                    "folder": normalized_folder,
                    "limit": safe_limit,
                    "offset": 0,
                    "total": 0,
                    "has_more": False,
                    "next_offset": None,
                    "search_limited": False,
                    "searched_window": 0,
                },
            }

        summary = self._cached_summary(user_id=int(user_id), mailbox_id=resolved_mailbox_id)
        tree = self._cached_tree(user_id=int(user_id), mailbox_id=resolved_mailbox_id)
        unread_count = self._cached_unread_count(user_id=int(user_id), mailbox_scope="aggregate")
        messages = self._cached_messages(
            user_id=int(user_id),
            mailbox_id=resolved_mailbox_id,
            folder=normalized_folder,
            folder_scope=normalized_scope,
            limit=safe_limit,
            offset=0,
            unread_only=False,
        )
        bootstrap_cache_hit = summary is not None and tree is not None and unread_count is not None and messages is not None
        self._set_request_metric("cache_hit", int(bool(bootstrap_cache_hit)))
        if not bootstrap_cache_hit:
            singleflight_key = self._singleflight_key(
                user_id=int(user_id),
                bucket="bootstrap",
                extra=f"{normalized_folder}|{normalized_scope}|{safe_limit}",
                mailbox_scope=resolved_mailbox_id,
            )

            def _produce() -> tuple[dict[str, dict[str, int]], dict[str, Any], int, dict[str, Any]]:
                next_summary = self._cached_summary(user_id=int(user_id), mailbox_id=resolved_mailbox_id)
                next_tree = self._cached_tree(user_id=int(user_id), mailbox_id=resolved_mailbox_id)
                next_unread_count = self._cached_unread_count(user_id=int(user_id), mailbox_scope="aggregate")
                next_messages = self._cached_messages(
                    user_id=int(user_id),
                    mailbox_id=resolved_mailbox_id,
                    folder=normalized_folder,
                    folder_scope=normalized_scope,
                    limit=safe_limit,
                    offset=0,
                    unread_only=False,
                )
                if next_summary is not None and next_tree is not None and next_unread_count is not None and next_messages is not None:
                    return next_summary, next_tree, int(next_unread_count or 0), next_messages

                mail_context = self._resolve_account_context(
                    user_id=int(user_id),
                    mailbox_id=resolved_mailbox_id,
                    require_password=True,
                )
                account = mail_context["account"]
                profile = mail_context["profile"]

                # Folder summary/tree, unread aggregation and the inbox head page are
                # independent Exchange round-trips — on a cold cache they run
                # concurrently over the same account (separate querysets, the same
                # pattern as the multi-folder search workers).
                def _summary_and_tree() -> tuple[dict[str, dict[str, int]], dict[str, Any]]:
                    resolved_summary = next_summary
                    if resolved_summary is None:
                        resolved_summary = self._list_folder_summary_from_account(account=account)
                    resolved_tree = next_tree
                    if resolved_tree is None:
                        resolved_tree = self._list_folder_tree_from_account(
                            user_id=int(user_id),
                            mailbox_id=resolved_mailbox_id or None,
                            account=account,
                            summary=resolved_summary,
                        )
                    return resolved_summary, resolved_tree

                def _unread() -> tuple[int, frozenset[str]]:
                    # A cached summary gives the inbox unread for free; otherwise
                    # count it on the shared account and let the aggregator fall
                    # back to its own per-mailbox path when that call fails.
                    inbox_unread: int | None = self._inbox_unread_from_summary(next_summary)
                    if inbox_unread is None:
                        try:
                            inbox_unread = self._get_unread_count_from_account(account=account)
                        except Exception:
                            inbox_unread = None
                    return self._aggregate_unread_count_tracked(
                        user_id=int(user_id),
                        current_mailbox_id=resolved_mailbox_id,
                        current_inbox_unread=inbox_unread,
                    )

                def _messages() -> dict[str, Any]:
                    return self._list_messages_from_account(
                        account=account,
                        mailbox_id=resolved_mailbox_id or None,
                        mailbox_email=_normalize_text(profile.get("email")),
                        folder=normalized_folder,
                        folder_scope=normalized_scope,
                        limit=safe_limit,
                        offset=0,
                    )

                jobs: list[tuple[str, Any]] = []
                if next_summary is None or next_tree is None:
                    jobs.append(("summary_tree", _summary_and_tree))
                if next_unread_count is None:
                    jobs.append(("unread", _unread))
                if next_messages is None:
                    jobs.append(("messages", _messages))

                results: dict[str, Any] = {}
                errors: dict[str, BaseException] = {}

                def _guarded(name: str, fn: Any):
                    def _run() -> None:
                        try:
                            results[name] = fn()
                        except BaseException as exc:
                            errors[name] = exc
                    return _run

                if len(jobs) > 1:
                    threads = [
                        Thread(target=_guarded(name, fn), name=f"mail-bootstrap-{name}", daemon=True)
                        for name, fn in jobs
                    ]
                    for thread in threads:
                        thread.start()
                    for thread in threads:
                        thread.join()
                else:
                    for name, fn in jobs:
                        _guarded(name, fn)()
                # Errors surface in the original call order regardless of finish order.
                for name, _fn in jobs:
                    if name in errors:
                        raise errors[name]
                if "summary_tree" in results:
                    resolved_summary, resolved_tree = results["summary_tree"]
                    if next_summary is None:
                        next_summary = self._cache_set(
                            user_id=int(user_id),
                            bucket="folder_summary",
                            value=resolved_summary,
                            mailbox_scope=resolved_mailbox_id,
                        )
                    if next_tree is None:
                        next_tree = self._cache_set(
                            user_id=int(user_id),
                            bucket="folder_tree",
                            value=resolved_tree,
                            mailbox_scope=resolved_mailbox_id,
                        )
                if "unread" in results:
                    total_unread, failed_mailbox_ids = results["unread"]
                    if failed_mailbox_ids:
                        next_unread_count = int(total_unread)
                    else:
                        next_unread_count = self._cache_set(
                            user_id=int(user_id),
                            bucket="unread_count",
                            mailbox_scope="aggregate",
                            value=int(total_unread),
                        )
                if "messages" in results:
                    next_messages = self._cache_set(
                        user_id=int(user_id),
                        bucket="messages",
                        extra=f"{normalized_folder}|{normalized_scope}|{safe_limit}|0|0",
                        value=results["messages"],
                        mailbox_scope=resolved_mailbox_id,
                    )
                return next_summary, next_tree, int(next_unread_count or 0), next_messages

            summary, tree, unread_count, messages = self._run_singleflight(
                key=singleflight_key,
                producer=_produce,
            )
        return {
            "selected_mailbox": config_payload,
            "mailboxes": mailbox_items,
            "mailboxInfo": config_payload,
            "preferences": preferences_payload,
            "unread_count": int(unread_count or 0),
            "folder_summary": summary,
            "folder_tree": tree,
            "messages": messages,
        }

    def list_conversations(
        self,
        *,
        user_id: int,
        mailbox_id: str | None = None,
        folder: str = "inbox",
        folder_scope: str = "current",
        limit: int = 50,
        offset: int = 0,
        q: str = "",
        unread_only: bool = False,
        has_attachments: bool = False,
        date_from: str = "",
        date_to: str = "",
        from_filter: str = "",
        to_filter: str = "",
        subject_filter: str = "",
        body_filter: str = "",
        importance: str = "",
    ) -> dict[str, Any]:
        self._set_request_metric("singleflight_hit", 0)
        mail_context = self._resolve_account_context(
            user_id=int(user_id),
            mailbox_id=mailbox_id,
            require_password=True,
        )
        result = self._conversation_payloads.list_conversations(
            account=mail_context["account"],
            folder=folder,
            folder_scope=folder_scope,
            limit=limit,
            offset=offset,
            unread_only=bool(unread_only),
            filters={
                "query_text": _normalize_text(q).lower(),
                "has_attachments": bool(has_attachments),
                "date_from": _parse_date_filter(date_from),
                "date_to": _parse_date_filter(date_to),
                "from_filter": _normalize_text(from_filter).lower(),
                "to_filter": _normalize_text(to_filter).lower(),
                "subject_filter": _normalize_text(subject_filter).lower(),
                "body_filter": _normalize_text(body_filter).lower(),
                "importance_filter": _normalize_text(importance).lower(),
            },
        )
        self._set_request_metric("searched_window", result.searched_window)
        self._set_request_metric("search_limited", int(result.search_limited))
        self._set_request_metric("folders_skipped", int(result.skipped_folders))
        return result.payload

    def get_conversation(
        self,
        *,
        user_id: int,
        mailbox_id: str | None = None,
        conversation_id: str,
        folder: str = "inbox",
        folder_scope: str = "current",
    ) -> dict[str, Any]:
        conversation_key = _normalize_text(conversation_id)
        if not conversation_key:
            raise MailServiceError("Conversation id is required")
        resolved_mailbox_id = _normalize_text(
            self._resolve_mail_profile(
                user_id=int(user_id),
                mailbox_id=mailbox_id,
                require_password=False,
            ).get("mailbox_id")
        )
        self._set_request_metric("singleflight_hit", 0)
        cached = self._cached_conversation_detail(
            user_id=int(user_id),
            mailbox_id=resolved_mailbox_id,
            conversation_id=conversation_key,
            folder=folder,
            folder_scope=folder_scope,
        )
        if cached is not None and cached.get("conversation_complete") is True:
            self._set_request_metric("cache_hit", 1)
            return cached
        self._set_request_metric("cache_hit", 0)
        normalized_folder = _normalize_text(folder, "inbox")
        normalized_scope = _normalize_text(folder_scope, "current")
        singleflight_key = self._singleflight_key(
            user_id=int(user_id),
            bucket="conversation_detail",
            extra=f"{conversation_key}|{normalized_folder}|{normalized_scope}",
            mailbox_scope=resolved_mailbox_id,
        )

        def _produce() -> dict[str, Any]:
            mail_context = self._resolve_account_context(
                user_id=int(user_id),
                mailbox_id=resolved_mailbox_id,
                require_password=True,
            )
            profile = mail_context["profile"]
            account = mail_context["account"]
            resolved_conversation_key, items_raw, _last_folder_key = self._find_conversation_items(
                account=account,
                conversation_id=conversation_key,
                folder=normalized_folder,
                folder_scope=normalized_scope,
                require_complete=True,
            )
            items = [
                self._serialize_message_detail(
                    item=item,
                    folder_key=item_folder_key,
                    mailbox_id=resolved_mailbox_id,
                    mailbox_email=profile["email"],
                    include_inline_data_urls=True,
                    inline_embed_budget=self._INLINE_ATTACHMENT_EMBED_TOTAL_MAX,
                )
                for item, item_folder_key in self._hydrate_conversation_items(
                    account=account,
                    items_raw=items_raw,
                )
            ]
            payload = self._conversation_payloads.conversation_detail_payload(
                conversation_id=resolved_conversation_key,
                items=items,
            )
            payload["conversation_complete"] = True
            return self._cache_set(
                user_id=int(user_id),
                bucket="conversation_detail",
                extra=f"{resolved_conversation_key}|{normalized_folder}|{normalized_scope}",
                value=payload,
                mailbox_scope=resolved_mailbox_id,
            )

        return self._run_singleflight(key=singleflight_key, producer=_produce)

    def save_draft(
        self,
        *,
        user_id: int,
        mailbox_id: str | None = None,
        draft_id: str = "",
        compose_mode: str = "draft",
        to: list[str] | None = None,
        cc: list[str] | None = None,
        bcc: list[str] | None = None,
        subject: str = "",
        body: str = "",
        is_html: bool = True,
        reply_to_message_id: str = "",
        forward_message_id: str = "",
        retain_existing_attachments: list[str] | None = None,
        attachments: list[tuple[str, bytes]] | None = None,
        forward_attachment_refs: list[str] | None = None,
    ) -> dict[str, Any]:
        safe_attachments = attachments or []
        self._validate_outgoing_attachments_dynamic(safe_attachments)
        try:
            draft_plan = build_draft_upsert_plan(
                mailbox_id=mailbox_id,
                draft_id=draft_id,
                compose_mode=compose_mode,
                to=to,
                cc=cc,
                bcc=bcc,
                subject=subject,
                body=body,
                is_html=is_html,
                reply_to_message_id=reply_to_message_id,
                forward_message_id=forward_message_id,
                retain_existing_attachments=retain_existing_attachments,
                attachment_id_resolver=self.resolve_attachment_id,
                mailbox_id_from_message=lambda value: self._resolve_mailbox_id_from_message(message_id=value),
                mailbox_scope_resolver=self._resolve_mailbox_scope,
            )
        except ComposeValidationError as exc:
            raise MailServiceError(str(exc)) from exc
        profile = self._resolve_mail_profile(user_id=int(user_id), mailbox_id=draft_plan.effective_mailbox_id, require_password=True)
        resolved_mailbox_id = _normalize_text(profile.get("mailbox_id"))
        account = self._create_account(
            email=profile["email"],
            login=profile["login"],
            password=profile["password"],
        )

        draft_exchange_id = ""
        if draft_id:
            folder_key, draft_exchange_id, encoded_mailbox_id = self._decode_message_ref(draft_id)
            if folder_key != "drafts":
                raise MailServiceError("Draft id must point to drafts folder")
            resolved_mailbox_id = self._resolve_mailbox_scope(resolved_mailbox_id, encoded_mailbox_id)

        try:
            draft_item = self._draft_lifecycle.upsert_draft(
                account=account,
                draft_plan=draft_plan,
                attachments=safe_attachments,
                draft_exchange_id=draft_exchange_id,
            )
            draft_exchange_id = _normalize_text(getattr(draft_item, "id", ""))
            self._save_draft_context(
                user_id=int(user_id),
                mailbox_id=resolved_mailbox_id,
                draft_exchange_id=draft_exchange_id,
                compose_mode=draft_plan.compose_mode,
                reply_to_message_id=draft_plan.reply_to_message_id or None,
                forward_message_id=draft_plan.forward_message_id or None,
                compose_mailbox_id=resolved_mailbox_id or None,
                forward_attachment_refs=forward_attachment_refs,
            )
            detail = self._serialize_message_detail(
                item=draft_item,
                folder_key="drafts",
                mailbox_id=resolved_mailbox_id,
                mailbox_email=profile["email"],
                draft_context=self._get_draft_context(
                    user_id=int(user_id),
                    mailbox_id=resolved_mailbox_id,
                    draft_exchange_id=draft_exchange_id,
                ),
            )
            self.invalidate_user_cache(
                user_id=int(user_id),
                prefixes=("folder_summary", "folder_tree", "messages", "bootstrap", "message_detail", "conversation_detail"),
            )
            return {
                "ok": True,
                "draft_id": detail["id"],
                "saved_at": _utc_now_iso(),
                "attachments": detail["attachments"],
                "message": detail,
            }
        except MailDraftAttachmentsUnavailable as exc:
            raise MailServiceError(str(exc), status_code=409) from exc
        except MailDraftLifecycleError as exc:
            raise MailServiceError(f"Failed to save draft: {exc}") from exc

    def delete_draft(self, *, user_id: int, mailbox_id: str | None = None, draft_id: str) -> dict[str, Any]:
        folder_key, exchange_id, encoded_mailbox_id = self._decode_message_ref(draft_id)
        if folder_key != "drafts":
            raise MailServiceError("Draft id must point to drafts folder")
        profile = self._resolve_mail_profile(
            user_id=int(user_id),
            mailbox_id=self._resolve_mailbox_scope(mailbox_id, encoded_mailbox_id),
            require_password=True,
        )
        resolved_mailbox_id = _normalize_text(profile.get("mailbox_id"))
        account = self._create_account(
            email=profile["email"],
            login=profile["login"],
            password=profile["password"],
        )
        try:
            self._draft_lifecycle.delete_draft(account=account, draft_exchange_id=exchange_id)
            self._delete_draft_context(mailbox_id=resolved_mailbox_id, draft_exchange_id=exchange_id)
            self.invalidate_user_cache(
                user_id=int(user_id),
                prefixes=("folder_summary", "folder_tree", "messages", "bootstrap", "message_detail", "conversation_detail"),
            )
            return {"ok": True, "draft_id": draft_id}
        except MailDraftLifecycleError as exc:
            raise MailServiceError(f"Failed to delete draft: {exc}") from exc

    def download_attachment(
        self,
        *,
        user_id: int,
        mailbox_id: str | None = None,
        message_id: str,
        attachment_ref: str,
    ) -> tuple[str, str, bytes]:
        normalized_attachment_ref = _normalize_text(attachment_ref)
        attachment_id = self.resolve_attachment_id(normalized_attachment_ref)
        resolved_profile = self._resolve_mail_profile(
            user_id=int(user_id),
            mailbox_id=self._resolve_mailbox_scope(
                mailbox_id,
                self._resolve_mailbox_id_from_message(message_id=message_id),
                self._resolve_mailbox_id_from_attachment(attachment_ref=normalized_attachment_ref),
            ),
            require_password=False,
        )
        resolved_mailbox_id = _normalize_text(resolved_profile.get("mailbox_id"))
        cached = self._cached_attachment_content(
            user_id=int(user_id),
            mailbox_id=resolved_mailbox_id,
            message_id=message_id,
            attachment_id=attachment_id,
        )
        if cached is not None:
            self._set_request_metric("cache_hit", 1)
            return cached
        self._set_request_metric("cache_hit", 0)
        folder_key, exchange_id, _encoded_mailbox_id = self._decode_message_ref(message_id)
        mail_context = self._resolve_account_context(
            user_id=int(user_id),
            mailbox_id=resolved_mailbox_id,
            require_password=True,
        )
        account = mail_context["account"]
        _folder_obj, _folder_key, item = self._locate_message_item(
            account,
            folder_key=folder_key,
            exchange_id=exchange_id,
            only_fields=("attachments",),
        )

        try:
            payload = self._mail_attachment_download().payload_from_item(
                item=item,
                attachment_id=attachment_id,
                account=account,
                extract_attachment_id=self._extract_attachment_raw_id,
                build_payload=self._build_attachment_download_payload,
            )
        except MailAttachmentDownloadError as exc:
            raise MailServiceError(str(exc)) from exc
        except MailServiceError:
            raise
        except Exception as exc:
            raise MailServiceError(f"Failed to download attachment: {exc}") from exc

        cache_policy = self._cache_policy("attachment_content")
        if should_cache_attachment_payload(payload, max_entry_bytes=cache_policy.max_entry_bytes):
            return self._cache_set(
                user_id=int(user_id),
                bucket="attachment_content",
                extra=f"{_normalize_text(message_id)}|{_normalize_text(attachment_id)}",
                value=payload,
                mailbox_scope=resolved_mailbox_id,
            )
        self._set_request_metric("attachment_cache_skip", 1)
        return payload

    def get_attachment_preview(
        self,
        *,
        user_id: int,
        mailbox_id: str | None = None,
        message_id: str,
        attachment_ref: str,
    ) -> dict[str, Any]:
        from backend.services.document_preview_job_service import (
            PREVIEW_SCOPE_MAIL,
            document_preview_job_service,
        )

        preview_pdf_path = (
            f"/api/v1/mail/messages/{quote(_normalize_text(message_id), safe='')}"
            f"/attachments/{quote(_normalize_text(attachment_ref), safe='')}/preview/pdf"
        )
        if mailbox_id:
            preview_pdf_path = f"{preview_pdf_path}?mailbox_id={quote(_normalize_text(mailbox_id), safe='')}"
        return document_preview_job_service.get_state(
            scope=PREVIEW_SCOPE_MAIL,
            owner_user_id=int(user_id),
            source_payload={
                "message_id": message_id,
                "attachment_ref": attachment_ref,
                "mailbox_id": mailbox_id,
            },
            preview_url=preview_pdf_path,
        )

    def download_attachment_preview_pdf(
        self,
        *,
        user_id: int,
        mailbox_id: str | None = None,
        message_id: str,
        attachment_ref: str,
    ) -> dict[str, Any]:
        from backend.services.document_preview_job_service import (
            PREVIEW_SCOPE_MAIL,
            document_preview_job_service,
        )

        preview_pdf_path = (
            f"/api/v1/mail/messages/{quote(_normalize_text(message_id), safe='')}"
            f"/attachments/{quote(_normalize_text(attachment_ref), safe='')}/preview/pdf"
        )
        if mailbox_id:
            preview_pdf_path = f"{preview_pdf_path}?mailbox_id={quote(_normalize_text(mailbox_id), safe='')}"
        return document_preview_job_service.get_ready_artifact(
            scope=PREVIEW_SCOPE_MAIL,
            owner_user_id=int(user_id),
            source_payload={
                "message_id": message_id,
                "attachment_ref": attachment_ref,
                "mailbox_id": mailbox_id,
            },
            preview_url=preview_pdf_path,
        )

    def _log_message(
        self,
        *,
        message_id: str,
        user_id: int,
        username: str,
        direction: str,
        folder_hint: str,
        subject: str,
        recipients: list[str],
        status: str,
        exchange_item_id: Optional[str] = None,
        error_text: Optional[str] = None,
    ) -> None:
        self._metadata_store.log_message(
            message_id=message_id,
            user_id=int(user_id),
            username=username,
            direction=direction,
            folder_hint=folder_hint,
            subject=subject,
            recipients=recipients,
            status=status,
            exchange_item_id=exchange_item_id,
            error_text=error_text,
        )

    def _claim_send_idempotency(
        self,
        *,
        user_id: int,
        mailbox_id: str,
        idempotency_key: str,
        to: list[str],
        cc: list[str],
        bcc: list[str],
        subject: str,
        body: str,
        is_html: bool,
        reply_to_message_id: str,
        forward_message_id: str,
        draft_id: str,
        retain_existing_attachments: list[str] | None,
        forward_attachment_refs: list[str] | None,
        attachments: list[tuple[str, bytes]],
        require_idempotency: bool = False,
    ) -> MailSendIdempotencyClaim | None:
        if not require_idempotency and not mail_send_idempotency_enabled():
            return None
        key = _normalize_text(idempotency_key)
        if not key:
            return None
        if len(key) < 8 or len(key) > 128:
            raise MailServiceError(
                "Idempotency-Key must be 8-128 characters",
                code="MAIL_IDEMPOTENCY_KEY_INVALID",
                status_code=400,
            )
        database_url = str(getattr(self, "_database_url", None) or "").strip() or None
        if not database_url:
            raise MailServiceError(
                "Идемпотентная отправка недоступна: нет APP_DATABASE_URL.",
                code="MAIL_IDEMPOTENCY_UNAVAILABLE",
                status_code=503,
            )
        payload_hash = hash_mail_send_payload(
            mailbox_id=mailbox_id,
            to=to,
            cc=cc,
            bcc=bcc,
            subject=subject,
            body=body,
            is_html=is_html,
            reply_to_message_id=reply_to_message_id,
            forward_message_id=forward_message_id,
            draft_id=draft_id,
            retain_existing_attachments=retain_existing_attachments,
            forward_attachment_refs=forward_attachment_refs,
            attachments=attachments,
        )
        return MailSendIdempotencyStore(database_url).claim(
            user_id=int(user_id),
            mailbox_id=mailbox_id,
            idempotency_key=key,
            request_payload_hash=payload_hash,
        )

    def _apply_send_idempotency_claim(self, claim: MailSendIdempotencyClaim | None) -> dict[str, Any] | None:
        if claim is None or claim.action == "proceed":
            return None
        if claim.action == "replay":
            return dict(claim.result or {"ok": True})
        if claim.action == "conflict":
            raise MailServiceError(
                "Этот ключ отправки уже использован для другого письма.",
                code="MAIL_IDEMPOTENCY_CONFLICT",
                status_code=409,
            )
        if claim.action == "in_flight":
            raise MailServiceError(
                "Отправка этого письма уже выполняется.",
                code="MAIL_SEND_IN_FLIGHT",
                status_code=409,
            )
        if claim.action == "unknown":
            raise MailServiceError(
                "Статус отправки неизвестен. Повторная отправка этим ключом заблокирована.",
                code="MAIL_SEND_UNKNOWN",
                status_code=409,
            )
        raise MailServiceError(
            "Статус отправки неизвестен. Повторная отправка этим ключом заблокирована.",
            code="MAIL_SEND_UNKNOWN",
            status_code=409,
        )

    def _complete_send_idempotency(
        self,
        claim: MailSendIdempotencyClaim | None,
        *,
        status: str,
        result: dict[str, Any] | None = None,
        error_code: str | None = None,
    ) -> None:
        if claim is None or claim.action != "proceed" or not claim.row_id:
            return
        database_url = str(getattr(self, "_database_url", None) or "").strip() or None
        if not database_url:
            return
        store = MailSendIdempotencyStore(database_url)
        try:
            if status == "sent":
                store.complete_sent(claim.row_id, result)
            elif status == "unknown":
                store.complete_unknown(claim.row_id, error_code=error_code)
            else:
                store.complete_failed(claim.row_id, error_code=error_code)
        except Exception:
            logger.warning(
                "Mail send idempotency complete failed: row_id=%s status=%s",
                claim.row_id,
                status,
                exc_info=True,
            )

    def send_message(
        self,
        *,
        user_id: int,
        mailbox_id: str | None = None,
        to: list[str],
        cc: list[str] | None = None,
        bcc: list[str] | None = None,
        subject: str,
        body: str,
        is_html: bool = True,
        attachments: list[tuple[str, bytes]] = None,
        reply_to_message_id: str = "",
        forward_message_id: str = "",
        draft_id: str = "",
        retain_existing_attachments: list[str] | None = None,
        forward_attachment_refs: list[str] | None = None,
        idempotency_key: str = "",
        require_idempotency: bool = False,
    ) -> dict[str, Any]:
        try:
            recipient_set = build_recipient_set(to=to, cc=cc, bcc=bcc, require_to=True)
        except ComposeValidationError as exc:
            raise MailServiceError(str(exc)) from exc
        safe_attachments = list(attachments or [])
        self._validate_outgoing_attachments_dynamic(safe_attachments)
        safe_forward_attachment_refs = None
        if forward_attachment_refs is not None:
            safe_forward_attachment_refs = [
                _normalize_text(token) for token in forward_attachment_refs if _normalize_text(token)
            ]
            if len(safe_forward_attachment_refs) > 200:
                raise MailServiceError(
                    "Too many forward attachment references",
                    code="MAIL_FORWARD_REFS_INVALID",
                )
        effective_mailbox_id = self._resolve_outbound_mailbox_id(
            mailbox_id=mailbox_id,
            draft_id=draft_id,
            reply_to_message_id=reply_to_message_id,
            forward_message_id=forward_message_id,
        )
        send_claim = self._claim_send_idempotency(
            user_id=int(user_id),
            mailbox_id=effective_mailbox_id,
            idempotency_key=idempotency_key,
            require_idempotency=require_idempotency,
            to=recipient_set.to,
            cc=recipient_set.cc,
            bcc=recipient_set.bcc,
            subject=subject,
            body=body,
            is_html=is_html,
            reply_to_message_id=reply_to_message_id,
            forward_message_id=forward_message_id,
            draft_id=draft_id,
            retain_existing_attachments=retain_existing_attachments,
            forward_attachment_refs=safe_forward_attachment_refs,
            attachments=safe_attachments,
        )
        replayed = self._apply_send_idempotency_claim(send_claim)
        if replayed is not None:
            return replayed
        try:
            profile = self._resolve_mail_profile(
                user_id=int(user_id),
                mailbox_id=effective_mailbox_id,
                require_password=True,
            )
            resolved_mailbox_id = _normalize_text(profile.get("mailbox_id"))
            account = self._create_account(
                email=profile["email"],
                login=profile["login"],
                password=profile["password"],
            )
        except Exception as exc:
            self._complete_send_idempotency(send_claim, status="failed", error_code="MAIL_SEND_FAILED")
            if isinstance(exc, MailServiceError):
                raise
            raise MailServiceError(f"Failed to send message: {exc}") from exc
        try:
            send_plan = build_outbound_send_plan(
                mailbox_id=effective_mailbox_id,
                draft_id=draft_id,
                to=recipient_set.to,
                cc=recipient_set.cc,
                bcc=recipient_set.bcc,
                subject=subject,
                body=body,
                signature=profile["signature"],
                is_html=is_html,
                reply_to_message_id=reply_to_message_id,
                forward_message_id=forward_message_id,
                mailbox_id_from_message=lambda value: self._resolve_mailbox_id_from_message(message_id=value),
                mailbox_scope_resolver=self._resolve_mailbox_scope,
            )
        except ComposeValidationError as exc:
            self._complete_send_idempotency(send_claim, status="failed", error_code="MAIL_COMPOSE_INVALID")
            raise MailServiceError(str(exc)) from exc

        message_id = _normalize_text(base64.urlsafe_b64encode(os.urandom(12)).decode("utf-8"))
        recipients = send_plan.recipients.to
        cc_recipients = send_plan.recipients.cc
        bcc_recipients = send_plan.recipients.bcc
        final_subject = send_plan.subject

        try:
            msg = self._mail_send_pipeline().send(
                account=account,
                send_plan=send_plan,
                attachments=safe_attachments,
                internet_message_id=_normalize_text(
                    getattr(send_claim, "internet_message_id", None) if send_claim is not None else ""
                ),
                retain_existing_attachments=retain_existing_attachments,
                forward_attachment_refs=safe_forward_attachment_refs,
                decode_message_id=self._decode_message_id,
                resolve_folder=self._resolve_folder,
                locate_message_item=self._locate_message_item,
                collect_forwarded_attachments=self._collect_forwarded_attachments,
                collect_draft_attachments=self._collect_draft_attachments,
                item_message_id=self._item_message_id,
                resolve_attachment_id=self.resolve_attachment_id,
                validate_attachments=self._validate_outgoing_attachments_dynamic,
            )
        except MailSendPipelineError as exc:
            error_code = _normalize_text(getattr(exc, "code", None), "MAIL_SEND_FAILED")
            outcome_unknown = error_code == "MAIL_SEND_OUTCOME_UNKNOWN"
            self._complete_send_idempotency(
                send_claim,
                status="unknown" if outcome_unknown else "failed",
                error_code=error_code,
            )
            if error_code == "MAIL_EXCHANGELIB_MISSING":
                raise MailServiceError("exchangelib package is not installed") from exc
            try:
                self._log_message(
                    message_id=message_id,
                    user_id=int(profile["user"]["id"]),
                    username=_normalize_text(profile["user"].get("username")),
                    direction="outgoing",
                    folder_hint="sent",
                    subject=final_subject,
                    recipients=recipients,
                    status="unknown" if outcome_unknown else "failed",
                    error_text=str(exc),
                )
            except Exception:
                # A local log failure must never change the delivery outcome.
                logger.warning("Mail send error log unavailable: code=%s", error_code)
            if outcome_unknown:
                raise MailServiceError(
                    f"Failed to confirm message delivery (the message may have been sent; check Sent items): {exc}",
                    code="MAIL_SEND_UNKNOWN",
                ) from exc
            if error_code == "MAIL_SEND_SOURCE_UNAVAILABLE":
                raise MailServiceError(str(exc), code=error_code, status_code=409) from exc
            raise MailServiceError(f"Failed to send message: {exc}") from exc

        # Exchange already accepted the message. Local bookkeeping below must
        # never downgrade the outcome to a failure: a false "not sent" invites
        # the user to send a duplicate (MAIL-13).
        if draft_id:
            try:
                self.delete_draft(user_id=int(user_id), mailbox_id=resolved_mailbox_id, draft_id=draft_id)
            except Exception:
                logger.warning("Mail draft cleanup failed after send: draft_id=%s", draft_id)
        try:
            self._log_message(
                message_id=message_id,
                user_id=int(profile["user"]["id"]),
                username=_normalize_text(profile["user"].get("username")),
                direction="outgoing",
                folder_hint="sent",
                subject=final_subject,
                recipients=recipients,
                status="sent",
                exchange_item_id=_normalize_text(getattr(msg, "id", "")) or None,
            )
        except Exception:
            logger.warning("Mail post-send log write failed", exc_info=True)
        try:
            self.invalidate_user_cache(
                user_id=int(user_id),
                prefixes=("folder_summary", "folder_tree", "messages", "notification_feed", "bootstrap", "message_detail", "conversation_detail"),
            )
        except Exception:
            logger.warning("Mail post-send cache invalidation failed", exc_info=True)
        result = {
            "ok": True,
            "message_id": message_id,
            "subject": final_subject,
            "recipients": recipients,
            "cc": cc_recipients,
            "bcc": bcc_recipients,
            "mailbox_id": _normalize_text(profile.get("mailbox_id")) or None,
            "mailbox_email": _normalize_text(profile.get("email")) or None,
        }
        self._complete_send_idempotency(send_claim, status="sent", result=result)
        return result

    @classmethod
    def _normalize_field_options(cls, value: Any) -> list[str]:
        try:
            return normalize_field_options(value)
        except TemplateValidationError as exc:
            raise MailServiceError(str(exc)) from exc

    @classmethod
    def _normalize_template_field(cls, raw_field: Any, index: int = 0) -> dict[str, Any]:
        try:
            return normalize_template_field(raw_field, index)
        except TemplateValidationError as exc:
            raise MailServiceError(str(exc)) from exc

    @classmethod
    def _normalize_template_fields(cls, raw_fields: Any) -> list[dict[str, Any]]:
        try:
            return normalize_template_fields(raw_fields)
        except TemplateValidationError as exc:
            raise MailServiceError(str(exc)) from exc

    @classmethod
    def _parse_template_fields_json(cls, raw_json: str) -> list[dict[str, Any]]:
        try:
            return parse_template_fields_json(raw_json)
        except (TemplateStoreError, TemplateValidationError) as exc:
            raise MailServiceError(str(exc)) from exc

    def _migrate_legacy_template_fields(self) -> None:
        self._template_store.migrate_legacy_template_fields(logger=logger)

    @staticmethod
    def _value_to_template_string(value: Any) -> str:
        return value_to_template_string(value)

    @classmethod
    def _render_template(cls, text: str, values: dict[str, Any]) -> str:
        return render_template(text, values)

    @classmethod
    def _coerce_field_value(cls, field: dict[str, Any], raw_value: Any) -> Any:
        try:
            return coerce_field_value(field, raw_value)
        except TemplateValidationError as exc:
            raise MailServiceError(str(exc)) from exc

    @classmethod
    def _validate_template_values(cls, template_fields: list[dict[str, Any]], values: dict[str, Any]) -> dict[str, Any]:
        try:
            return validate_template_values(template_fields, values)
        except TemplateValidationError as exc:
            raise MailServiceError(str(exc)) from exc

    @classmethod
    def _validate_attachments_limits(
        cls,
        attachments: list[tuple[str, bytes]],
        *,
        max_files: int,
        max_file_size: int,
        max_total_size: int,
    ) -> None:
        try:
            validate_attachments_limits(
                attachments,
                AttachmentLimits(
                    max_files=int(max_files),
                    max_file_size=int(max_file_size),
                    max_total_size=int(max_total_size),
                ),
            )
        except AttachmentLimitError as exc:
            raise MailPayloadTooLargeError(str(exc)) from exc

    @classmethod
    def _validate_it_attachments(cls, attachments: list[tuple[str, bytes]]) -> None:
        cls._validate_attachments_limits(
            attachments,
            max_files=cls._MAX_IT_FILES,
            max_file_size=cls._MAX_IT_FILE_SIZE,
            max_total_size=cls._MAX_IT_TOTAL_SIZE,
        )

    @classmethod
    def _validate_outgoing_attachments(cls, attachments: list[tuple[str, bytes]]) -> None:
        cls._validate_attachments_limits(
            attachments,
            max_files=cls._MAX_MAIL_FILES,
            max_file_size=cls._MAX_MAIL_FILE_SIZE,
            max_total_size=cls._MAX_MAIL_TOTAL_SIZE,
        )

    def _validate_outgoing_attachments_dynamic(self, attachments: list[Any]) -> None:
        regular: list[tuple[str, bytes]] = []
        inline_count = 0
        inline_total_size = 0
        for item in (attachments or []):
            if isinstance(item, tuple):
                name = str(item[0] if item else "attachment.bin")
                content = item[1] if len(item) > 1 else b""
            else:
                name = _normalize_text(getattr(item, "filename", "attachment.bin"), "attachment.bin")
                content = getattr(item, "content", b"") or b""
                if bool(getattr(item, "is_inline", False)):
                    inline_count += 1
                    inline_total_size += len(content)
                    if len(content) > self.max_mail_file_size:
                        raise MailPayloadTooLargeError(
                            f"Inline attachment '{name}' exceeds "
                            f"{self.max_mail_file_size // (1024 * 1024)}MB limit"
                        )
                    continue
            regular.append((name, content))
        self._validate_attachments_limits(
            regular,
            max_files=self.max_mail_files,
            max_file_size=self.max_mail_file_size,
            max_total_size=self.max_mail_total_size,
        )
        if inline_count > self._MAX_MAIL_INLINE_PARTS:
            raise MailPayloadTooLargeError(
                f"Too many inline images. Maximum is {self._MAX_MAIL_INLINE_PARTS}"
            )
        regular_total_size = sum(len(content or b"") for _, content in regular)
        if regular_total_size + inline_total_size > self.max_mail_total_size:
            raise MailPayloadTooLargeError(
                f"Total attachment size exceeds {self.max_mail_total_size // (1024 * 1024)}MB limit"
            )

    def _search_local_user_contacts(self, query: str) -> list[dict[str, str]]:
        normalized_query = _normalize_text(query).lower()
        if len(normalized_query) < 2:
            return []
        terms = [item for item in re.split(r"\s+", normalized_query) if item]
        contacts: list[dict[str, str]] = []
        seen: set[str] = set()
        for user in user_service.list_users():
            email = _normalize_text(user.get("mailbox_email") or user.get("email")).lower()
            if not email:
                continue
            name = _normalize_text(user.get("full_name") or user.get("username") or email)
            haystack = " ".join(
                [
                    name,
                    _normalize_text(user.get("username")),
                    email,
                    _normalize_text(user.get("mailbox_login")),
                ]
            ).lower()
            if terms and not all(term in haystack for term in terms):
                continue
            if email in seen:
                continue
            seen.add(email)
            contacts.append({"name": name, "email": email, "source": "itinvent_users"})
            if len(contacts) >= 25:
                break
        return contacts

    @staticmethod
    def _is_gal_no_results(value: Any) -> bool:
        return value.__class__.__name__ == "ErrorNameResolutionNoResults"

    @staticmethod
    def _serialize_gal_contact(value: Any) -> dict[str, str] | None:
        email = _normalize_text(getattr(value, "email_address", None)).lower()
        if not email:
            return None
        name = _normalize_text(getattr(value, "name", None))
        return {"name": name or email, "email": email, "source": "exchange_gal"}

    def search_contacts(self, user_id: int, q: str, mailbox_id: str | None = None) -> list[dict[str, str]]:
        query = _normalize_text(q)
        if len(query) < 2:
            return []

        contacts: list[dict[str, str]] = []
        seen: set[str] = set()
        try:
            profile = self._resolve_mail_profile(user_id=int(user_id), mailbox_id=mailbox_id, require_password=True)
            account = self._create_account(
                email=profile["email"],
                login=profile["login"],
                password=profile["password"]
            )
            # resolve_names is a protocol-level service and reads config.version
            # directly — prime the lazy version guess on the fresh account first.
            getattr(account, "version", None)
            # resolve_names searches in GAL and personal contacts
            results = account.protocol.resolve_names(
                names=[query], 
                search_scope='ActiveDirectory', 
                return_full_contact_data=False
            )
            for item in results:
                if self._is_gal_no_results(item):
                    continue
                contact = self._serialize_gal_contact(item)
                if not contact:
                    continue
                email = _normalize_text(contact.get("email")).lower()
                if email and email not in seen:
                    seen.add(email)
                    contacts.append(contact)
            if contacts:
                return contacts
        except Exception as exc:
            if not self._is_gal_no_results(exc):
                logger.warning("Error searching contacts in GAL (user_id=%s, q=%s): %s", user_id, query, exc)

        for item in self._search_local_user_contacts(query):
            email = _normalize_text(item.get("email")).lower()
            if email and email not in seen:
                seen.add(email)
                contacts.append(item)
        return contacts

    def list_templates(self, *, active_only: bool = True) -> list[dict[str, Any]]:
        return self._template_store.list_templates(active_only=active_only)

    def get_template(self, template_id: str, *, active_only: bool = False) -> Optional[dict[str, Any]]:
        return self._template_store.get_template(template_id, active_only=active_only)

    def create_template(self, *, payload: dict[str, Any], actor: dict[str, Any]) -> dict[str, Any]:
        try:
            return self._template_store.create_template(payload=payload, actor=actor)
        except (TemplateStoreError, TemplateValidationError) as exc:
            raise MailServiceError(str(exc)) from exc

    def update_template(self, *, template_id: str, payload: dict[str, Any], actor: dict[str, Any]) -> dict[str, Any]:
        try:
            return self._template_store.update_template(template_id=template_id, payload=payload, actor=actor)
        except (TemplateStoreError, TemplateValidationError) as exc:
            raise MailServiceError(str(exc)) from exc

    def delete_template(self, *, template_id: str, actor: dict[str, Any]) -> bool:
        try:
            return self._template_store.delete_template(template_id=template_id, actor=actor)
        except TemplateStoreError as exc:
            raise MailServiceError(str(exc)) from exc

    def _build_legacy_mail_config_payload(self, *, user: dict[str, Any]) -> dict[str, Any]:
        mail_auth_mode = self._mail_auth_mode_for_user(user)
        mailbox_email = self._build_effective_mailbox_email(user) or None
        mailbox_login = _normalize_text(user.get("mailbox_login")) or None
        effective_mailbox_login = self._build_effective_mailbox_login(user) or None
        signature = _normalize_signature_html(user.get("mail_signature_html")) or None
        mail_requires_password = False
        mail_requires_relogin = False
        password_enc = _normalize_text(user.get("mailbox_password_enc"))
        auth_mode = self._legacy_user_mail_auth_mode(user)
        if self.mail_impersonation_active:
            mail_is_configured = bool(mailbox_email and effective_mailbox_login)
            mail_auth_mode = "impersonation"
        elif auth_mode == "primary_session":
            session_id = get_request_session_id()
            session_context = session_auth_context_service.get_session_context(
                session_id,
                user_id=int(user.get("id") or 0),
            )
            if session_context:
                session_login = _normalize_text(session_context.get("exchange_login"))
                if session_login:
                    effective_mailbox_login = session_login
            mail_requires_relogin = not bool(
                session_context and session_auth_context_service.resolve_session_password(session_id, user_id=int(user.get("id") or 0))
            )
            mail_is_configured = bool(mailbox_email and effective_mailbox_login and not mail_requires_relogin)
        else:
            mail_requires_password = not bool(password_enc)
            mail_is_configured = bool(mailbox_email and effective_mailbox_login and password_enc)
            mail_auth_mode = "manual"
        return {
            "id": None,
            "mailbox_id": None,
            "label": mailbox_email or _normalize_text(user.get("email")) or "Основной ящик",
            "user_id": int(user.get("id") or 0),
            "username": _normalize_text(user.get("username")),
            "mailbox_email": mailbox_email,
            "mailbox_login": mailbox_login,
            "effective_mailbox_login": effective_mailbox_login,
            "auth_mode": auth_mode,
            "mail_auth_mode": mail_auth_mode,
            "is_primary": True,
            "is_active": True,
            "is_selected": True,
            "mail_requires_relogin": bool(mail_requires_relogin),
            "mail_requires_password": bool(mail_requires_password),
            "mail_signature_html": signature,
            "mail_is_configured": mail_is_configured,
            "mail_updated_at": _normalize_text(user.get("mail_updated_at")) or None,
            "unread_count": 0,
            "last_selected_at": None,
            "sort_order": 0,
        }

    def get_my_config(self, *, user_id: int, mailbox_id: str | None = None) -> dict[str, Any]:
        user = user_service.get_by_id(int(user_id))
        if not user:
            raise MailServiceError("User not found")
        rows = self._list_user_mailboxes_rows(user_id=int(user_id), include_inactive=True)
        if not rows:
            return self._build_legacy_mail_config_payload(user=user)
        row = self._resolve_mailbox_row(
            user_id=int(user_id),
            mailbox_id=mailbox_id,
            allow_inactive=True,
            fallback_to_primary_on_missing=True,
        )
        resolved_mailbox_id = _normalize_text(row.get("id"))
        if resolved_mailbox_id:
            self._touch_mailbox_selected(user_id=int(user_id), mailbox_id=resolved_mailbox_id)
        payload = self._serialize_mailbox_entry(
            user=user,
            mailbox_row=row,
            unread_count=0,
            selected=True,
        )
        payload["user_id"] = int(user.get("id") or 0)
        payload["username"] = _normalize_text(user.get("username"))
        payload["mailbox_id"] = payload.get("id")
        return payload

    def save_my_credentials(
        self,
        *,
        user_id: int,
        mailbox_id: str | None = None,
        mailbox_login: Optional[str] = None,
        mailbox_password: Optional[str] = None,
        mailbox_email: Optional[str] | object = _UNSET,
    ) -> dict[str, Any]:
        user = user_service.get_by_id(int(user_id))
        if not user:
            raise MailServiceError("User not found")
        password = _normalize_text(mailbox_password)
        if not password:
            raise MailServiceError(
                "Mailbox password is required",
                code="MAIL_PASSWORD_REQUIRED",
                status_code=409,
            )

        rows = self._list_user_mailboxes_rows(user_id=int(user_id), include_inactive=True)
        if not rows:
            login = _normalize_text(mailbox_login or self._build_effective_mailbox_login(user)).lower()
            email_source = dict(user)
            if mailbox_email is not _UNSET:
                email_source["mailbox_email"] = str(mailbox_email or "").strip() or None
            email = self._build_effective_mailbox_email(email_source)
            if not email:
                raise MailServiceError("Mailbox email is not configured")
            if not login:
                raise MailServiceError("Mailbox login is not configured")
            self.verify_mailbox_credentials(
                mailbox_email=email,
                mailbox_login=login,
                mailbox_password=password,
            )
            updated = user_service.update_user(
                int(user_id),
                mailbox_email=email if mailbox_email is not _UNSET else _UNSET,
                mailbox_login=login,
                mailbox_password=password,
            )
            if not updated:
                raise MailServiceError("User not found")
            self._ensure_user_mailboxes_seeded(user_id=int(user_id))
            self._sync_session_password_after_credentials_save(
                user=updated if isinstance(updated, dict) else user,
                mailbox_login=login,
                mailbox_password=password,
            )
            self.invalidate_user_cache(user_id=int(user_id))
            target_row = self._resolve_primary_mailbox_row(user_id=int(user_id), allow_inactive=True)
            return self.get_my_config(
                user_id=int(user_id),
                mailbox_id=_normalize_text((target_row or {}).get("id")) or None,
            )

        target_row = self._resolve_mailbox_row(
            user_id=int(user_id),
            mailbox_id=mailbox_id,
            allow_inactive=True,
            fallback_to_primary_on_missing=True,
        )
        target_mailbox_id = _normalize_text(target_row.get("id"))
        target_auth_mode = _normalize_text(target_row.get("auth_mode"), "stored_credentials").lower()
        next_email = (
            _normalize_text(mailbox_email).lower()
            if mailbox_email is not _UNSET
            else _normalize_text(target_row.get("mailbox_email")).lower()
        )
        derived_login = ""
        if target_auth_mode == "primary_session":
            derived_login = self._build_effective_mailbox_login(user)
        next_login = _normalize_text(
            mailbox_login
            or target_row.get("mailbox_login")
            or derived_login
            or next_email
        ).lower()
        if not next_email:
            raise MailServiceError("Mailbox email is not configured")
        if not next_login:
            raise MailServiceError("Mailbox login is not configured")
        self.verify_mailbox_credentials(
            mailbox_email=next_email,
            mailbox_login=next_login,
            mailbox_password=password,
        )
        self.update_user_mailbox(
            user_id=int(user_id),
            mailbox_id=target_mailbox_id,
            mailbox_email=next_email if mailbox_email is not _UNSET else _UNSET,
            mailbox_login=next_login,
            mailbox_password=password,
            auth_mode="stored_credentials",
        )
        # Keep current web-session mail context in sync after AD password rotation,
        # including trusted-device sessions that never captured a password at login.
        self._sync_session_password_after_credentials_save(
            user=user,
            mailbox_login=next_login,
            mailbox_password=password,
        )
        self.invalidate_user_cache(user_id=int(user_id))
        return self.get_my_config(user_id=int(user_id), mailbox_id=target_mailbox_id)

    def update_user_config(
        self,
        *,
        user_id: int,
        mailbox_id: str | None = None,
        mailbox_email: Optional[str] | object = _UNSET,
        mailbox_login: Optional[str] | object = _UNSET,
        mailbox_password: Optional[str] | object = _UNSET,
        mail_signature_html: Optional[str] | object = _UNSET,
    ) -> dict[str, Any]:
        user = user_service.get_by_id(int(user_id))
        if not user:
            raise MailServiceError("User not found")
        target_mailbox_id = _normalize_text(mailbox_id)
        if mail_signature_html is not _UNSET:
            normalized_signature_html = _normalize_signature_html(mail_signature_html)
            updated = user_service.update_user(
                int(user_id),
                mail_signature_html=normalized_signature_html or None,
            )
            if not updated:
                raise MailServiceError("User not found")

        mailbox_fields_changed = (
            mailbox_email is not _UNSET
            or mailbox_login is not _UNSET
            or mailbox_password is not _UNSET
        )
        if mailbox_fields_changed:
            rows = self._list_user_mailboxes_rows(user_id=int(user_id), include_inactive=True)
            if rows:
                target_row = self._resolve_mailbox_row(
                    user_id=int(user_id),
                    mailbox_id=target_mailbox_id or None,
                    allow_inactive=True,
                )
                target_mailbox_id = _normalize_text(target_row.get("id"))
                self.update_user_mailbox(
                    user_id=int(user_id),
                    mailbox_id=target_mailbox_id,
                    mailbox_email=mailbox_email,
                    mailbox_login=mailbox_login,
                    mailbox_password=mailbox_password,
                )
            else:
                mail_auth_mode = self._mail_auth_mode_for_user(user)
                legacy_update_payload: dict[str, Any] = {}
                if mailbox_email is not _UNSET:
                    legacy_update_payload["mailbox_email"] = mailbox_email
                if mailbox_login is not _UNSET and mail_auth_mode != "ad_auto":
                    legacy_update_payload["mailbox_login"] = mailbox_login
                if mailbox_password is not _UNSET and mail_auth_mode != "ad_auto":
                    legacy_update_payload["mailbox_password"] = mailbox_password
                if legacy_update_payload:
                    updated = user_service.update_user(
                        int(user_id),
                        **legacy_update_payload,
                    )
                    if not updated:
                        raise MailServiceError("User not found")
                    self._ensure_user_mailboxes_seeded(user_id=int(user_id))
                    target_row = self._resolve_primary_mailbox_row(user_id=int(user_id), allow_inactive=True)
                    target_mailbox_id = _normalize_text((target_row or {}).get("id"))
        self.invalidate_user_cache(user_id=int(user_id))
        return self.get_my_config(user_id=int(user_id), mailbox_id=target_mailbox_id or None)

    def test_connection(self, *, user_id: int, mailbox_id: str | None = None) -> dict[str, Any]:
        profile = self._resolve_mail_profile(user_id=int(user_id), mailbox_id=mailbox_id, require_password=True)
        try:
            account = self._create_account(
                email=profile["email"],
                login=profile["login"],
                password=profile["password"],
            )
            sample = self._probe_inbox_sample(account)
        except MailServiceError:
            raise
        except Exception as exc:
            raise MailServiceError(f"Failed to verify mailbox credentials: {exc}") from exc
        return {
            "ok": True,
            "exchange_host": self.exchange_host,
            "ews_url": self.exchange_ews_url,
            "mailbox_email": profile["email"],
            "effective_mailbox_login": profile["login"],
            "mail_auth_mode": profile["mail_auth_mode"],
            "mailbox_id": _normalize_text(profile.get("mailbox_id")) or None,
            "sample_size": len(sample),
        }

    def send_it_request(
        self,
        *,
        user_id: int,
        template_id: str,
        fields: dict[str, Any],
        attachments: Optional[list[tuple[str, bytes]]] = None,
        idempotency_key: str = "",
    ) -> dict[str, Any]:
        template = self.get_template(template_id, active_only=True)
        if template is None:
            raise MailServiceError("Template not found")

        recipients = list(self._IT_REQUEST_RECIPIENTS)

        user = user_service.get_by_id(int(user_id))
        if not user:
            raise MailServiceError("User not found")

        template_fields = template.get("fields") if isinstance(template.get("fields"), list) else []
        normalized_user_fields = self._validate_template_values(template_fields, fields or {})

        values = {
            "full_name": _normalize_text(user.get("full_name") or user.get("username")),
            "username": _normalize_text(user.get("username")),
            "mailbox_email": _normalize_text(user.get("mailbox_email") or user.get("email")),
            "date": datetime.now().strftime("%Y-%m-%d"),
            **normalized_user_fields,
        }

        subject = self._render_template(_normalize_text(template.get("subject_template")), values)
        body = self._render_template(_normalize_text(template.get("body_template_md")), values)
        body_html = _plain_text_to_html(body)
        safe_attachments = attachments or []
        self._validate_it_attachments(safe_attachments)

        return self.send_message(
            user_id=int(user_id),
            to=recipients,
            subject=subject,
            body=body_html,
            is_html=True,
            attachments=safe_attachments,
            idempotency_key=idempotency_key,
            require_idempotency=bool(idempotency_key),
        )


mail_service = MailService()
