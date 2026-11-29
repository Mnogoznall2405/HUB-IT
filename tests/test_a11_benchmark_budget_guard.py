from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

import pytest


MODULE_PATH = (
    Path(__file__).resolve().parents[1]
    / "documentation"
    / "technical"
    / "ai-architecture-audit"
    / "a9-artifacts"
    / "bench_budget.py"
)
_spec = importlib.util.spec_from_file_location("bench_budget", MODULE_PATH)
bench_budget = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = bench_budget
assert _spec.loader is not None
_spec.loader.exec_module(bench_budget)

BenchSpendGuard = bench_budget.BenchSpendGuard
BudgetExceeded = bench_budget.BudgetExceeded


def test_disabled_guard_allows_calls() -> None:
    guard = BenchSpendGuard()
    guard.check_before_call()
    guard.record_call({"prompt_tokens": 10, "completion_tokens": 5})
    guard.check_before_call()
    assert guard.snapshot()["llm_calls"] == 1


def test_input_cap_blocks_before_call_that_may_cross() -> None:
    guard = BenchSpendGuard(max_input_tokens=75, input_per_call_bound=60)
    guard.check_before_call()
    guard.record_call({"prompt_tokens": 20, "completion_tokens": 1})
    with pytest.raises(BudgetExceeded, match="input token cap"):
        guard.check_before_call()
    assert guard.tripped
    assert guard.input_tokens == 20


def test_output_cap_uses_conservative_reservation() -> None:
    guard = BenchSpendGuard(max_output_tokens=10, output_per_call_bound=6)
    guard.check_before_call()
    guard.record_call({"prompt_tokens": 1, "completion_tokens": 5})
    with pytest.raises(BudgetExceeded, match="output token cap"):
        guard.check_before_call()


def test_call_cap_blocks_next_paid_call() -> None:
    guard = BenchSpendGuard(max_llm_calls=1)
    guard.check_before_call()
    guard.record_call({"prompt_tokens": 1, "completion_tokens": 1})
    with pytest.raises(BudgetExceeded, match="llm call cap"):
        guard.check_before_call()


def test_missing_usage_is_charged_conservatively_not_zero() -> None:
    guard = BenchSpendGuard(input_per_call_bound=32000, output_per_call_bound=2000)
    guard.record_call({})
    assert guard.input_tokens == 32000
    assert guard.output_tokens == 2000


def test_malformed_usage_is_charged_conservatively() -> None:
    guard = BenchSpendGuard(input_per_call_bound=100, output_per_call_bound=20)
    guard.record_call({"prompt_tokens": "bad", "completion_tokens": object()})
    assert guard.input_tokens == 100
    assert guard.output_tokens == 20

def test_begin_finish_replaces_reservation_with_actual_usage() -> None:
    guard = BenchSpendGuard(input_per_call_bound=100, output_per_call_bound=20)
    reservation = guard.begin_call()
    guard.finish_call({"prompt_tokens": 30, "completion_tokens": 4}, reservation)
    assert guard.input_tokens == 30
    assert guard.output_tokens == 4
    assert guard.llm_calls == 1


def test_unfinished_provider_error_remains_conservatively_charged() -> None:
    guard = BenchSpendGuard(input_per_call_bound=100, output_per_call_bound=20)
    guard.begin_call()
    assert guard.input_tokens == 100
    assert guard.output_tokens == 20
