from __future__ import annotations

import asyncio
import contextvars
import functools
import logging
import threading
import time
from concurrent.futures import CancelledError as FutureCancelledError, Future, ThreadPoolExecutor, TimeoutError as FutureTimeoutError
from dataclasses import dataclass, replace
from typing import Any

from pydantic import ValidationError

from backend.ai_chat.tools.base import AiTool, AiToolResult, AiToolValidationError
from backend.ai_chat.tools.context import (
    AiToolCancelledError,
    AiToolExecutionContext,
    TOOL_EFFECT_READ,
    tool_effect,
)
from backend.ai_chat.timeouts import (
    ai_sql_query_timeout_sec,
    ai_tool_executor_max_pending,
    ai_tool_executor_workers,
    ai_tool_wall_timeout_sec,
)


logger = logging.getLogger(__name__)

_tool_executor_lock = threading.Lock()
_tool_executor_pool: ThreadPoolExecutor | None = None

# A1 capacity accounting. ``in_flight`` = calls submitted and not yet finished
# (running OR still waiting in the executor queue). It is released ONLY by the
# future's done callback — i.e. when the task actually ends, never when the
# caller merely stops waiting. ``leaked_now`` = timed-out calls whose threads
# are still alive; the gauge goes back down when the abandoned thread finally
# finishes (driver timeouts are what usually free it).
_capacity_lock = threading.Lock()
_in_flight = 0
_leaked_now = 0
_leaked_total = 0
_rejected_total = 0
_queue_timeout_total = 0
_submitted_total = 0
# Generation guards the test-only reset: a done callback from a task that was
# abandoned BEFORE the reset must not decrement the fresh counters below zero.
_generation = 0


def _tool_executor() -> ThreadPoolExecutor:
    """Dedicated executor for tool calls (A1). Kept separate from the asyncio
    default executor so abandoned calls never starve the worker's own
    to_thread slots. Threads are standard non-daemon TPE threads: a thread
    leaked in a driver call that never returns keeps the process resident —
    there is no safe in-process recovery for that (see A1 report §9)."""
    global _tool_executor_pool
    with _tool_executor_lock:
        if _tool_executor_pool is None:
            _tool_executor_pool = ThreadPoolExecutor(
                max_workers=ai_tool_executor_workers(),
                thread_name_prefix="ai-tool",
            )
    return _tool_executor_pool


def ai_tool_leaked_count() -> int:
    """Leaked tool calls whose worker threads are still alive right now."""
    with _capacity_lock:
        return _leaked_now


def ai_tool_executor_stats() -> dict[str, Any]:
    """Diagnostic snapshot of the tool executor (A1, degraded-state signal)."""
    workers = ai_tool_executor_workers()
    max_pending = ai_tool_executor_max_pending()
    with _capacity_lock:
        return {
            "workers": workers,
            "max_pending": max_pending,
            "capacity": workers + max_pending,
            "in_flight": _in_flight,
            "leaked_now": _leaked_now,
            "leaked_total": _leaked_total,
            "rejected_total": _rejected_total,
            "queue_timeout_total": _queue_timeout_total,
            "submitted_total": _submitted_total,
            "degraded": bool(_leaked_now) or _in_flight >= workers + max_pending,
        }


def _reset_tool_executor_state_for_tests() -> None:
    """Test-only reset of pool + counters (leaked threads, if any, still die
    with the process — this only rebuilds accounting)."""
    global _tool_executor_pool, _generation
    global _in_flight, _leaked_now, _leaked_total, _rejected_total, _queue_timeout_total, _submitted_total
    with _tool_executor_lock:
        if _tool_executor_pool is not None:
            _tool_executor_pool.shutdown(wait=False, cancel_futures=True)
            _tool_executor_pool = None
    with _capacity_lock:
        _generation += 1
        _in_flight = 0
        _leaked_now = 0
        _leaked_total = 0
        _rejected_total = 0
        _queue_timeout_total = 0
        _submitted_total = 0


def _normalize_text(value: object) -> str:
    return str(value or "").strip()


class _LinkedToolCancellationEvent:
    """Per-tool cancellation token linked to the caller-owned parent token.

    Timeout/deadline cancellation is local to one invocation. Parent cancellation
    still propagates through ``is_set()`` without mutating a run-wide/shared event.
    """

    def __init__(self, parent: object | None) -> None:
        self._local = threading.Event()
        self._parent = parent

    def set(self) -> None:
        self._local.set()

    def is_set(self) -> bool:
        if self._local.is_set():
            return True
        parent = self._parent
        if parent is None:
            return False
        is_set = getattr(parent, "is_set", None)
        try:
            return bool(is_set()) if callable(is_set) else bool(parent)
        except Exception:
            return False

    def wait(self, timeout: float | None = None) -> bool:
        """threading.Event-compatible wait, including parent cancellation."""
        if self.is_set():
            return True
        deadline = None if timeout is None else time.monotonic() + max(0.0, float(timeout))
        while True:
            remaining = None if deadline is None else deadline - time.monotonic()
            if remaining is not None and remaining <= 0:
                return self.is_set()
            slice_sec = 0.05 if remaining is None else min(0.05, remaining)
            self._local.wait(slice_sec)
            if self.is_set():
                return True


@dataclass(slots=True)
class _BoundedSubmission:
    """Internal executor submission state shared by sync and async waiters."""

    future: Future | None
    timeout_sec: float
    state: dict[str, Any] | None
    immediate_result: tuple[AiToolResult, dict[str, Any]] | None
    driver_cancellation_event: object | None = None


class AiToolRegistry:
    def __init__(self) -> None:
        self._tools: dict[str, AiTool] = {}

    def register(self, tool: AiTool) -> None:
        tool_id = _normalize_text(getattr(tool, "tool_id", None))
        if not tool_id:
            raise ValueError("tool_id is required")
        self._tools[tool_id] = tool

    def get(self, tool_id: str) -> AiTool | None:
        return self._tools.get(_normalize_text(tool_id))

    def list_specs(self, *, tool_ids: list[str] | None = None) -> list[dict[str, Any]]:
        allowed_ids = {
            _normalize_text(item)
            for item in list(tool_ids or [])
            if _normalize_text(item)
        }
        tools = list(self._tools.values())
        if tool_ids is not None:
            tools = [tool for tool in tools if tool.tool_id in allowed_ids]
        return [tool.to_prompt_spec() for tool in tools]

    def execute(
        self,
        *,
        tool_id: str,
        raw_args: Any,
        context: AiToolExecutionContext,
    ) -> tuple[AiToolResult, dict[str, Any]]:
        normalized_tool_id = _normalize_text(tool_id)
        started_at = time.perf_counter()
        tool = self.get(normalized_tool_id)
        if tool is None:
            raise AiToolValidationError(f"Unknown tool: {normalized_tool_id or 'unknown'}")
        if normalized_tool_id not in set(context.enabled_tools or []):
            raise AiToolValidationError(f"Tool is disabled for this bot: {normalized_tool_id}")
        if tool.admin_only and not context.is_admin:
            raise PermissionError(f"Tool requires admin access: {normalized_tool_id}")
        # AG-2: re-check the employee's portal permission so a tool call cannot
        # be forged past the spec filter (lazy import: tools -> tool_permissions
        # -> tools.context would otherwise form an import cycle).
        from backend.ai_chat.tool_permissions import tool_required_permissions, user_can_use_tool

        if not user_can_use_tool(normalized_tool_id, context.user_payload):
            required = ", ".join(tool_required_permissions(normalized_tool_id))
            raise PermissionError(
                f"Нет доступа к данным ({normalized_tool_id}): "
                f"требуется право {required or 'admin'} у сотрудника"
            )
        try:
            shared_model = getattr(tool, "shared_draft_model", None)
            if shared_model is not None and context.intent_mode == "act_draft" and context.user_payload.get("_shared_actions"):
                args = shared_model.model_validate(raw_args)
            elif (context.intent_mode == "read" and context.user_payload.get("_shared_actions")
                  and getattr(tool, "shared_read_model", None) is not None):
                args = tool.shared_read_model.model_validate(raw_args)
            else:
                args = tool.validate_args(raw_args)
        except ValidationError as exc:
            detail_parts: list[str] = []
            field_path: str | None = None
            for index, error in enumerate(exc.errors()[:5]):
                loc = ".".join(str(item) for item in error.get("loc", ())) or "args"
                msg = _normalize_text(error.get("msg"))
                detail_parts.append(f"{loc}: {msg}" if msg else loc)
                if index == 0 and loc:
                    field_path = loc
            detail = "; ".join(detail_parts) or "schema validation failed"
            logger.warning(
                "ai_tool_validation_failed tool_id=%s errors=%s",
                normalized_tool_id,
                detail,
            )
            error_text = f"Invalid tool arguments for {normalized_tool_id}: {detail}"
            err = AiToolValidationError(error_text)
            # Attach structured diagnostic so the orchestrator can surface it to the LLM.
            err.tool_id = normalized_tool_id  # type: ignore[attr-defined]
            err.field_path = field_path  # type: ignore[attr-defined]
            err.detail = detail  # type: ignore[attr-defined]
            raise err from exc
        # Trusted server-side cancellation/deadline checkpoints run before any
        # service work starts. This is the only case where "never ran" is true.
        if context.cancellation_requested():
            return self._error_result(
                tool_id=normalized_tool_id,
                context=context,
                error_code="tool_cancelled",
                error_text="Вызов инструмента отменён до начала выполнения.",
                message="Запрос был отменён до начала выполнения — операция гарантированно не выполнялась.",
                latency_ms=max(0, int((time.perf_counter() - started_at) * 1000)),
            )
        deadline_remaining = context.deadline_remaining_sec()
        if deadline_remaining is not None and deadline_remaining <= 0:
            return self._error_result(
                tool_id=normalized_tool_id,
                context=context,
                error_code="tool_deadline_exceeded",
                error_text="Серверный deadline вызова инструмента истёк до начала выполнения.",
                message="Серверный deadline истёк до начала выполнения — операция гарантированно не выполнялась.",
                latency_ms=max(0, int((time.perf_counter() - started_at) * 1000)),
            )

        # A1: scope the SQL Server statement timeout to this tool call so a
        # hung ITINVENT query dies at the driver instead of blocking the run.
        # When the caller supplied a narrower trusted deadline, propagate it to
        # the real driver timeout instead of merely stopping the waiter.
        from backend.database.connection import ai_sql_cancellation_event, ai_sql_query_deadline, ai_sql_query_timeout

        sql_timeout_sec = ai_sql_query_timeout_sec()
        if deadline_remaining is not None:
            sql_timeout_sec = max(1, min(sql_timeout_sec, int(deadline_remaining + 0.999)))
        sql_timeout_context = ai_sql_query_timeout.set(sql_timeout_sec)
        sql_deadline_context = ai_sql_query_deadline.set(context.deadline_monotonic)
        sql_cancellation_context = ai_sql_cancellation_event.set(context.cancellation_event)
        try:
            from backend.ai_chat.inventory_scope import tool_scope
            with tool_scope(context):
                result = tool.execute(context=context, args=args)
        except AiToolCancelledError:
            return self._error_result(
                tool_id=normalized_tool_id,
                context=context,
                error_code="tool_cancelled",
                error_text="Вызов инструмента отменён.",
                message=(
                    "Выполнение остановлено на cooperative cancellation checkpoint. "
                    "Операция не была доведена до конца; для read-only инструмента повтор безопасен."
                ),
                latency_ms=max(0, int((time.perf_counter() - started_at) * 1000)),
            )
        except Exception:
            if context.cancellation_requested():
                # SQLCancel/driver cancellation often surfaces as a driver-specific
                # exception. The worker has now actually finished, so a controlled
                # cancellation result is truthful; it still does not claim that a
                # mutation was rolled back or that a retry is always meaningless.
                logger.info(
                    "ai_tool_cancelled_driver_exit run_id=%s conversation_id=%s tool_id=%s",
                    getattr(context, "run_id", None) or "-",
                    getattr(context, "conversation_id", None) or "-",
                    normalized_tool_id or "-",
                    exc_info=True,
                )
                return self._error_result(
                    tool_id=normalized_tool_id,
                    context=context,
                    error_code="tool_cancelled",
                    error_text="Выполнение прервано после запроса отмены.",
                    message=(
                        "Запрос отмены был получен. Выполнение завершилось без нормального "
                        "результата; для read-only операции изменения не запрашивались."
                    ),
                    latency_ms=max(0, int((time.perf_counter() - started_at) * 1000)),
                )
            raise
        finally:
            ai_sql_cancellation_event.reset(sql_cancellation_context)
            ai_sql_query_deadline.reset(sql_deadline_context)
            ai_sql_query_timeout.reset(sql_timeout_context)
        latency_ms = max(0, int((time.perf_counter() - started_at) * 1000))
        audit_row = {
            "tool_id": normalized_tool_id,
            "database_id": _normalize_text(result.database_id or context.effective_database_id) or None,
            "status": "ok" if bool(result.ok) else "error",
            "latency_ms": latency_ms,
            "conversation_id": context.conversation_id,
            "bot_id": context.bot_id,
            "user_id": int(context.user_id or 0),
        }
        logger.info(
            "ai_tool_call user_id=%s bot_id=%s conversation_id=%s tool_id=%s database_id=%s status=%s latency_ms=%s",
            audit_row["user_id"],
            audit_row["bot_id"],
            audit_row["conversation_id"],
            audit_row["tool_id"],
            audit_row["database_id"] or "-",
            audit_row["status"],
            audit_row["latency_ms"],
        )
        return result, audit_row

    def _submit_bounded(
        self,
        *,
        tool_id: str,
        raw_args: Any,
        context: AiToolExecutionContext,
        max_wait_sec: float | None = None,
    ) -> _BoundedSubmission:
        """Validate admission and submit a tool to the existing dedicated executor.

        This is the single submission path for the synchronous server-AI caller
        and the asynchronous MCP caller. It intentionally does not create a
        second executor or change the capacity/cancellation accounting.
        """
        global _in_flight, _leaked_now, _leaked_total, _rejected_total, _submitted_total
        normalized_tool_id = _normalize_text(tool_id)
        run_allowed = getattr(context, "run_allowed_tools", None)
        if run_allowed is not None and normalized_tool_id not in run_allowed:
            try:
                context.mode_denied_calls = int(getattr(context, "mode_denied_calls", 0) or 0) + 1
            except Exception:
                pass
            logger.info(
                "ai_tool_mode_denied run_id=%s conversation_id=%s tool_id=%s intent_mode=%s",
                getattr(context, "run_id", None) or "-",
                getattr(context, "conversation_id", None) or "-",
                normalized_tool_id or "-",
                getattr(context, "intent_mode", None) or "-",
            )
            return _BoundedSubmission(
                future=None,
                timeout_sec=0.0,
                state=None,
                immediate_result=self._error_result(
                    tool_id=normalized_tool_id,
                    context=context,
                    error_code="tool_mode_denied",
                    error_text="Инструмент недоступен в режиме текущего запуска.",
                    message=(
                        "Текущий режим запуска не разрешает этот инструмент. "
                        "Ответь без его вызова или попроси пользователя переформулировать поручение."
                    ),
                    latency_ms=0,
                ),
            )
        tool = self.get(normalized_tool_id)
        timeout_sec = ai_tool_wall_timeout_sec()
        tool_timeout = getattr(tool, "timeout_sec", None) if tool is not None else None
        if tool_timeout:
            timeout_sec = max(1.0, min(1800.0, float(tool_timeout)))
        if max_wait_sec is not None:
            # A caller-supplied batch/request deadline can only narrow the wait.
            # It never widens the tool's own wall timeout.
            timeout_sec = max(0.05, min(timeout_sec, float(max_wait_sec)))

        capacity = ai_tool_executor_workers() + ai_tool_executor_max_pending()
        with _capacity_lock:
            if _in_flight >= capacity:
                _rejected_total += 1
                rejected_total = _rejected_total
            else:
                rejected_total = -1
                _in_flight += 1
                _submitted_total += 1
        if rejected_total >= 0:
            logger.warning(
                "ai_tool_rejected run_id=%s conversation_id=%s tool_id=%s capacity=%s rejected_total=%s",
                getattr(context, "run_id", None) or "-",
                getattr(context, "conversation_id", None) or "-",
                normalized_tool_id or "-",
                capacity,
                rejected_total,
            )
            return _BoundedSubmission(
                future=None,
                timeout_sec=timeout_sec,
                state=None,
                immediate_result=self._error_result(
                    tool_id=normalized_tool_id,
                    context=context,
                    error_code="tool_capacity_exceeded",
                    error_text="ИИ-ассистент перегружен: вызов инструмента отклонён — попробуйте позже.",
                    message=(
                        "Сервис ИИ перегружен: все слоты выполнения инструментов заняты. "
                        "Вызов НЕ был поставлен в очередь и гарантированно не выполнялся — "
                        "повтор безопасен, но лучше подождать."
                    ),
                    latency_ms=0,
                ),
            )

        driver_cancellation_event = _LinkedToolCancellationEvent(context.cancellation_event)
        execution_context = replace(context, cancellation_event=driver_cancellation_event)
        # copy_context: preserve contextvars (SQL timeout scope is set inside
        # execute() anyway; this keeps any other request-scoped vars intact).
        ctx = contextvars.copy_context()
        call = functools.partial(
            self.execute,
            tool_id=tool_id,
            raw_args=raw_args,
            context=execution_context,
        )
        # Done callback: the ONLY place capacity is released — on actual task
        # completion (or successful pre-start cancellation), never on caller
        # timeout. ``state`` is shared with the timeout path under the lock.
        state = {"leaked": False, "gen": _generation}

        def _on_done(_fut, _state=state) -> None:
            global _in_flight, _leaked_now
            with _capacity_lock:
                if _state["gen"] != _generation:
                    return  # pre-reset task: do not corrupt fresh counters
                _in_flight -= 1
                if _state["leaked"]:
                    _leaked_now -= 1

        # submit()/callback registration may raise. Three distinct failure
        # shapes are handled differently: never queued, cancelled while queued,
        # or already running without the accounting callback.
        future = None
        submit_failed = False
        callback_failed = False
        try:
            future = _tool_executor().submit(ctx.run, call)
        except Exception:
            submit_failed = True
        else:
            try:
                future.add_done_callback(_on_done)
            except Exception:
                callback_failed = True
        if submit_failed or (callback_failed and future.cancel()):
            with _capacity_lock:
                _in_flight -= 1
                _rejected_total += 1
            logger.exception(
                "ai_tool_submit_failed run_id=%s tool_id=%s — capacity released",
                getattr(context, "run_id", None) or "-",
                normalized_tool_id or "-",
            )
            return _BoundedSubmission(
                future=None,
                timeout_sec=timeout_sec,
                state=None,
                immediate_result=self._error_result(
                    tool_id=normalized_tool_id,
                    context=context,
                    error_code="tool_submit_failed",
                    error_text="Не удалось поставить вызов инструмента в обработку — операция не выполнялась.",
                    message=(
                        "Внутренняя ошибка планировщика инструментов: вызов не был "
                        "запущен и гарантированно не выполнялся. Повтор безопасен."
                    ),
                    latency_ms=0,
                ),
            )
        if callback_failed:
            # The task is already running/finished without our callback.
            def _release_when_done(fut, _state=state) -> None:
                try:
                    fut.result()
                except BaseException:
                    pass
                _on_done(fut, _state=_state)

            try:
                monitor = threading.Thread(
                    target=_release_when_done,
                    args=(future,),
                    daemon=True,
                    name="ai-tool-done-monitor",
                )
                monitor.start()
            except Exception:
                # Cannot even observe completion — hold the capacity as
                # leaked so stats stay honest; do NOT claim it never ran.
                with _capacity_lock:
                    state["leaked"] = True
                    _leaked_now += 1
                    _leaked_total += 1
                logger.exception(
                    "ai_tool_submit_monitor_failed run_id=%s tool_id=%s — "
                    "task running unobserved, capacity held as leaked",
                    getattr(context, "run_id", None) or "-",
                    normalized_tool_id or "-",
                )
                return _BoundedSubmission(
                    future=None,
                    timeout_sec=timeout_sec,
                    state=None,
                    immediate_result=self._error_result(
                        tool_id=normalized_tool_id,
                        context=context,
                        error_code="tool_submit_incomplete",
                        error_text="Не удалось зарегистрировать завершение вызова инструмента — результат неизвестен.",
                        message=(
                            "Внутренняя ошибка планировщика: операция МОГЛА быть "
                            "выполнена — результат неизвестен, повтор допустим "
                            "только после проверки."
                        ),
                        latency_ms=0,
                    ),
                )
            logger.warning(
                "ai_tool_callback_failed run_id=%s tool_id=%s — done-monitor attached",
                getattr(context, "run_id", None) or "-",
                normalized_tool_id or "-",
            )
        return _BoundedSubmission(
            future=future,
            timeout_sec=timeout_sec,
            state=state,
            immediate_result=None,
            driver_cancellation_event=driver_cancellation_event,
        )

    def _future_timeout_result(
        self,
        *,
        future: Future,
        state: dict[str, Any],
        timeout_sec: float,
        normalized_tool_id: str,
        context: AiToolExecutionContext,
        driver_cancellation_event: object | None = None,
    ) -> tuple[AiToolResult, dict[str, Any]]:
        """Classify a waiter timeout without pretending a running thread stopped."""
        global _leaked_now, _leaked_total, _queue_timeout_total
        # future.cancel() runs done callbacks synchronously in this thread, and
        # _on_done takes _capacity_lock — cancel() must never be called while
        # holding it. First mark the timeout under the lock, then cancel outside.
        with _capacity_lock:
            if future.done():
                outcome = "finished"
                leaked_now = _leaked_now
            else:
                state["leaked"] = True
                _leaked_now += 1
                _leaked_total += 1
                leaked_now = _leaked_now
                outcome = "pending"
        if outcome == "finished":
            if not future.cancelled():
                return future.result()
            # A cancellation notification can win before the timeout waiter
            # inspects the future. Cancelled queued work is a controlled
            # never-started outcome, not an internal error and not a leak.
            with _capacity_lock:
                _queue_timeout_total += 1
            outcome = "queue_timeout"
        # If the task was still queued it never ran (queue timeout, not a leak);
        # if it is running the leak marking stands. A task that finished in
        # between returns its real result — the callback already netted accounting.
        elif future.cancel():
            with _capacity_lock:
                state["leaked"] = False  # callback already undid the gauge
                _leaked_total -= 1
                _queue_timeout_total += 1
            outcome = "queue_timeout"
        elif future.done():
            # The future won the race with the timeout waiter. Natural finish
            # returns its real result; a successfully cancelled queued future is
            # controlled never-started work rather than CancelledError/internal.
            with _capacity_lock:
                _leaked_total -= 1
                if future.cancelled():
                    state["leaked"] = False
                    _queue_timeout_total += 1
                    outcome = "queue_timeout"
                else:
                    outcome = "finished_race"
            if outcome == "finished_race":
                return future.result()
        else:
            outcome = "leaked"
            # A waiter timeout must not mutate the caller-owned/shared event:
            # sibling calls in the same run may still be valid. For read-only
            # tools the per-invocation linked token asks cooperative drivers to
            # stop work whose outcome is already reported as unknown.
            if tool_effect(normalized_tool_id) == TOOL_EFFECT_READ:
                setter = getattr(driver_cancellation_event, "set", None)
                if callable(setter):
                    setter()
        latency_ms = int(timeout_sec * 1000)
        if outcome == "queue_timeout":
            logger.warning(
                "ai_tool_queue_timeout run_id=%s conversation_id=%s tool_id=%s timeout_sec=%s",
                getattr(context, "run_id", None) or "-",
                getattr(context, "conversation_id", None) or "-",
                normalized_tool_id or "-",
                timeout_sec,
            )
            return self._error_result(
                tool_id=normalized_tool_id,
                context=context,
                error_code="tool_queue_timeout",
                error_text=f"Вызов инструмента не начал выполняться за {int(timeout_sec)} с (очередь).",
                message=(
                    f"Инструмент не успел запуститься за {int(timeout_sec)} с — "
                    "все рабочие потоки были заняты. Операция гарантированно "
                    "не выполнялась, повтор безопасен."
                ),
                latency_ms=latency_ms,
            )
        logger.error(
            "ai_tool_timeout run_id=%s conversation_id=%s tool_id=%s timeout_sec=%s leaked_now=%s",
            getattr(context, "run_id", None) or "-",
            getattr(context, "conversation_id", None) or "-",
            normalized_tool_id or "-",
            timeout_sec,
            leaked_now,
        )
        return self._error_result(
            tool_id=normalized_tool_id,
            context=context,
            error_code="tool_timeout",
            error_text=f"Инструмент не ответил за {int(timeout_sec)} с (таймаут).",
            message=(
                f"Инструмент не ответил за {int(timeout_sec)} с. "
                "Операция могла завершиться на стороне внешней системы — "
                "результат неизвестен, повторный запрос допустим только после проверки."
            ),
            latency_ms=latency_ms,
        )

    def execute_bounded(
        self,
        *,
        tool_id: str,
        raw_args: Any,
        context: AiToolExecutionContext,
        max_wait_sec: float | None = None,
    ) -> tuple[AiToolResult, dict[str, Any]]:
        """Execute a tool call under the wall-clock bound (A1, Layer 2).

        Returns a controlled error result on timeout — the run continues with
        a tool error the model can report. The abandoned call keeps running
        inside the dedicated executor until driver timeouts free it; that
        leaked call is counted so operators can see unreclaimed capacity.
        """
        submission = self._submit_bounded(
            tool_id=tool_id,
            raw_args=raw_args,
            context=context,
            max_wait_sec=max_wait_sec,
        )
        if submission.immediate_result is not None:
            return submission.immediate_result
        future = submission.future
        assert future is not None and submission.state is not None
        try:
            return future.result(timeout=submission.timeout_sec)
        except FutureTimeoutError:
            return self._future_timeout_result(
                future=future,
                state=submission.state,
                timeout_sec=submission.timeout_sec,
                normalized_tool_id=_normalize_text(tool_id),
                context=context,
                driver_cancellation_event=submission.driver_cancellation_event,
            )

    async def execute_bounded_async(
        self,
        *,
        tool_id: str,
        raw_args: Any,
        context: AiToolExecutionContext,
        max_wait_sec: float | None = None,
        completion_callback=None,
        cancellation_handle_callback=None,
    ) -> tuple[AiToolResult, dict[str, Any]]:
        """Async waiter over the same dedicated executor.

        MCP uses this to avoid blocking a second FastAPI/anyio thread while the
        ai-tool worker is busy. The shielded wait does not cancel the underlying
        tool future implicitly. If the waiter itself is cancelled, cancellation
        is explicit: queued work is cancelled, running work keeps its truthful
        outcome-unknown semantics and ``completion_callback`` fires only when
        the underlying future actually finishes. The callback is also invoked
        for immediate admission failures, so callers can transfer ownership of
        a scarce per-user slot exactly once.
        """
        completion_lock = threading.Lock()
        completion_notified = False
        completion_attached = False

        def _notify_completion() -> None:
            nonlocal completion_notified
            if completion_callback is None:
                return
            with completion_lock:
                if completion_notified:
                    return
                completion_notified = True
            try:
                completion_callback()
            except Exception:
                logger.exception("ai_tool_completion_callback_failed tool_id=%s", _normalize_text(tool_id))

        try:
            submission = self._submit_bounded(
                tool_id=tool_id,
                raw_args=raw_args,
                context=context,
                max_wait_sec=max_wait_sec,
            )
            if submission.immediate_result is not None:
                _notify_completion()
                return submission.immediate_result
            future = submission.future
            assert future is not None and submission.state is not None
            if completion_callback is not None:
                future.add_done_callback(lambda _fut: _notify_completion())
                completion_attached = True
            if cancellation_handle_callback is not None:
                try:
                    cancellation_handle_callback(future)
                except Exception:
                    logger.exception("ai_tool_cancellation_handle_bind_failed tool_id=%s", _normalize_text(tool_id))
            try:
                return await asyncio.wait_for(
                    asyncio.shield(asyncio.wrap_future(future)),
                    timeout=submission.timeout_sec,
                )
            except FutureCancelledError:
                # Future.cancel() is only successful before the worker starts.
                # This is therefore a truthful never-ran cancellation result,
                # not an optimistic claim that a running driver operation stopped.
                return self._error_result(
                    tool_id=_normalize_text(tool_id),
                    context=context,
                    error_code="tool_cancelled",
                    error_text="Вызов инструмента отменён до начала выполнения.",
                    message=(
                        "Запрос был отменён, пока ожидал свободный worker. "
                        "Операция гарантированно не выполнялась, повтор безопасен."
                    ),
                    latency_ms=0,
                )
            except asyncio.TimeoutError:
                return self._future_timeout_result(
                    future=future,
                    state=submission.state,
                    timeout_sec=submission.timeout_sec,
                    normalized_tool_id=_normalize_text(tool_id),
                    context=context,
                    driver_cancellation_event=submission.driver_cancellation_event,
                )
            except asyncio.CancelledError:
                # wrap_future surfaces a cancelled concurrent future as asyncio
                # CancelledError too. Distinguish that controlled pre-start
                # cancellation from explicit cancellation of the waiter task:
                # task.cancelling() is incremented only for the latter.
                current_task = asyncio.current_task()
                explicit_waiter_cancel = bool(current_task is not None and current_task.cancelling())
                if future.cancelled() and not explicit_waiter_cancel:
                    return self._error_result(
                        tool_id=_normalize_text(tool_id),
                        context=context,
                        error_code="tool_cancelled",
                        error_text="Вызов инструмента отменён до начала выполнения.",
                        message=(
                            "Запрос был отменён, пока ожидал свободный worker. "
                            "Операция гарантированно не выполнялась, повтор безопасен."
                        ),
                        latency_ms=0,
                    )
                # Unlike the implicit asyncio cancellation of wrap_future, this
                # is an explicit cancellation decision. It can prevent queued
                # work from starting; a running thread is not claimed to stop.
                event = getattr(context, "cancellation_event", None)
                setter = getattr(event, "set", None)
                if callable(setter):
                    setter()
                future.cancel()
                raise
        except BaseException:
            # Submission itself may fail before a future exists. In that case
            # there is no deferred worker ownership, so completion ownership
            # returns to the caller immediately. Once attached, the future's
            # done callback is the single completion signal.
            if completion_callback is not None and not completion_attached:
                _notify_completion()
            raise

    @staticmethod
    def _error_result(
        *,
        tool_id: str,
        context: AiToolExecutionContext,
        error_code: str,
        error_text: str,
        message: str,
        latency_ms: int,
    ) -> tuple[AiToolResult, dict[str, Any]]:
        result = AiToolResult(
            tool_id=tool_id or "unknown",
            ok=False,
            data={"diagnostic": {"error_code": error_code, "message": message}},
            error=error_text,
        )
        audit_row = {
            "tool_id": tool_id or "unknown",
            "database_id": _normalize_text(getattr(context, "effective_database_id", None)) or None,
            "status": "error",
            "latency_ms": latency_ms,
            "conversation_id": getattr(context, "conversation_id", None),
            "bot_id": getattr(context, "bot_id", None),
            "user_id": int(getattr(context, "user_id", 0) or 0),
        }
        return result, audit_row


ai_tool_registry = AiToolRegistry()
