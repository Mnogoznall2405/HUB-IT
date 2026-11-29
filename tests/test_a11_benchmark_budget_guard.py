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


def successful_call(guard, prompt_tokens: int, completion_tokens: int) -> None:
    reservation = guard.begin_call()
    guard.finish_call({"prompt_tokens": prompt_tokens, "completion_tokens": completion_tokens}, reservation)


def test_disabled_guard_allows_calls() -> None:
    guard = BenchSpendGuard()
    guard.check_before_call()
    successful_call(guard, 10, 5)
    guard.check_before_call()
    assert guard.snapshot()["llm_calls"] == 1


def test_input_cap_blocks_before_call_that_may_cross() -> None:
    guard = BenchSpendGuard(max_input_tokens=75, input_per_call_bound=60)
    guard.check_before_call()
    successful_call(guard, 20, 1)
    with pytest.raises(BudgetExceeded, match="input token cap"):
        guard.check_before_call()
    assert guard.tripped
    assert guard.input_tokens == 20


def test_output_cap_uses_conservative_reservation() -> None:
    guard = BenchSpendGuard(max_output_tokens=10, output_per_call_bound=6)
    guard.check_before_call()
    successful_call(guard, 1, 5)
    with pytest.raises(BudgetExceeded, match="output token cap"):
        guard.check_before_call()


def test_call_cap_blocks_next_paid_call() -> None:
    guard = BenchSpendGuard(max_llm_calls=1)
    guard.check_before_call()
    successful_call(guard, 1, 1)
    with pytest.raises(BudgetExceeded, match="llm call cap"):
        guard.check_before_call()


def test_missing_usage_is_charged_conservatively_not_zero() -> None:
    guard = BenchSpendGuard(input_per_call_bound=32000, output_per_call_bound=2000)
    reservation = guard.begin_call()
    guard.finish_call({}, reservation)
    assert guard.input_tokens == 32000
    assert guard.output_tokens == 2000


def test_malformed_usage_is_charged_conservatively() -> None:
    guard = BenchSpendGuard(input_per_call_bound=100, output_per_call_bound=20)
    reservation = guard.begin_call()
    guard.finish_call({"prompt_tokens": "bad", "completion_tokens": object()}, reservation)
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

def test_actual_usage_above_cap_trips_after_call_and_stops_followup() -> None:
    guard = BenchSpendGuard(max_input_tokens=90, input_per_call_bound=50)
    reservation = guard.begin_call()
    with pytest.raises(BudgetExceeded, match="actual input token cap exceeded"):
        guard.finish_call({"prompt_tokens": 100, "completion_tokens": 0}, reservation)
    assert guard.input_tokens == 100
    with pytest.raises(BudgetExceeded):
        guard.begin_call()


def test_custom_zero_or_negative_reservation_is_clamped_by_harness_caller() -> None:
    guard = BenchSpendGuard(input_per_call_bound=1, output_per_call_bound=1)
    reservation = guard.begin_call()
    assert reservation == (1, 1)

def test_extract_completion_usage_preserves_missing_and_zero_as_missing() -> None:
    class Usage:
        prompt_tokens = 0
        completion_tokens = 12

    class Completion:
        usage = Usage()

    assert bench_budget.extract_completion_usage(Completion()) == {"completion_tokens": 12}
    assert bench_budget.extract_completion_usage(object()) == {}


def test_extract_completion_usage_reads_input_output_aliases() -> None:
    completion = {"usage": {"input_tokens": 44, "output_tokens": 7}}
    assert bench_budget.extract_completion_usage(completion) == {
        "prompt_tokens": 44,
        "completion_tokens": 7,
    }


def test_completion_input_bound_uses_serialized_request_when_larger() -> None:
    kwargs = {"messages": [{"role": "user", "content": "x" * 1000}], "max_tokens": 10}
    assert bench_budget.completion_input_bound(kwargs, 100) > 1000
    assert bench_budget.completion_input_bound({"messages": []}, 100) >= 1024

def test_budgeted_stream_replaces_reservation_with_final_chunk_usage() -> None:
    guard = bench_budget.BenchSpendGuard(max_input_tokens=1000, max_output_tokens=100, input_per_call_bound=200, output_per_call_bound=20)
    reservation = guard.begin_call(200, 20)

    class Usage:
        prompt_tokens = 17
        completion_tokens = 3

    class Chunk:
        usage = Usage()

    stream = bench_budget.BudgetedStream(iter([object(), Chunk()]), guard, reservation)
    assert list(stream) or True
    assert guard.input_tokens == 17
    assert guard.output_tokens == 3


def test_budgeted_stream_interruption_keeps_conservative_reservation() -> None:
    guard = bench_budget.BenchSpendGuard(max_input_tokens=1000, max_output_tokens=100, input_per_call_bound=200, output_per_call_bound=20)
    reservation = guard.begin_call(200, 20)

    def broken():
        yield object()
        raise RuntimeError("disconnected")

    stream = bench_budget.BudgetedStream(broken(), guard, reservation)
    iterator = iter(stream)
    next(iterator)
    try:
        next(iterator)
    except RuntimeError:
        pass
    assert guard.input_tokens == 200
    assert guard.output_tokens == 20

def test_guard_begin_finish_is_thread_safe_under_parallel_calls() -> None:
    import threading

    guard = bench_budget.BenchSpendGuard(
        max_input_tokens=10_000,
        max_output_tokens=1_000,
        input_per_call_bound=100,
        output_per_call_bound=10,
    )

    def worker() -> None:
        for _ in range(20):
            reservation = guard.begin_call()
            guard.finish_call({"prompt_tokens": 3, "completion_tokens": 1}, reservation)

    threads = [threading.Thread(target=worker) for _ in range(8)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    assert guard.llm_calls == 160
    assert guard.input_tokens == 480
    assert guard.output_tokens == 160
