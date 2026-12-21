"""Personal memory tools exposed to the assistant (MCP/OpenCode surface).

The tools operate on the shared ``app.ai_user_memories`` store through
``backend.ai_chat.memory_notes`` and are strictly owner-scoped: the user is
always taken from the execution context, never from tool arguments. Note
content is never logged.
"""
from __future__ import annotations

import hashlib
from typing import Optional

from pydantic import BaseModel, Field, field_validator

from backend.ai_chat import memory_notes
from backend.ai_chat.tools.base import AiTool, AiToolResult
from backend.ai_chat.tools.context import AiToolExecutionContext
from backend.ai_chat.tools.registry import ai_tool_registry

MEMORY_TOOL_SAVE = "memory.save"
MEMORY_TOOL_RECALL = "memory.recall"
MEMORY_TOOL_FORGET = "memory.forget"
MEMORY_TOOL_LIST = "memory.list"

# Write effects are deliberate: the MCP gateway allow-lists exactly these ids
# when it carves memory writes out of its read-only tool gate.
MEMORY_WRITE_TOOL_IDS = (MEMORY_TOOL_SAVE, MEMORY_TOOL_FORGET)
MEMORY_READ_TOOL_IDS = (MEMORY_TOOL_RECALL, MEMORY_TOOL_LIST)


def _normalize_text(value: object) -> str:
    return str(value or "").strip()


def _error_result(tool_id: str, code: str, message: str, **extra) -> AiToolResult:
    data = {"error_code": code}
    data.update(extra)
    return AiToolResult(tool_id=tool_id, ok=False, data=data, error=message)


class MemorySaveArgs(BaseModel):
    content: str = Field(..., min_length=3, max_length=1500)
    category: Optional[str] = Field(default=None, max_length=48)

    @field_validator("content", "category", mode="before")
    @classmethod
    def _normalize(cls, value):
        if value is None:
            return value
        return str(value).strip()


class MemoryRecallArgs(BaseModel):
    query: str = Field(default="", max_length=500)
    limit: int = Field(default=10, ge=1, le=50)

    @field_validator("query", mode="before")
    @classmethod
    def _normalize(cls, value):
        return _normalize_text(value)


class MemoryForgetArgs(BaseModel):
    memory_id: Optional[str] = Field(default=None, max_length=64)
    text: Optional[str] = Field(default=None, max_length=500)

    @field_validator("memory_id", "text", mode="before")
    @classmethod
    def _normalize(cls, value):
        text = _normalize_text(value)
        return text or None


class MemoryListArgs(BaseModel):
    limit: int = Field(default=50, ge=1, le=200)


def _memory_draft(tool_id: str, context: AiToolExecutionContext, args) -> AiToolResult:
    """Shared-actions (v4) memory writes never execute inside the tool call: they
    materialize as portal-only confirmation cards on the exact tab's run prefix."""
    from backend.ai_chat.action_cards import create_pending_action
    from backend.appdb.db import app_session
    from backend.appdb.models import AppAiUserMemory

    if context.intent_mode != "act_draft" or not str(context.run_id or "").startswith("mcpact-0-t"):
        raise PermissionError("Нет доступа к карточке памяти.")
    user_id = int(context.user_id)
    saving = tool_id == MEMORY_TOOL_SAVE
    with app_session() as db:
        if not memory_notes.personal_memory_enabled(db, user_id):
            return _error_result(tool_id, "memory_disabled", "Личная память отключена.")
        if saving:
            content = memory_notes.normalize_memory_content(args.content)
            if not memory_notes.is_safe_memory_content(content):
                return _error_result(tool_id, "memory_content_rejected", "Заметка отклонена правилами безопасности.")
            payload = {"content": content, "category": memory_notes.normalize_category(args.category)}
            title = "Сохранить в личной памяти"
        else:
            note = db.get(AppAiUserMemory, args.memory_id) if args.memory_id and not args.text else None
            if not note or not note.is_active or int(note.user_id) != user_id:
                return _error_result(tool_id, "memory_not_found", "Проверьте точный memory_id через memory.list.")
            payload = {"memory_id": note.id, "expected_digest": hashlib.sha256(str(note.content or "").encode()).hexdigest()}
            title = "Удалить из личной памяти"
    card = create_pending_action(
        action_type=tool_id,
        conversation_id=context.conversation_id,
        run_id=context.run_id,
        requester_user_id=user_id,
        database_id=None,
        payload=payload,
        preview={"title": title},
    )
    return AiToolResult(tool_id=tool_id, ok=True, data={"action_card": card})


class MemorySaveTool(AiTool):
    tool_id = MEMORY_TOOL_SAVE
    description = (
        "Save one durable personal memory note about the asking employee: stable preferences "
        "(response style, formats), recurring work context (role, department, projects) or explicit "
        "'запомни' requests. NEVER store secrets, passwords, tokens or one-off task details. "
        "Before saving a fact that may already exist, use memory.recall and update your wording instead "
        "of duplicating. One fact per call, in the user's language."
    )
    input_model = MemorySaveArgs
    stage = "checking_memory"

    def execute(self, *, context: AiToolExecutionContext, args: MemorySaveArgs) -> AiToolResult:
        if context.user_payload.get("_shared_actions"):
            return _memory_draft(self.tool_id, context, args)
        try:
            result = memory_notes.save_note(
                user_id=int(context.user_id),
                content=args.content,
                category=args.category or "",
            )
        except PermissionError:
            return _error_result(
                self.tool_id,
                "memory_disabled",
                "Личная память отключена пользователем или администратором; скажи об этом пользователю и не повторяй попытку.",
            )
        except OverflowError:
            return _error_result(
                self.tool_id,
                "memory_limit_reached",
                "Достигнут лимит заметок памяти; предложи пользователю удалить лишние через настройки или memory.forget.",
            )
        except ValueError as exc:
            return _error_result(
                self.tool_id,
                "memory_content_rejected",
                "Заметка отклонена правилами безопасности (секреты, ключи или слишком длинный текст) — не сохраняй такое.",
            )
        outcome = str(result.pop("outcome", "saved"))
        return AiToolResult(tool_id=self.tool_id, ok=True, data={"outcome": outcome, "memory": result})


class MemoryRecallTool(AiTool):
    tool_id = MEMORY_TOOL_RECALL
    description = (
        "Search the asking employee's personal memory notes by meaning keywords. "
        "Use when you need to check what is already remembered before saving, or when prior personal "
        "context would improve the answer. Returns note ids, categories and text."
    )
    input_model = MemoryRecallArgs
    stage = "checking_memory"

    def execute(self, *, context: AiToolExecutionContext, args: MemoryRecallArgs) -> AiToolResult:
        result = memory_notes.recall_notes(
            user_id=int(context.user_id),
            query=args.query or "",
            limit=int(args.limit or 10),
        )
        return AiToolResult(tool_id=self.tool_id, ok=True, data=result)


class MemoryForgetTool(AiTool):
    tool_id = MEMORY_TOOL_FORGET
    description = (
        "Delete one of the asking employee's personal memory notes when the user asks to forget it "
        "or it is no longer true. Prefer the exact memory_id from memory.list/memory.recall; "
        "the freeform text match fails when ambiguous — then list notes and retry with the id."
    )
    input_model = MemoryForgetArgs
    stage = "checking_memory"

    def execute(self, *, context: AiToolExecutionContext, args: MemoryForgetArgs) -> AiToolResult:
        if context.user_payload.get("_shared_actions"):
            return _memory_draft(self.tool_id, context, args)
        try:
            if args.memory_id:
                result = memory_notes.forget_note_by_id(
                    user_id=int(context.user_id), memory_id=args.memory_id,
                )
            elif args.text:
                result = memory_notes.forget_note_by_text(
                    user_id=int(context.user_id), text=args.text,
                )
            else:
                return _error_result(
                    self.tool_id,
                    "memory_forget_needs_target",
                    "Нужен memory_id или текст заметки, которую требуется забыть.",
                )
        except LookupError:
            return _error_result(
                self.tool_id,
                "memory_not_found",
                "Такая заметка не найдена в памяти пользователя.",
            )
        except ValueError:
            return _error_result(
                self.tool_id,
                "memory_match_ambiguous",
                "Найдено несколько похожих заметок; вызови memory.list и повтори с точным memory_id.",
            )
        return AiToolResult(tool_id=self.tool_id, ok=True, data=result)


class MemoryListTool(AiTool):
    tool_id = MEMORY_TOOL_LIST
    description = (
        "List the asking employee's personal memory notes with exact ids. "
        "Use before memory.forget when the exact note id is unknown."
    )
    input_model = MemoryListArgs
    stage = "checking_memory"

    def execute(self, *, context: AiToolExecutionContext, args: MemoryListArgs) -> AiToolResult:
        result = memory_notes.list_notes(
            user_id=int(context.user_id), limit=int(args.limit or 50),
        )
        return AiToolResult(tool_id=self.tool_id, ok=True, data=result)


for _tool in (MemorySaveTool, MemoryRecallTool, MemoryForgetTool, MemoryListTool):
    ai_tool_registry.register(_tool())
