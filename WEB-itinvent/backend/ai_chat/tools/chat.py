"""Hub chat tools for ai_chat: resolve recipients and draft a message send."""
from __future__ import annotations

from typing import Any, Optional

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from backend.ai_chat.tools.base import AiTool, AiToolResult
from backend.ai_chat.tools.context import (
    AiToolExecutionContext,
    CHAT_TOOL_ACTION_MESSAGE_SEND_DRAFT,
    CHAT_TOOL_CONVERSATIONS_SEARCH,
    CHAT_TOOL_MESSAGES_LIST,
    CHAT_TOOL_MESSAGES_SEARCH,
    CHAT_TOOL_UNREAD_SUMMARY,
    CHAT_TOOL_USERS_SEARCH,
)
from backend.ai_chat.tools.registry import ai_tool_registry
from backend.chat.service import chat_service
from backend.services.user_service import user_service

MAX_LIMIT = 20


def _normalize_text(value: object) -> str:
    return str(value or "").strip()


def _user_card(user: dict) -> dict:
    return {
        "id": int(user.get("id") or 0),
        "username": _normalize_text(user.get("username")) or None,
        "display_name": (
            _normalize_text(user.get("display_name"))
            or _normalize_text(user.get("full_name"))
            or _normalize_text(user.get("username"))
            or None
        ),
        "department": _normalize_text(user.get("department")) or None,
    }


class ChatUsersSearchArgs(BaseModel):
    query: str = Field(..., min_length=1, max_length=200)
    limit: int = Field(default=8, ge=1, le=MAX_LIMIT)

    @field_validator("query", mode="before")
    @classmethod
    def _normalize(cls, value):
        return _normalize_text(value)


class ChatConversationsSearchArgs(BaseModel):
    query: Optional[str] = Field(default=None, max_length=200)
    limit: int = Field(default=10, ge=1, le=MAX_LIMIT)

    @field_validator("query", mode="before")
    @classmethod
    def _normalize(cls, value):
        text = _normalize_text(value)
        return text or None


class ChatMessageSendDraftArgs(BaseModel):
    model_config = ConfigDict(
        json_schema_extra={
            "oneOf": [
                {"required": ["peer_user_id"]},
                {"required": ["peer_name"]},
                {"required": ["conversation_id"]},
                {"required": ["conversation_title"]},
            ]
        }
    )

    replace_action_id: Optional[str] = Field(default=None, max_length=64)
    text: str = Field(..., min_length=1, max_length=4000)
    peer_user_id: Optional[int] = Field(default=None, gt=0)
    peer_name: Optional[str] = Field(default=None, max_length=200)
    conversation_id: Optional[str] = Field(default=None, max_length=200)
    conversation_title: Optional[str] = Field(default=None, max_length=300)
    # Optional threading/forward linkage. Both ids must come from
    # chat.messages.search/chat.messages.list results — never invented.
    reply_to_message_id: Optional[str] = Field(default=None, max_length=200)
    forward_message_id: Optional[str] = Field(default=None, max_length=200)
    # Typed opaque artifact references, same scheme as mail drafts:
    # {"source": "my_file", "file_id"} or {"source": "kb_attachment",
    # "article_id", "attachment_id"} — bytes are never passed, everything is
    # re-resolved with ownership/ACL checks at confirm time.
    attachment_refs: list[dict[str, str]] = Field(default_factory=list, max_length=10)
    generated_file_specs: list[dict[str, Any]] = Field(default_factory=list, max_length=5)

    @field_validator("text", "peer_name", "conversation_id", "conversation_title", "reply_to_message_id", "forward_message_id", mode="before")
    @classmethod
    def _normalize(cls, value):
        text = _normalize_text(value)
        return text or None

    @model_validator(mode="after")
    def _require_exactly_one_recipient(self):
        selectors = [
            bool(self.peer_user_id),
            bool(self.peer_name),
            bool(self.conversation_id),
            bool(self.conversation_title),
        ]
        if sum(selectors) != 1:
            raise ValueError("provide exactly one of peer_user_id, peer_name, conversation_id or conversation_title")
        return self

    @model_validator(mode="after")
    def _forward_carries_no_extra_attachments(self):
        # A forwarded message already brings its own materialized attachments;
        # chat_service.forward_message cannot merge additional uploads into the
        # same message, so the combination is rejected instead of silently
        # dropping files.
        if self.forward_message_id and (self.attachment_refs or self.generated_file_specs):
            raise ValueError("forward_message_id cannot be combined with attachment_refs or generated_file_specs")
        return self


class ChatUsersSearchTool(AiTool):
    tool_id = CHAT_TOOL_USERS_SEARCH
    description = (
        "Find Hub users (colleagues) by name, username or department. "
        "Use before chat.action.message_send_draft to resolve peer_user_id."
    )
    input_model = ChatUsersSearchArgs
    stage = "checking_chat"

    def execute(self, *, context: AiToolExecutionContext, args: ChatUsersSearchArgs) -> AiToolResult:
        try:
            result = user_service.search_users(
                query=args.query,
                limit=int(args.limit or 8),
                status="active",
                exclude_user_id=int(context.user_id or 0) or None,
            )
        except Exception as exc:
            return AiToolResult(tool_id=self.tool_id, ok=False, error=str(exc))
        items = result.get("items") if isinstance(result, dict) else list(result or [])
        users = [
            _user_card(user)
            for user in (items or [])
            if isinstance(user, dict) and int(user.get("id") or 0) > 0
        ]
        return AiToolResult(
            tool_id=self.tool_id,
            ok=True,
            data={"count": len(users), "items": users},
        )


class ChatConversationsSearchTool(AiTool):
    tool_id = CHAT_TOOL_CONVERSATIONS_SEARCH
    description = (
        "Search Hub chat conversations the current user belongs to by title. "
        "Use to resolve conversation_id for chat.action.message_send_draft."
    )
    input_model = ChatConversationsSearchArgs
    stage = "checking_chat"

    def execute(self, *, context: AiToolExecutionContext, args: ChatConversationsSearchArgs) -> AiToolResult:
        try:
            result = chat_service.list_conversations(
                current_user_id=int(context.user_id or 0),
                q=_normalize_text(args.query),
                limit=int(args.limit or 10),
            )
        except Exception as exc:
            return AiToolResult(tool_id=self.tool_id, ok=False, error=str(exc))
        items = (
            result.get("items")
            or result.get("conversations")
            or []
            if isinstance(result, dict)
            else []
        )
        conversations = []
        for item in items or []:
            if not isinstance(item, dict):
                continue
            conversation_id = _normalize_text(item.get("id") or item.get("conversation_id"))
            if not conversation_id:
                continue
            conversations.append(
                {
                    "id": conversation_id,
                    "title": _normalize_text(item.get("title") or item.get("name")) or None,
                    "kind": _normalize_text(item.get("kind") or item.get("type")) or None,
                    "member_count": item.get("member_count"),
                }
            )
        return AiToolResult(
            tool_id=self.tool_id,
            ok=True,
            data={"count": len(conversations), "items": conversations},
        )


def _message_for_ai(item: dict) -> dict:
    """Compact projection of one chat message for model consumption.

    Bodies are untrusted corporate content; the untrusted-result envelope
    already frames them, so no extra wrapping here — just size discipline.
    """
    body = _normalize_text(item.get("body"))
    attachments = list(item.get("attachments") or [])
    return {
        "id": _normalize_text(item.get("id")) or None,
        "conversation_id": _normalize_text(item.get("conversation_id")) or None,
        "sender_user_id": item.get("sender_user_id"),
        "sender_name": _normalize_text(item.get("sender_name") or item.get("sender_display_name")) or None,
        "kind": _normalize_text(item.get("kind")) or "text",
        "body": body[:2000],
        "body_truncated": len(body) > 2000,
        "reply_to_message_id": _normalize_text(item.get("reply_to_message_id")) or (
            _normalize_text((item.get("reply_preview") or {}).get("id")) or None
        ),
        "forward_from_message_id": _normalize_text(item.get("forward_from_message_id")) or (
            _normalize_text((item.get("forward_preview") or {}).get("id")) or None
        ),
        "created_at": item.get("created_at"),
        "attachment_count": len(attachments),
        "attachments": [
            {
                "attachment_id": _normalize_text(att.get("attachment_id") or att.get("id")) or None,
                "file_name": _normalize_text(att.get("file_name") or att.get("name")) or None,
                "size": att.get("size") or att.get("size_bytes"),
            }
            for att in attachments[:10]
            if isinstance(att, dict)
        ],
    }


class ChatMessagesSearchArgs(BaseModel):
    q: str = Field(..., min_length=1, max_length=200)
    conversation_id: Optional[str] = Field(default=None, max_length=200)
    limit: int = Field(default=10, ge=1, le=MAX_LIMIT)

    @field_validator("q", mode="before")
    @classmethod
    def _normalize_q(cls, value):
        return _normalize_text(value)

    @field_validator("conversation_id", mode="before")
    @classmethod
    def _normalize_conversation(cls, value):
        text = _normalize_text(value)
        return text or None


class ChatMessagesListArgs(BaseModel):
    conversation_id: str = Field(..., min_length=1, max_length=200)
    limit: int = Field(default=20, ge=1, le=50)
    before_message_id: Optional[str] = Field(default=None, max_length=200)

    @field_validator("conversation_id", mode="before")
    @classmethod
    def _normalize_conversation(cls, value):
        return _normalize_text(value)

    @field_validator("before_message_id", mode="before")
    @classmethod
    def _normalize_before(cls, value):
        text = _normalize_text(value)
        return text or None


class ChatMessagesSearchTool(AiTool):
    tool_id = CHAT_TOOL_MESSAGES_SEARCH
    description = (
        "Search Hub chat message history the current user can access. With conversation_id the search is "
        "scoped to that conversation; without it the search runs across all of the user's conversations. "
        "Returns matching messages with ids usable as reply_to_message_id/forward_message_id."
    )
    input_model = ChatMessagesSearchArgs
    stage = "checking_chat"
    timeout_sec = 60.0

    def execute(self, *, context: AiToolExecutionContext, args: ChatMessagesSearchArgs) -> AiToolResult:
        try:
            if args.conversation_id:
                result = chat_service.search_messages(
                    current_user_id=int(context.user_id or 0),
                    conversation_id=args.conversation_id,
                    q=args.q,
                    limit=int(args.limit or 10),
                )
            else:
                result = chat_service.search_messages_global(
                    current_user_id=int(context.user_id or 0),
                    q=args.q,
                    limit=int(args.limit or 10),
                )
        except Exception as exc:
            return AiToolResult(tool_id=self.tool_id, ok=False, error=str(exc))
        items = result.get("items") or result.get("messages") or [] if isinstance(result, dict) else []
        messages = [_message_for_ai(item) for item in items if isinstance(item, dict)]
        return AiToolResult(
            tool_id=self.tool_id,
            ok=True,
            data={"count": len(messages), "items": messages},
        )


class ChatMessagesListTool(AiTool):
    tool_id = CHAT_TOOL_MESSAGES_LIST
    description = (
        "Read recent messages of one Hub chat conversation the current user belongs to. "
        "Use before_message_id from the oldest returned message to page backwards. "
        "Membership is enforced server-side: conversations the user is not a member of are unreachable."
    )
    input_model = ChatMessagesListArgs
    stage = "checking_chat"
    timeout_sec = 60.0

    def execute(self, *, context: AiToolExecutionContext, args: ChatMessagesListArgs) -> AiToolResult:
        try:
            result = chat_service.get_messages(
                current_user_id=int(context.user_id or 0),
                conversation_id=args.conversation_id,
                before_message_id=args.before_message_id or None,
                limit=int(args.limit or 20),
            )
        except Exception as exc:
            return AiToolResult(tool_id=self.tool_id, ok=False, error=str(exc))
        items = result.get("items") or result.get("messages") or [] if isinstance(result, dict) else []
        messages = [_message_for_ai(item) for item in items if isinstance(item, dict)]
        return AiToolResult(
            tool_id=self.tool_id,
            ok=True,
            data={
                "count": len(messages),
                "items": messages,
                "has_older": bool(result.get("has_older")) if isinstance(result, dict) else False,
            },
        )


class ChatUnreadSummaryArgs(BaseModel):
    pass


class ChatUnreadSummaryTool(AiTool):
    tool_id = CHAT_TOOL_UNREAD_SUMMARY
    description = (
        "Unread-message rollup for the current user: total unread, conversations with unread and "
        "unread mentions. Use for 'what did I miss' questions."
    )
    input_model = ChatUnreadSummaryArgs
    stage = "checking_chat"
    timeout_sec = 30.0

    def execute(self, *, context: AiToolExecutionContext, args: ChatUnreadSummaryArgs) -> AiToolResult:
        try:
            summary = chat_service.get_unread_summary(current_user_id=int(context.user_id or 0))
        except Exception as exc:
            return AiToolResult(tool_id=self.tool_id, ok=False, error=str(exc))
        payload = dict(summary) if isinstance(summary, dict) else {}
        return AiToolResult(tool_id=self.tool_id, ok=True, data=payload or {"messages_unread_total": 0})


class ChatMessageSendDraftTool(AiTool):
    tool_id = CHAT_TOOL_ACTION_MESSAGE_SEND_DRAFT
    description = (
        "Create a pending action card to send a Hub chat message. Pass exactly one recipient selector: "
        "peer_user_id or peer_name for a user, conversation_id or conversation_title for a group conversation; "
        "never combine selectors. Does not send before user confirmation."
    )
    input_model = ChatMessageSendDraftArgs
    stage = "checking_chat"

    def execute(self, *, context: AiToolExecutionContext, args: ChatMessageSendDraftArgs) -> AiToolResult:
        try:
            from backend.ai_chat.action_cards import build_chat_message_draft

            card = build_chat_message_draft(
                conversation_id=context.conversation_id,
                run_id=context.run_id,
                requester_user_id=int(context.user_id),
                payload=args.model_dump(),
            )
            return AiToolResult(
                tool_id=self.tool_id,
                ok=True,
                data={"action_card": card, "requires_confirmation": True},
            )
        except Exception as exc:
            return AiToolResult(tool_id=self.tool_id, ok=False, error=str(exc))


for tool in [
    ChatUsersSearchTool(),
    ChatConversationsSearchTool(),
    ChatMessagesSearchTool(),
    ChatMessagesListTool(),
    ChatUnreadSummaryTool(),
    ChatMessageSendDraftTool(),
]:
    ai_tool_registry.register(tool)
