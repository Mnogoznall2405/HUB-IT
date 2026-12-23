"""1C Document Management (ДО) personal assignment tools — read-only.

The docflow service owns a single shared AsyncClient plus an asyncio.Semaphore
bound to the MCP request event loop. These tools therefore never create a loop
of their own: the gateway pins the trusted request loop onto the execution
context and the coroutine is scheduled onto it with run_coroutine_threadsafe
while the shaping/validation work stays in this registry worker thread.
"""
from __future__ import annotations

import asyncio
import concurrent.futures
import hashlib
import logging
import time
import uuid
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field

from backend.ai_chat.tools.base import AiTool, AiToolResult
from backend.ai_chat.tools.context import (
    DOCFLOW_TASKS_GET,
    DOCFLOW_TASKS_SEARCH,
    AiToolCancelledError,
    AiToolExecutionContext,
)
from backend.ai_chat.tools.registry import ai_tool_registry
from backend.models.docflow import (
    DocflowAvailableAction,
    DocflowTaskDetail,
    DocflowTaskListResponse,
)
from backend.services.authorization_service import PERM_DOCFLOW_ACT, authorization_service
from backend.services.docflow_service import docflow_service

logger = logging.getLogger(__name__)

_SEARCH_ITEM_KEYS = (
    "number", "title", "task_type_label", "due_at", "author",
    "completed", "completed_at", "business_state", "importance",
)
_DETAIL_EXTRA_KEYS = (
    "description", "subject", "result", "accepted", "process_type_label",
    "created_at", "requires_digital_signature", "files_incomplete",
)
_LIST_META_KEYS = (
    "scope", "offset", "total", "has_more", "next_offset",
    "truncated", "as_of", "source",
)


class SearchArgs(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True, str_strip_whitespace=True)
    scope: Literal['inbox', 'completed', 'all'] = 'inbox'
    q: str = Field(default='', max_length=200, description='Optional title, number, subject or author. Leave empty to list assignments; do not pass the name of the system.')
    limit: int = Field(default=10, ge=1, le=20)
    offset: int = Field(default=0, ge=0, le=10000)


class TaskArgs(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    task_ref: str = Field(pattern=r'^[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$')


def _error_for(exc: Exception) -> tuple[str, str]:
    """Safe (message, diagnostic code) for a service failure — never raw details."""
    code = str(getattr(exc, 'code', '') or '')
    if code in ('DOCFLOW_CREDENTIALS_REQUIRED', 'DOCFLOW_AUTH_INVALID'):
        return (
            'Подключение к 1С:Документообороту не настроено или логин/пароль устарели. '
            'Настройте или обновите его в HUB в разделе «Документооборот».',
            code,
        )
    if code == 'DOCFLOW_NOT_FOUND':
        return (
            'Задание не найдено или недоступно этому сотруднику в 1С.',
            code,
        )
    if isinstance(exc, TimeoutError) or isinstance(exc, concurrent.futures.TimeoutError):
        return (
            '1С:Документооборот не ответил вовремя. Повторите запрос позже.',
            'DOCFLOW_TIMEOUT',
        )
    if code in ('DOCFLOW_1C_UNAVAILABLE', 'DOCFLOW_MAPPING_REQUIRED', 'DOCFLOW_CONFIGURATION_ERROR'):
        return (
            'Сервис 1С:Документооборота сейчас недоступен. Это не означает, что заданий нет.',
            code,
        )
    return (
        'Не удалось получить данные 1С:Документооборота. Это не означает, что заданий нет.',
        'DOCFLOW_ERROR',
    )


def _canonical_ref(value: object) -> str | None:
    try:
        return str(uuid.UUID(str(value or '').strip()))
    except (ValueError, AttributeError, TypeError):
        return None


class DocflowReadTool(AiTool):
    """Shared synchronous base: gating, loop scheduling, error mapping."""

    stage = 'checking_itinvent'

    async def read(self, context: AiToolExecutionContext, args: BaseModel) -> Any:
        raise NotImplementedError

    def project(self, payload: Any, args: BaseModel) -> dict[str, Any]:
        raise NotImplementedError

    def execute(self, *, context: AiToolExecutionContext, args: BaseModel) -> AiToolResult:
        # Lazy: tool_permissions imports tool ids from tools.context, so a
        # module-level import here would close the import cycle.
        from backend.ai_chat.tool_permissions import user_can_use_tool

        allowed = (
            context.bot_id == 'hub-assistant-mcp'
            and context.intent_mode == 'read'
            and self.tool_id in list(context.enabled_tools or [])
            and int(context.user_id or 0) > 0
            and int(context.user_id) == int(context.user_payload.get('id') or 0)
            and user_can_use_tool(self.tool_id, context.user_payload)
        )
        if not allowed:
            return AiToolResult(
                tool_id=self.tool_id, ok=False,
                error='Инструмент 1С:Документооборота недоступен в этом контексте.',
                data={'diagnostic': {'error_code': 'DOCFLOW_TOOL_DENIED'}},
            )
        loop = context.request_loop
        try:
            running = loop is not None and loop.is_running()
        except Exception:
            running = False
        if not running:
            # No fallback loop: the service AsyncClient/semaphore belongs to the
            # request loop only, so any improvised loop would corrupt its state.
            return AiToolResult(
                tool_id=self.tool_id, ok=False,
                error='Сервис 1С:Документооборота сейчас недоступен. Это не означает, что заданий нет.',
                data={'diagnostic': {'error_code': 'DOCFLOW_LOOP_UNAVAILABLE'}},
            )
        try:
            context.raise_if_cancelled()
            remaining = context.deadline_remaining_sec()
            end = time.monotonic() + min(75.0, remaining if remaining is not None else 75.0)
            future = asyncio.run_coroutine_threadsafe(self.read(context, args), loop)
            try:
                while not future.done():
                    context.raise_if_cancelled()
                    left = end - time.monotonic()
                    if left <= 0:
                        raise TimeoutError('docflow request budget exhausted')
                    concurrent.futures.wait([future], timeout=min(left, 0.2))
                context.raise_if_cancelled()
                payload = future.result()
                return AiToolResult(tool_id=self.tool_id, ok=True, data=self.project(payload, args))
            finally:
                if not future.done():
                    future.cancel()
        except AiToolCancelledError:
            raise
        except Exception as exc:
            logger.warning(
                'ai docflow tool failed tool_id=%s error_type=%s',
                self.tool_id, type(exc).__name__,
            )
            message, code = _error_for(exc)
            return AiToolResult(
                tool_id=self.tool_id, ok=False, error=message,
                data={'diagnostic': {'error_code': code}},
            )


class DocflowTasksSearchTool(DocflowReadTool):
    tool_id = DOCFLOW_TASKS_SEARCH
    input_model = SearchArgs
    description = (
        'List or search the asking employee\'s own 1C:Document Management (ДО) assignments: '
        'inbox (default), completed or both. NOT HUB tasks. Empty q lists assignments; '
        'continue pagination with next_offset while has_more is true.'
    )

    async def read(self, context: AiToolExecutionContext, args: SearchArgs) -> Any:
        return await docflow_service.list_tasks(
            user_id=int(context.user_id),
            scope=args.scope,
            search=args.q,
            limit=int(args.limit),
            offset=int(args.offset),
            correlation_id=str(context.run_id or ''),
        )

    def project(self, payload: Any, args: SearchArgs) -> dict[str, Any]:
        # Fail closed on a broken payload shape: silently treating a missing or
        # non-list items field as an empty inbox would fabricate a wrong answer.
        if not isinstance(payload, dict) or not isinstance(payload.get('items'), list):
            raise ValueError('Missing docflow tasks')
        validated = DocflowTaskListResponse.model_validate(payload)
        data = validated.model_dump(mode='json', include=set(_LIST_META_KEYS))
        # Bounded identity of the exact search term (empty included), independent of
        # limit/offset: the GUI may group contiguous pages of one search without ever
        # seeing the raw text. Scope is checked separately; this is no permission.
        data['search_key'] = hashlib.sha256(args.q.encode('utf-8')).hexdigest()
        items = []
        sliced = len(validated.items) > int(args.limit)
        for item in validated.items[: int(args.limit)]:
            ref = _canonical_ref(item.ref)
            if not ref:
                # A row without a valid canonical task id is a broken mapping:
                # failing closed beats presenting a list the model cannot follow up.
                raise ValueError('Invalid docflow task ref')
            row = {'ref': ref}
            for key in _SEARCH_ITEM_KEYS:
                row[key] = getattr(item, key, None)
            items.append(row)
        data['items'] = items
        data['returned_count'] = len(items)
        if sliced:
            # The upstream page was larger than requested: the employee must be
            # able to continue exactly where this projection stopped.
            data.update(has_more=True, truncated=True, next_offset=int(args.offset) + len(items))
        return data


def _can_act(context: AiToolExecutionContext) -> bool:
    return bool(authorization_service.has_permission(
        context.user_payload.get('role'),
        PERM_DOCFLOW_ACT,
        use_custom_permissions=bool(context.user_payload.get('use_custom_permissions')),
        custom_permissions=context.user_payload.get('custom_permissions'),
    ))


class DocflowTasksGetTool(DocflowReadTool):
    tool_id = DOCFLOW_TASKS_GET
    input_model = TaskArgs
    description = (
        'Open one own 1C:Document Management assignment by exact task_ref UUID from '
        'docflow.tasks.search: description, files (names/sizes), related objects and the '
        'server-authorized action choices when the employee may act. Read-only: an action '
        'is applied only by the employee in the HUB portal.'
    )

    async def read(self, context: AiToolExecutionContext, args: TaskArgs) -> Any:
        can_act = _can_act(context)
        detail = await docflow_service.get_task_detail(
            user_id=int(context.user_id),
            task_ref=str(uuid.UUID(args.task_ref)),
            correlation_id=str(context.run_id or ''),
            can_act=can_act,
            include_related=True,
        )
        # The permission snapshot travels with the payload: tool instances are
        # singletons shared by concurrent runs, so it must never live on self.
        return (detail, can_act)

    def project(self, payload: Any, args: TaskArgs) -> dict[str, Any]:
        detail, can_act = payload
        validated = DocflowTaskDetail.model_validate(detail)
        canonical = _canonical_ref(validated.ref)
        expected = str(uuid.UUID(args.task_ref))
        if not canonical or canonical != expected:
            # Fail closed: a mismatched detail must never be presented as the
            # requested assignment — the model would act on wrong facts.
            raise ValueError('docflow detail ref mismatch')
        data: dict[str, Any] = {'ref': canonical}
        for key in _SEARCH_ITEM_KEYS + _DETAIL_EXTRA_KEYS:
            data[key] = getattr(validated, key, None)
        files = list(validated.files or [])
        related = list(validated.related_objects or [])
        data['files'] = [
            {'name': str(item.name or '')[:240], 'size': int(item.size or 0)}
            for item in files[:100]
        ]
        data['related_objects'] = [
            {
                'title': str(item.title or '')[:400],
                'object_type_label': (str(item.object_type_label)[:200] if item.object_type_label else None),
            }
            for item in related[:50]
        ]
        if len(files) > 100 or len(related) > 50:
            # The projection shortened a server list: never present it as complete.
            data['files_incomplete'] = True
            data['truncated'] = True
        # Action choices are exposed only when the exact permission snapshot the
        # service call was authorized with allows acting AND the service pinned a
        # live state token for a task that is neither completed nor signature-bound.
        state_token_present = bool(str(validated.state_token or '').strip())
        actions_allowed = bool(
            can_act
            and state_token_present
            and not validated.completed
            and not validated.requires_digital_signature
        )
        actions: list[dict[str, Any]] = []
        if actions_allowed:
            for action in list(validated.available_actions or [])[:10]:
                checked = DocflowAvailableAction.model_validate(action)
                actions.append({
                    'code': checked.code,
                    'label': checked.label,
                    'comment_mode': checked.comment_mode,
                })
        data['available_actions'] = actions
        if not actions:
            if not can_act:
                reason = 'Нет разрешения на выполнение действий в 1С:Документообороте.'
            elif validated.completed:
                reason = 'Задание уже завершено.'
            elif validated.requires_digital_signature:
                reason = 'Для этого задания требуется электронная подпись. Выполните действие в 1С.'
            else:
                # Never echo arbitrary upstream reason text into the model context.
                reason = 'Для этого задания действия сейчас недоступны. Проверьте карточку в разделе «Документооборот».'
            data['actions_unavailable_reason'] = reason[:300]
        return data


ai_tool_registry.register(DocflowTasksSearchTool())
ai_tool_registry.register(DocflowTasksGetTool())
