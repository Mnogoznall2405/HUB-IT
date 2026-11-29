# -*- coding: utf-8 -*-
"""Deterministic paid-benchmark spending guard.

The guard is deliberately small and dependency-free. It is conservative: before
each provider call it reserves the configured worst-case input/output budget for
that call, then replaces the reservation accounting with actual provider usage
when the call returns. Missing usage is counted at the conservative bound, never
as zero.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any


class BudgetExceeded(RuntimeError):
    """Raised before a paid call that may cross the approved benchmark cap."""

    def __init__(self, reason: str, snapshot: dict[str, int | str]):
        super().__init__(reason)
        self.reason = reason
        self.snapshot = snapshot


@dataclass
class BenchSpendGuard:
    max_input_tokens: int = 0
    max_output_tokens: int = 0
    max_llm_calls: int = 0
    input_per_call_bound: int = 32_000
    output_per_call_bound: int = 2_000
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

    def check_before_call(self) -> None:
        """Fail closed before a call that may cross any configured cap."""
        if not self.enabled:
            return
        if self.tripped:
            raise self._trip(self.tripped_reason)
        if self.max_llm_calls and self.llm_calls + 1 > self.max_llm_calls:
            raise self._trip(
                f"benchmark budget: llm call cap would be exceeded "
                f"({self.llm_calls + 1}>{self.max_llm_calls})"
            )
        if self.max_input_tokens and self.input_tokens + self.input_per_call_bound > self.max_input_tokens:
            raise self._trip(
                f"benchmark budget: input token cap may be exceeded "
                f"({self.input_tokens + self.input_per_call_bound}>{self.max_input_tokens})"
            )
        if self.max_output_tokens and self.output_tokens + self.output_per_call_bound > self.max_output_tokens:
            raise self._trip(
                f"benchmark budget: output token cap may be exceeded "
                f"({self.output_tokens + self.output_per_call_bound}>{self.max_output_tokens})"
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


    def begin_call(self) -> tuple[int, int]:
        """Reserve a conservative worst-case call and return the reservation."""
        self.check_before_call()
        self.llm_calls += 1
        self.input_tokens += self.input_per_call_bound
        self.output_tokens += self.output_per_call_bound
        return self.input_per_call_bound, self.output_per_call_bound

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

    def record_call(self, usage: dict[str, Any] | None) -> None:
        """Record one completed provider call.

        Missing or malformed usage is deliberately charged at the conservative
        per-call bound so a provider accounting failure cannot silently bypass
        the budget.
        """
        self.llm_calls += 1
        usage = usage if isinstance(usage, dict) else {}
        prompt = self._usage_int(usage, "prompt_tokens", "input_tokens")
        completion = self._usage_int(usage, "completion_tokens", "output_tokens")
        self.input_tokens += prompt if prompt is not None else self.input_per_call_bound
        self.output_tokens += completion if completion is not None else self.output_per_call_bound
