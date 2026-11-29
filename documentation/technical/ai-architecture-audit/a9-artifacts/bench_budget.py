# -*- coding: utf-8 -*-
"""Deterministic paid-benchmark spending guard.

The guard is deliberately small and dependency-free. It is conservative: before
each provider call it reserves the configured worst-case input/output budget for
that call, then replaces the reservation accounting with actual provider usage
when the call returns. Missing usage is counted at the conservative bound, never
as zero.
"""

from __future__ import annotations

import threading
from dataclasses import dataclass, field
from functools import wraps
from typing import Any


class BudgetExceeded(RuntimeError):
    """Raised before a paid call that may cross the approved benchmark cap."""

    def __init__(self, reason: str, snapshot: dict[str, int | str]):
        super().__init__(reason)
        self.reason = reason
        self.snapshot = snapshot


def _synchronized(fn):
    @wraps(fn)
    def wrapper(self, *args, **kwargs):
        with self._lock:
            return fn(self, *args, **kwargs)
    return wrapper



@dataclass
class BenchSpendGuard:
    max_input_tokens: int = 0
    max_output_tokens: int = 0
    max_llm_calls: int = 0
    input_per_call_bound: int = 128_000
    output_per_call_bound: int = 4_096
    _lock: threading.RLock = field(default_factory=threading.RLock, init=False, repr=False, compare=False)
    input_tokens: int = 0
    output_tokens: int = 0
    llm_calls: int = 0
    tripped_reason: str = ""

    @property
    def enabled(self) -> bool:
        return bool(self.max_input_tokens or self.max_output_tokens or self.max_llm_calls)

    @property
    def tripped(self) -> bool:
        return bool(self.tripped_reason)

    @_synchronized
    def snapshot(self) -> dict[str, int | str]:
        return {
            "input_tokens": self.input_tokens,
            "output_tokens": self.output_tokens,
            "llm_calls": self.llm_calls,
            "max_input_tokens": self.max_input_tokens,
            "max_output_tokens": self.max_output_tokens,
            "max_llm_calls": self.max_llm_calls,
            "input_per_call_bound": self.input_per_call_bound,
            "output_per_call_bound": self.output_per_call_bound,
            "tripped_reason": self.tripped_reason,
        }

    def _trip(self, reason: str) -> BudgetExceeded:
        self.tripped_reason = reason
        return BudgetExceeded(reason, self.snapshot())

    @_synchronized
    def check_before_call(self, input_bound: int | None = None, output_bound: int | None = None) -> None:
        """Fail closed before a call that may cross any configured cap."""
        if not self.enabled:
            return
        input_bound = max(1, int(input_bound or self.input_per_call_bound))
        output_bound = max(1, int(output_bound or self.output_per_call_bound))
        if self.tripped:
            raise self._trip(self.tripped_reason)
        if self.max_llm_calls and self.llm_calls + 1 > self.max_llm_calls:
            raise self._trip(
                f"benchmark budget: llm call cap would be exceeded "
                f"({self.llm_calls + 1}>{self.max_llm_calls})"
            )
        if self.max_input_tokens and self.input_tokens + input_bound > self.max_input_tokens:
            raise self._trip(
                f"benchmark budget: input token cap may be exceeded "
                f"({self.input_tokens + input_bound}>{self.max_input_tokens})"
            )
        if self.max_output_tokens and self.output_tokens + output_bound > self.max_output_tokens:
            raise self._trip(
                f"benchmark budget: output token cap may be exceeded "
                f"({self.output_tokens + output_bound}>{self.max_output_tokens})"
            )

    @staticmethod
    def _usage_int(usage: dict[str, Any], *names: str) -> int | None:
        for name in names:
            value = usage.get(name)
            if value is None:
                continue
            try:
                return max(0, int(value))
            except (TypeError, ValueError):
                return None
        return None


    @_synchronized
    def begin_call(self, input_bound: int | None = None, output_bound: int | None = None) -> tuple[int, int]:
        """Reserve a conservative worst-case call and return the reservation."""
        input_bound = max(1, int(input_bound or self.input_per_call_bound))
        output_bound = max(1, int(output_bound or self.output_per_call_bound))
        self.check_before_call(input_bound, output_bound)
        self.llm_calls += 1
        self.input_tokens += input_bound
        self.output_tokens += output_bound
        return input_bound, output_bound

    @_synchronized
    def finish_call(self, usage: dict[str, Any] | None, reservation: tuple[int, int]) -> None:
        """Replace a reservation with actual usage; missing usage stays conservative."""
        input_reservation, output_reservation = reservation
        self.input_tokens -= input_reservation
        self.output_tokens -= output_reservation
        usage = usage if isinstance(usage, dict) else {}
        prompt = self._usage_int(usage, "prompt_tokens", "input_tokens")
        completion = self._usage_int(usage, "completion_tokens", "output_tokens")
        self.input_tokens += prompt if prompt is not None else input_reservation
        self.output_tokens += completion if completion is not None else output_reservation
        if self.max_input_tokens and self.input_tokens > self.max_input_tokens:
            raise self._trip(
                f"benchmark budget: actual input token cap exceeded "
                f"({self.input_tokens}>{self.max_input_tokens})"
            )
        if self.max_output_tokens and self.output_tokens > self.max_output_tokens:
            raise self._trip(
                f"benchmark budget: actual output token cap exceeded "
                f"({self.output_tokens}>{self.max_output_tokens})"
            )



def extract_completion_usage(completion: Any) -> dict[str, int]:
    """Extract raw OpenAI-style usage before shared-client zero normalization.

    Zero prompt/completion values are treated as missing for benchmark budget
    purposes: every real chat completion request has non-empty input, and the
    structured JSON answer path has non-empty output in normal operation.
    Conservative over-accounting is preferable to silently losing paid usage.
    """
    usage = getattr(completion, "usage", None)
    if usage is None and isinstance(completion, dict):
        usage = completion.get("usage")
    if usage is None:
        return {}

    def _value(*names: str) -> int | None:
        for name in names:
            if isinstance(usage, dict):
                raw = usage.get(name)
            else:
                raw = getattr(usage, name, None)
            if raw is None:
                continue
            try:
                value = int(raw)
            except (TypeError, ValueError):
                return None
            if value > 0:
                return value
            return None
        return None

    result: dict[str, int] = {}
    prompt = _value("prompt_tokens", "input_tokens")
    completion_tokens = _value("completion_tokens", "output_tokens")
    if prompt is not None:
        result["prompt_tokens"] = prompt
    if completion_tokens is not None:
        result["completion_tokens"] = completion_tokens
    return result


class BudgetedStream:
    """Iterator proxy that finishes budget accounting only after stream consumption.

    If the stream is interrupted, closed early, or abandoned, the conservative
    reservation remains charged. That is deliberate: a disconnected generation
    may already have incurred provider cost.
    """

    def __init__(self, stream: Any, guard: BenchSpendGuard, reservation: tuple[int, int], on_state_change=None):
        self._stream = stream
        self._guard = guard
        self._reservation = reservation
        self._on_state_change = on_state_change
        self._finished = False

    def __getattr__(self, name: str) -> Any:
        return getattr(self._stream, name)

    def _notify(self) -> None:
        if callable(self._on_state_change):
            self._on_state_change()

    def _finish_success(self, usage: dict[str, int]) -> None:
        if self._finished:
            return
        self._finished = True
        try:
            self._guard.finish_call(usage, self._reservation)
        finally:
            self._notify()

    def _finish_interrupted(self) -> None:
        if self._finished:
            return
        self._finished = True
        # Keep the full reservation. No further accounting is possible.
        self._notify()

    def __iter__(self):
        usage: dict[str, int] = {}
        try:
            for chunk in self._stream:
                chunk_usage = extract_completion_usage(chunk)
                if chunk_usage:
                    usage = chunk_usage
                yield chunk
        except Exception:
            self._finish_interrupted()
            raise
        self._finish_success(usage)

    def close(self) -> None:
        try:
            close = getattr(self._stream, "close", None)
            if callable(close):
                close()
        finally:
            self._finish_interrupted()

    def __enter__(self):
        enter = getattr(self._stream, "__enter__", None)
        if callable(enter):
            enter()
        return self

    def __exit__(self, exc_type, exc, tb):
        try:
            exit_method = getattr(self._stream, "__exit__", None)
            if callable(exit_method):
                return exit_method(exc_type, exc, tb)
            self.close()
            return False
        finally:
            if exc_type is None and not self._finished:
                self._finish_interrupted()


def completion_input_bound(request_kwargs: dict[str, Any], configured_bound: int) -> int:
    """Conservative serialized-request input bound.

    The benchmark prompts are text/JSON. One token per serialized character is
    intentionally stricter than the runtime 3-chars/token estimator and covers
    Cyrillic/punctuation-heavy payloads without adding a tokenizer dependency.
    """
    import json

    try:
        serialized_len = len(json.dumps(request_kwargs, ensure_ascii=False, default=str))
    except (TypeError, ValueError):
        serialized_len = sum(len(str(value)) for value in request_kwargs.values())
    return max(int(configured_bound), serialized_len + 1024)
