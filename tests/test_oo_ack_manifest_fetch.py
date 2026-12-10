"""Ack-manifest fetcher: URL derivation, authorization, atomic replacement and
failure modes. The fetcher is the janitor's only evidence channel, so every path
that could corrupt or lose the manifest must fail closed."""
from __future__ import annotations

import json
import sys
from datetime import datetime, timezone
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts" / "onlyoffice"))
import oo_ack_manifest_fetch as fetcher  # noqa: E402


def _env_file(tmp_path: Path, url: str, token: str = "secret-token") -> Path:
    env = tmp_path / "monitor.env"
    env.write_text(f"OO_MONITOR_URL={url}\nOO_MONITOR_TOKEN={token}\n", encoding="utf-8")
    return env


def test_url_derivation_from_production_ingest_shape(tmp_path):
    """Production monitor.env carries .../api/v1/onlyoffice-monitor/ingest; the acks
    route is its sibling. Regression: splicing the full router path duplicated it."""
    env = _env_file(tmp_path, "https://hub.example.com/api/v1/onlyoffice-monitor/ingest")
    url, token = fetcher.load_credentials(env)
    assert url == "https://hub.example.com/api/v1/onlyoffice-monitor/artifact-acks"
    assert "onlyoffice-monitor/api" not in url  # no duplicated router prefix
    assert token == "secret-token"


def test_url_without_ingest_suffix_is_used_as_is(tmp_path):
    env = _env_file(tmp_path, "https://hub.example.com/custom/acks")
    url, _token = fetcher.load_credentials(env)
    assert url == "https://hub.example.com/custom/acks"


def _manifest_body(items) -> bytes:
    return json.dumps({
        "generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "items": items,
    }).encode("utf-8")


def _run_fetch(tmp_path, monkeypatch, body: bytes, url: str = "https://hub.example.com/api/v1/onlyoffice-monitor/ingest"):
    """Run main() with urlopen intercepted; returns (exit_code, request_headers, output_path)."""
    env = _env_file(tmp_path, url)
    monkeypatch.setattr(fetcher, "ENV_FILE", env)
    output = tmp_path / "out" / "artifact-acks.json"
    captured = {}

    class FakeResponse:
        def __init__(self, payload):
            self._payload = payload

        def read(self, _limit):
            return self._payload

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

    def fake_urlopen(request, timeout):
        captured["url"] = request.full_url
        captured["authorization"] = request.headers.get("Authorization")
        return FakeResponse(body)

    monkeypatch.setattr(fetcher.urllib.request, "urlopen", fake_urlopen)
    monkeypatch.setattr(sys, "argv", ["fetch", "--output", str(output)])
    code = fetcher.main()
    return code, captured, output


def test_successful_fetch_sends_bearer_and_writes_atomically(tmp_path, monkeypatch):
    body = _manifest_body([{"document_key": "k", "content_sha256": "s"}])
    code, captured, output = _run_fetch(tmp_path, monkeypatch, body)
    assert code == 0
    assert captured["url"] == "https://hub.example.com/api/v1/onlyoffice-monitor/artifact-acks"
    assert captured["authorization"] == "Bearer secret-token"
    assert output.read_bytes() == body
    # no temp debris left behind
    assert not [p for p in output.parent.iterdir() if p.name.startswith(".acks-")]


def test_failed_fetch_preserves_previous_manifest(tmp_path, monkeypatch):
    good = _manifest_body([{"document_key": "keep"}])
    code, _captured, output = _run_fetch(tmp_path, monkeypatch, good)
    assert code == 0
    assert output.read_bytes() == good

    def broken_urlopen(request, timeout):
        raise OSError("connection refused")

    monkeypatch.setattr(fetcher.urllib.request, "urlopen", broken_urlopen)
    monkeypatch.setattr(sys, "argv", ["fetch", "--output", str(output)])
    assert fetcher.main() == 1
    assert output.read_bytes() == good  # untouched


def test_malformed_manifest_never_replaces_previous(tmp_path, monkeypatch):
    good = _manifest_body([])
    code, _captured, output = _run_fetch(tmp_path, monkeypatch, good)
    assert code == 0
    for bad in (b"not json", json.dumps({"items": "nope"}).encode(), json.dumps({"items": []}).encode()):
        # the last one lacks generated_at - a body the janitor would refuse anyway
        code, _c, _o = _run_fetch(tmp_path, monkeypatch, bad)
        assert code == 1
        assert output.read_bytes() == good
