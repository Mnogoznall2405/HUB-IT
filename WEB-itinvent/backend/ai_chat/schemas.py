from __future__ import annotations

from typing import Annotated, Any, Literal, Optional

from pydantic import BaseModel, ConfigDict, EmailStr, Field, field_validator, model_validator

from backend.ai_chat.desktop_scope import OPENCODE_SESSION


class PendingActionLink(BaseModel):
    id: str
    conversation_id: str
    message_id: str
    action_type: str
    title: str
    created_at: str
    expires_at: str


class PendingActionPage(BaseModel):
    items: list[PendingActionLink]
    next_cursor: str | None = None


class DesktopMailDraftRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, str_strip_whitespace=True)

    binding_id: str = Field(min_length=1, max_length=64)
    opencode_session_id: str | None = Field(default=None, pattern=OPENCODE_SESSION)
    kind: Literal["reply", "forward"]
    mailbox_id: str = Field(min_length=1, max_length=128)
    message_id: str = Field(min_length=1, max_length=2048)
    body: str = Field(default="", max_length=12000)
    recipient: EmailStr | None = None
    include_attachments: bool = False
    shared_opencode: bool = False

    @field_validator("recipient", mode="before")
    @classmethod
    def _plain_address(cls, value):
        if isinstance(value, str) and any(char in value for char in "<>\r\n"):
            raise ValueError("expected a single plain email address")
        return value

    @model_validator(mode="after")
    def _check_destination(self):
        if self.shared_opencode and not self.opencode_session_id:
            raise ValueError("Shared draft requires an OpenCode session")
        if self.kind == "reply":
            if not self.body or self.model_fields_set.intersection({"recipient", "include_attachments"}):
                raise ValueError("Replies require text and derive their recipient from the original message")
        elif not self.recipient:
            raise ValueError("A forward needs one recipient")
        return self


class AiBotSummaryResponse(BaseModel):
    id: str
    slug: str
    title: str
    description: str = ""
    conversation_id: Optional[str] = None
    conversation_ids: list[str] = Field(default_factory=list)
    surface: str = "corporate"
    placement: str = "pinned"
    sort_order: int = 100
    allow_file_input: bool = True
    allow_generated_artifacts: bool = True
    allow_kb_document_delivery: bool = False
    is_enabled: bool = True
    configured: bool = False
    live_data_enabled: bool = False


class AiBotListResponse(BaseModel):
    items: list[AiBotSummaryResponse] = Field(default_factory=list)
    configured: bool = False


class AiBotAdminResponse(AiBotSummaryResponse):
    model: str = ""
    system_prompt: str = ""
    temperature: float = 0.2
    max_tokens: int = 2000
    allowed_kb_scope: list[str] = Field(default_factory=list)
    enabled_tools: list[str] = Field(default_factory=list)
    tool_settings: dict[str, Any] = Field(default_factory=dict)
    bot_user_id: Optional[int] = None
    required_permission: str = "chat.ai.use"
    use_personal_memory: bool = True
    openrouter_configured: bool = False
    updated_at: Optional[str] = None
    latest_run_status: Optional[str] = None
    latest_run_error: Optional[str] = None


class AiBotCreateRequest(BaseModel):
    slug: str = Field(..., min_length=2, max_length=80)
    title: str = Field(..., min_length=2, max_length=255)
    description: str = Field(default="", max_length=2000)
    system_prompt: str = Field(default="", max_length=40000)
    model: str = Field(default="", max_length=255)
    temperature: float = Field(default=0.2, ge=0.0, le=2.0)
    max_tokens: int = Field(default=2000, ge=256, le=16000)
    allowed_kb_scope: list[str] = Field(default_factory=list)
    enabled_tools: list[str] = Field(default_factory=list)
    tool_settings: dict[str, Any] = Field(default_factory=dict)
    allow_file_input: bool = True
    allow_generated_artifacts: bool = True
    allow_kb_document_delivery: bool = False
    surface: Literal["corporate", "general", "sandbox"] = "corporate"
    placement: Literal["pinned", "hidden"] = "pinned"
    sort_order: int = Field(default=100, ge=0, le=10000)
    required_permission: str = Field(default="chat.ai.use", max_length=128)
    use_personal_memory: bool = True
    is_enabled: bool = True

    @field_validator("slug", mode="before")
    @classmethod
    def _normalize_slug(cls, value):
        return str(value or "").strip().lower()


class AiBotUpdateRequest(BaseModel):
    title: Optional[str] = Field(default=None, min_length=2, max_length=255)
    description: Optional[str] = Field(default=None, max_length=2000)
    system_prompt: Optional[str] = Field(default=None, max_length=40000)
    model: Optional[str] = Field(default=None, max_length=255)
    temperature: Optional[float] = Field(default=None, ge=0.0, le=2.0)
    max_tokens: Optional[int] = Field(default=None, ge=256, le=16000)
    allowed_kb_scope: Optional[list[str]] = None
    enabled_tools: Optional[list[str]] = None
    tool_settings: Optional[dict[str, Any]] = None
    allow_file_input: Optional[bool] = None
    allow_generated_artifacts: Optional[bool] = None
    allow_kb_document_delivery: Optional[bool] = None
    surface: Optional[Literal["corporate", "general", "sandbox"]] = None
    placement: Optional[Literal["pinned", "hidden"]] = None
    sort_order: Optional[int] = Field(default=None, ge=0, le=10000)
    required_permission: Optional[str] = Field(default=None, max_length=128)
    use_personal_memory: Optional[bool] = None
    is_enabled: Optional[bool] = None


class AiBotRunResponse(BaseModel):
    id: str
    bot_id: str
    conversation_id: str
    user_id: int
    trigger_message_id: str
    status: Literal["queued", "running", "completed", "failed", "cancelled"] = "queued"
    stage: Optional[str] = None
    status_text: Optional[str] = None
    error_text: Optional[str] = None
    latency_ms: Optional[int] = None
    effective_database_id: Optional[str] = None
    tool_traces_count: int = 0
    tool_trace_errors_count: int = 0
    usage: dict[str, Any] = Field(default_factory=dict)
    created_at: Optional[str] = None
    updated_at: Optional[str] = None
    started_at: Optional[str] = None
    completed_at: Optional[str] = None


class AiBotRunListResponse(BaseModel):
    items: list[AiBotRunResponse] = Field(default_factory=list)


class AiConversationStatusResponse(BaseModel):
    conversation_id: str
    bot_id: str
    bot_title: str
    status: Optional[Literal["queued", "running", "completed", "failed", "cancelled"]] = None
    stage: Optional[str] = None
    status_text: Optional[str] = None
    run_id: Optional[str] = None
    run_created_at: Optional[str] = None
    result_message_id: Optional[str] = None
    error_text: Optional[str] = None
    updated_at: Optional[str] = None
    # R36: серверное «сейчас» — клиент считает возраст запуска без перекоса часов.
    server_now: Optional[str] = None
    # R31: агент выключен и беседу некому забрать (OpenCode) — только чтение.
    agent_read_only: bool = False


class AiConversationUpdateRequest(BaseModel):
    title: str = Field(..., min_length=1, max_length=255)

    @field_validator("title", mode="before")
    @classmethod
    def _normalize_title(cls, value):
        return str(value or "").strip()


class AiMemorySettingsRequest(BaseModel):
    enabled: bool


class AiMemoryUpdateRequest(BaseModel):
    content: str = Field(..., min_length=1, max_length=1000)

    @field_validator("content", mode="before")
    @classmethod
    def _normalize_content(cls, value):
        return str(value or "").strip()


class AiMemoryItemResponse(BaseModel):
    id: str
    content: str
    category: str = "preference"
    fact_key: str = ""
    version: int = 1
    source_message_id: Optional[str] = None
    source_conversation_id: Optional[str] = None
    created_at: Optional[str] = None
    updated_at: Optional[str] = None


class AiMemoryListResponse(BaseModel):
    enabled: bool = True
    items: list[AiMemoryItemResponse] = Field(default_factory=list)
    limits: dict[str, int] = Field(default_factory=lambda: {"max_facts": 20, "max_tokens": 4000})

class SavedDocumentPinRequest(BaseModel):
    """Shared pinned-file identity for the portal-only saved-document draft flows.

    The client pins only the file identity and the digest it verified; the server
    re-reads metadata and bytes under the owner. No filename, path or owner fields
    are ever accepted here.
    """

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    file_id: str = Field(..., min_length=1, max_length=64)
    sha256: str = Field(..., pattern=r"^[0-9A-Fa-f]{64}$")


class DesktopMailAttachmentRequest(SavedDocumentPinRequest):
    """Portal-only employee attach for a waiting structured mail draft.

    Carries the session binding so the server can verify the card belongs to the
    exact OpenCode tab scope it was created in; the file identity is the same
    minimal pin as the other saved-document flows.
    """

    binding_id: str = Field(min_length=1, max_length=64)
    opencode_session_id: str = Field(pattern=OPENCODE_SESSION)
    additional_documents: list[SavedDocumentPinRequest] = Field(default_factory=list, max_length=4)


class SavedDocumentMailDraftRequest(SavedDocumentPinRequest):
    """Portal-only draft of a mail carrying a verified saved-document copy."""

    to: EmailStr
    subject: str = Field(..., min_length=1, max_length=500)
    body: str = Field(..., min_length=1, max_length=12000)

    @field_validator("to", mode="before")
    @classmethod
    def _reject_composite_address(cls, value):
        # Defense in depth: a display-name/composite address must never pass even if
        # the email validator accepted one — the recipient is exactly one mailbox.
        if isinstance(value, str) and ("<" in value or ">" in value):
            raise ValueError("expected a plain email address without a display name")
        return value


class ActionDocumentsRequest(BaseModel):
    """Portal-only employee pick of shared-conversation documents for a waiting history draft.

    Nonempty ids attach or replace the pinned selection; an explicit empty list
    removes it and returns the card to waiting — it never makes an empty send
    possible. The binding fields matter only for scoped Desktop (MCP) cards.
    """

    model_config = ConfigDict(extra="forbid")

    attachment_ids: list[Annotated[str, Field(min_length=1, max_length=64, pattern=r"^\S+$")]] = Field(max_length=5)
    binding_id: str | None = Field(None, min_length=1, max_length=256)
    opencode_session_id: str | None = Field(None, pattern=OPENCODE_SESSION)


class SavedDocumentChatDraftRequest(SavedDocumentPinRequest):
    """Portal-only draft of a Hub chat message carrying a verified saved-document copy.

    The target is one exact conversation id picked server-side-validated in the
    portal; legacy name/fuzzy selectors are not part of this flow.
    """

    conversation_id: str = Field(..., min_length=1, max_length=64)
    text: str = Field(..., min_length=1, max_length=4000)
