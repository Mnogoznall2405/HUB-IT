from __future__ import annotations

from backend.chat import request_metrics


def test_route_metrics_include_cache_hit_rate(monkeypatch) -> None:
    # Keep samples from earlier HTTP requests intact and restore them after this test.
    for name in ("_samples", "_cache_hits", "_cache_misses"):
        monkeypatch.setattr(request_metrics, name, {})

    request_metrics.record_chat_route_timing("thread_bootstrap", 120.0)
    request_metrics.record_chat_route_cache("thread_bootstrap", True)
    request_metrics.record_chat_route_cache("thread_bootstrap", False)

    route = request_metrics.get_chat_route_metrics()["thread_bootstrap"]

    assert route.get("count") == 1.0
    assert route.get("cache_hits") == 1.0
    assert route.get("cache_misses") == 1.0
    assert route.get("cache_hit_rate_pct") == 50.0
