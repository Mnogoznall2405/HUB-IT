"""Hub chat tools for ai_chat: resolve recipients and draft a message send."""
from __future__ import annotations

import hashlib
from typing import Optional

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
    OFFICE_TOOL_TASKS_GET,
)
from backend.ai_chat.tools.registry import ai_tool_registry
from backend.chat.db import ChatConfigurationError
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

    @field_validator("text", "peer_name", "conversation_id", "conversation_title", mode="before")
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


class ChatMessagesSearchArgs(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    q: str = Field(min_length=1, max_length=200)
    conversation_id: Optional[str] = Field(default=None, min_length=1, max_length=200)
    limit: int = Field(default=8, ge=1, le=MAX_LIMIT)


class ChatMessagesListArgs(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    conversation_id: Optional[str] = Field(default=None, min_length=1, max_length=200)
    task_id: Optional[str] = Field(default=None, min_length=1, max_length=80)
    before_message_id: Optional[str] = Field(default=None, min_length=1, max_length=200)
    limit: int = Field(default=10, ge=1, le=MAX_LIMIT)
    chat_message_id: Optional[str] = Field(default=None, min_length=1, max_length=200)
    text_offset: int = Field(default=0, ge=0)
    text_revision: Optional[str] = Field(default=None, pattern=r"^[a-f0-9]{64}$")
    with_images: bool = Field(False, description="With with_files=true, describe pictures and GIF frames via external HUB Vision only when asked about visual content.")
    with_files: bool = Field(False, description="For task_id only. Read discussion and files, following next.")
    start_file_id: Optional[str] = Field(None, min_length=1, max_length=80)
    file_page: int = Field(1, ge=1, le=500)

    @model_validator(mode="after")
    def _validate_scope(self):
        if bool(self.conversation_id) == bool(self.task_id):
            raise ValueError("Supply exactly one conversation_id or task_id")
        if self.chat_message_id and self.before_message_id:
            raise ValueError("Read a single message or a page, not both")
        if self.with_images and not self.with_files:
            raise ValueError("Visual analysis requires with_files")
        if self.with_files and not self.task_id:
            raise ValueError("File reads require a task")
        if self.start_file_id:
            if not (self.with_files and self.chat_message_id) or self.text_revision:
                raise ValueError("Invalid discussion file cursor")
            return self
        if self.file_page != 1:
            raise ValueError("A file page requires a file cursor")
        if self.text_offset and not (self.chat_message_id and self.text_revision):
            raise ValueError("text_offset requires chat_message_id and text_revision")
        if self.text_revision and not self.text_offset:
            raise ValueError("text_revision requires text_offset")
        return self


class ChatUnreadSummaryArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")


def _text_revision(body: str) -> str:
    return hashlib.sha256(body.encode("utf-8")).hexdigest()


def _message_for_ai(item: dict, *, text_offset: int = 0) -> dict:
    # Global search returns a preview; thread reads include a full nested sender.
    if "message_id" in item and "preview" in item:
        return {
            "id": item["message_id"],
            "conversation_id": item["conversation_id"],
            "conversation_title": item["conversation_title"],
            "sender_name": item["sender_name"],
            "preview": item["preview"],
            "created_at": item["created_at"],
        }
    sender = item.get("sender") or {}
    body = item.get("body") or ""
    end = text_offset + 1000
    return {
        "id": item["id"],
        "conversation_id": item["conversation_id"],
        "created_at": item["created_at"],
        "sender_name": sender.get("full_name") or sender.get("username"),
        "body": body[text_offset:end],
        "body_truncated": len(body) > end,
        **({"next_text_offset": end, "text_revision": _text_revision(body)} if len(body) > end else {}),
        "attachment_count": len(item.get("attachments") or []),
    }


class ChatMessagesSearchTool(AiTool):
    tool_id = CHAT_TOOL_MESSAGES_SEARCH
    description = "Search my Hub chats for q, optionally within one conversation_id. Global hits are previews."
    input_model = ChatMessagesSearchArgs
    stage = "checking_chat"

    def execute(self, *, context: AiToolExecutionContext, args: ChatMessagesSearchArgs) -> AiToolResult:
        user_id = int(context.user_id)
        try:
            if args.conversation_id:
                page = chat_service.search_messages(
                    current_user_id=user_id,
                    conversation_id=args.conversation_id,
                    q=args.q,
                    limit=args.limit,
                )
            else:
                page = chat_service.search_messages_global(current_user_id=user_id, q=args.q, limit=args.limit)
        except (ValueError, PermissionError, LookupError, ChatConfigurationError):
            return AiToolResult(tool_id=self.tool_id, ok=False, error="Chat unavailable")
        items = [_message_for_ai(row) for row in page["items"] if not row.get("is_deleted")]
        return AiToolResult(
            tool_id=self.tool_id,
            ok=True,
            data={"items": items, "count": len(items), "has_more": bool(page["has_more"])},
        )


class ChatMessagesListTool(AiTool):
    tool_id = CHAT_TOOL_MESSAGES_LIST
    description = "Read a chat by conversation_id or a task discussion by task_id without marking it read."
    input_model = ChatMessagesListArgs
    stage = "checking_chat"

    def execute(self, *, context: AiToolExecutionContext, args: ChatMessagesListArgs) -> AiToolResult:
        try:
            conversation_id = args.conversation_id
            user_id = int(context.user_id)
            if args.task_id:
                from backend.ai_chat.tool_permissions import user_can_use_tool
                from backend.chat.task_discussion import get_task_discussion

                if not user_can_use_tool(OFFICE_TOOL_TASKS_GET, context.user_payload):
                    raise PermissionError
                discussion = get_task_discussion(task_id=args.task_id, actor_user_id=user_id)
                if not discussion:
                    raise LookupError
                conversation_id = discussion.get("conversation_id")
                if not conversation_id:
                    return AiToolResult(
                        tool_id=self.tool_id, ok=True,
                        data={"items": [], "count": 0, "has_older": False, "discussion_state": "not_created"},
                    )
            if args.with_files:
                from backend.ai_chat.tools.task_discussion_files import discussion_page

                data = discussion_page(chat_service, user_id, conversation_id, args,
                                       vision_context=context if args.with_images else None)
                return AiToolResult(tool_id=self.tool_id, ok=True, data=data)
            if args.chat_message_id:
                row = chat_service.get_message(current_user_id=user_id, message_id=args.chat_message_id)
                if not row or row.get("conversation_id") != conversation_id or row.get("is_deleted"):
                    raise LookupError
                body = row.get("body") or ""
                if args.text_offset and (args.text_offset >= len(body) or args.text_revision != _text_revision(body)):
                    return AiToolResult(tool_id=self.tool_id, ok=False, error="Message changed, reread from start")
                return AiToolResult(
                    tool_id=self.tool_id, ok=True,
                    data={"items": [_message_for_ai(row, text_offset=args.text_offset)], "count": 1},
                )
            # The latest page can come from a cache populated before membership changed.
            if not args.before_message_id:
                chat_service.verify_conversation_access(current_user_id=user_id, conversation_id=conversation_id)
            page = chat_service.get_messages(
                current_user_id=user_id,
                conversation_id=conversation_id,
                before_message_id=args.before_message_id,
                limit=args.limit,
            )
        except (ValueError, PermissionError, LookupError, ChatConfigurationError):
            return AiToolResult(tool_id=self.tool_id, ok=False, error="Chat unavailable")
        items = [_message_for_ai(row) for row in page["items"] if not row.get("is_deleted")]
        return AiToolResult(
            tool_id=self.tool_id,
            ok=True,
            data={
                "items": items,
                "count": len(items),
                "has_older": bool(page["has_older"]),
                "older_cursor_message_id": page.get("older_cursor_message_id"),
                "cursor_invalid": bool(page.get("cursor_invalid")),
            },
        )


class ChatUnreadSummaryTool(AiTool):
    tool_id = CHAT_TOOL_UNREAD_SUMMARY
    description = "Count my unread Hub chat messages, conversations and mentions."
    input_model = ChatUnreadSummaryArgs
    stage = "checking_chat"

    def execute(self, *, context: AiToolExecutionContext, args: ChatUnreadSummaryArgs) -> AiToolResult:
        try:
            summary = chat_service.get_unread_summary(current_user_id=int(context.user_id))
        except (ValueError, PermissionError, LookupError, ChatConfigurationError):
            return AiToolResult(tool_id=self.tool_id, ok=False, error="Chat unavailable")
        return AiToolResult(
            tool_id=self.tool_id,
            ok=True,
            data={
                key: summary[key]
                for key in ("messages_unread_total", "conversations_unread", "mentions_unread_total")
            },
        )


for tool in [
    ChatUsersSearchTool(),
    ChatConversationsSearchTool(),
    ChatMessageSendDraftTool(),
    ChatMessagesSearchTool(),
    ChatMessagesListTool(),
    ChatUnreadSummaryTool(),
]:
    ai_tool_registry.register(tool)
