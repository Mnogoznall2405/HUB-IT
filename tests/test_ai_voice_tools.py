"""Unit tests for voice.* ai_chat tools (filesystem-backed, no DB)."""
from __future__ import annotations

import importlib
import json
import os
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

_ROOT = Path(__file__).resolve().parents[1]
for _p in (str(_ROOT), str(_ROOT / "WEB-itinvent")):
    if _p not in sys.path:
        sys.path.insert(0, _p)

tools_context_module = importlib.import_module("backend.ai_chat.tools.context")
voice_module = importlib.import_module("backend.ai_chat.tools.voice")


def _ctx():
    return tools_context_module.AiToolExecutionContext(
        bot_id="bot-test",
        bot_title="Test",
        conversation_id="ai-conv-test",
        run_id="run-test",
        user_id=5,
        user_payload={"id": 5, "role": "viewer", "username": "operator"},
        effective_database_id="ITINVENT",
        enabled_tools=["voice.meetings.search", "voice.meeting.get"],
        tool_settings={},
    )


def _write_report(root: Path, base: str, payload: dict) -> None:
    mdir = root / "output" / base
    mdir.mkdir(parents=True, exist_ok=True)
    (mdir / f"{base}_report.json").write_text(
        json.dumps(payload, ensure_ascii=False), encoding="utf-8"
    )


def _clear_voice_report_cache() -> None:
    with voice_module._VOICE_REPORT_CACHE_LOCK:
        voice_module._VOICE_REPORT_CACHE.clear()
        voice_module._VOICE_REPORT_CACHE_BYTES = 0


def test_voice_tools_registered():
    registry = importlib.import_module("backend.ai_chat.tools").ai_tool_registry
    assert registry.get("voice.meetings.search") is not None
    assert registry.get("voice.meeting.get") is not None


def test_voice_search_finds_and_snippets(tmp_path, monkeypatch):
    _write_report(
        tmp_path,
        "standup",
        {
            "summary": "Обсудили поставку ТМЦ на Северный.",
            "topics": [{"topic_title": "Логистика", "summary": "Судно выйдет 16.10"}],
            "action_registry": "| 1 | 10:00 | Подготовить сводку | Иванов | 01.10 |",
        },
    )
    _write_report(tmp_path, "other", {"summary": "Про котиков."})
    monkeypatch.setenv("VOICEVIDEO_ROOT", str(tmp_path))

    tool = voice_module.VoiceMeetingsSearchTool()
    result = tool.execute(
        context=_ctx(), args=voice_module.VoiceMeetingsSearchArgs(query="ТМЦ")
    )
    assert result.ok is True
    assert result.data["total"] == 1
    assert result.data["items"][0]["base_filename"] == "standup"
    assert "ТМЦ" in result.data["items"][0]["snippet"]


def test_voice_search_missing_root_returns_empty(monkeypatch, tmp_path):
    empty_root = tmp_path / "empty-root"
    empty_root.mkdir()
    monkeypatch.setenv("VOICEVIDEO_ROOT", str(empty_root))
    tool = voice_module.VoiceMeetingsSearchTool()
    result = tool.execute(
        context=_ctx(), args=voice_module.VoiceMeetingsSearchArgs(query="ТМЦ")
    )
    assert result.ok is True
    assert result.data == {"items": [], "total": 0}


def test_voice_get_returns_protocol_card(tmp_path, monkeypatch):
    _write_report(
        tmp_path,
        "standup",
        {
            "summary": "Итоги.",
            "topics": [
                {
                    "topic_title": "Логистика",
                    "summary": "Судно.",
                    "start_time": 0,
                    "end_time": 60,
                }
            ],
            "action_items": "1. Подготовить сводку",
            "questions": "Когда судно?",
        },
    )
    monkeypatch.setenv("VOICEVIDEO_ROOT", str(tmp_path))

    tool = voice_module.VoiceMeetingGetTool()
    result = tool.execute(
        context=_ctx(), args=voice_module.VoiceMeetingGetArgs(base_filename="standup")
    )
    assert result.ok is True
    assert result.data["base_filename"] == "standup"
    assert result.data["summary"] == "Итоги."
    assert result.data["topics"][0]["title"] == "Логистика"

    missing = tool.execute(
        context=_ctx(), args=voice_module.VoiceMeetingGetArgs(base_filename="nope")
    )
    assert missing.ok is False

def test_voice_report_cache_invalidates_on_mtime_and_size_change(tmp_path):
    report = tmp_path / "meeting_report.json"
    report.write_text(json.dumps({"summary": "before"}), encoding="utf-8")
    _clear_voice_report_cache()

    assert voice_module._load_report(report)["summary"] == "before"
    report.write_text(json.dumps({"summary": "after-change"}), encoding="utf-8")
    os.utime(report, ns=(2_000_000_000, 2_000_000_000))

    assert voice_module._load_report(report)["summary"] == "after-change"


def test_voice_search_reuses_search_projection_for_unchanged_reports(tmp_path, monkeypatch):
    _write_report(tmp_path, "alpha", {"summary": "alpha проектные решения"})
    _write_report(
        tmp_path,
        "beta",
        {
            "summary": "beta без совпадений",
            "topics": [{"topic_title": "План", "summary": "Контур поставки"}],
        },
    )
    monkeypatch.setenv("VOICEVIDEO_ROOT", str(tmp_path))
    _clear_voice_report_cache()

    original_searchable_text = voice_module._searchable_text
    calls = []

    def counting_searchable_text(data, context=None):
        calls.append(1)
        return original_searchable_text(data, context)

    monkeypatch.setattr(voice_module, "_searchable_text", counting_searchable_text)
    tool = voice_module.VoiceMeetingsSearchTool()
    args = voice_module.VoiceMeetingsSearchArgs(query="отсутствует")

    first = tool.execute(context=_ctx(), args=args)
    assert first.ok is True
    assert first.data["total"] == 0
    assert len(calls) == 2

    second = tool.execute(context=_ctx(), args=args)
    assert second.ok is True
    assert second.data["total"] == 0
    assert len(calls) == 2  # unchanged file versions reuse the derived lowercase index


def test_voice_search_index_refreshes_modified_same_size_report(tmp_path, monkeypatch):
    base = "same-size"
    _write_report(tmp_path, base, {"summary": "needle-one"})
    monkeypatch.setenv("VOICEVIDEO_ROOT", str(tmp_path))
    _clear_voice_report_cache()
    tool = voice_module.VoiceMeetingsSearchTool()
    args = voice_module.VoiceMeetingsSearchArgs(query="needle-two")

    before = tool.execute(context=_ctx(), args=args)
    assert before.ok is True
    assert before.data["total"] == 0

    report = tmp_path / "output" / base / f"{base}_report.json"
    before_size = report.stat().st_size
    report.write_text(json.dumps({"summary": "needle-two"}, ensure_ascii=False), encoding="utf-8")
    assert report.stat().st_size == before_size
    stat = report.stat()
    os.utime(report, ns=(stat.st_atime_ns, stat.st_mtime_ns + 1_000_000))

    after = tool.execute(context=_ctx(), args=args)
    assert after.ok is True
    assert after.data["total"] == 1
    assert after.data["items"][0]["base_filename"] == base


def test_voice_scan_sees_created_and_deleted_reports_on_next_call(tmp_path, monkeypatch):
    _write_report(tmp_path, "initial", {"summary": "initial protocol"})
    monkeypatch.setenv("VOICEVIDEO_ROOT", str(tmp_path))
    _clear_voice_report_cache()
    tool = voice_module.VoiceMeetingsSearchTool()
    args = voice_module.VoiceMeetingsSearchArgs(query="created-after-scan")

    assert tool.execute(context=_ctx(), args=args).data["total"] == 0
    _write_report(tmp_path, "created", {"summary": "created-after-scan"})
    created = tool.execute(context=_ctx(), args=args)
    assert created.data["total"] == 1
    assert created.data["items"][0]["base_filename"] == "created"

    report = tmp_path / "output" / "created" / "created_report.json"
    report.unlink()
    deleted = tool.execute(context=_ctx(), args=args)
    assert deleted.data["total"] == 0


def test_voice_scan_cancellation_checkpoint_inside_large_child_directory(tmp_path):
    output = tmp_path / "output" / "many"
    output.mkdir(parents=True)
    for index in range(40):
        (output / f"r{index:02d}_report.json").write_text(
            '{"summary": "x"}', encoding="utf-8"
        )

    class FlipEvent:
        def __init__(self):
            self.calls = 0

        def is_set(self):
            self.calls += 1
            return self.calls >= 2

    context = _ctx()
    context.cancellation_event = FlipEvent()
    with pytest.raises(tools_context_module.AiToolCancelledError):
        list(voice_module._iter_report_files(tmp_path, context))
    assert context.cancellation_event.calls >= 2


def test_voice_report_cache_stays_bounded_with_search_metadata(tmp_path, monkeypatch):
    for index in range(4):
        _write_report(tmp_path, f"m{index}", {"summary": f"projection {index}"})
    monkeypatch.setenv("VOICEVIDEO_ROOT", str(tmp_path))
    monkeypatch.setattr(voice_module, "_VOICE_REPORT_CACHE_MAX_ENTRIES", 2)
    _clear_voice_report_cache()
    try:
        tool = voice_module.VoiceMeetingsSearchTool()
        result = tool.execute(
            context=_ctx(), args=voice_module.VoiceMeetingsSearchArgs(query="missing")
        )
        assert result.ok is True
        with voice_module._VOICE_REPORT_CACHE_LOCK:
            assert len(voice_module._VOICE_REPORT_CACHE) <= 2
            assert voice_module._VOICE_REPORT_CACHE_BYTES <= voice_module._VOICE_REPORT_CACHE_MAX_BYTES
    finally:
        _clear_voice_report_cache()


def test_voice_search_shared_cache_parallel_callers_keep_consistent_results(tmp_path, monkeypatch):
    _write_report(tmp_path, "shared", {"summary": "parallel voice cache marker"})
    monkeypatch.setenv("VOICEVIDEO_ROOT", str(tmp_path))
    _clear_voice_report_cache()

    contexts = []
    for user_id, database_id in ((5, "ITINVENT"), (6, "MSK-ITINVENT"), (7, "ITINVENT"), (8, "OBJ-ITINVENT")):
        context = _ctx()
        context.user_id = user_id
        context.user_payload = {"id": user_id, "role": "viewer", "username": f"operator-{user_id}"}
        context.effective_database_id = database_id
        contexts.append(context)

    from concurrent.futures import ThreadPoolExecutor

    tool = voice_module.VoiceMeetingsSearchTool()
    args = voice_module.VoiceMeetingsSearchArgs(query="parallel voice cache marker")

    def execute(context):
        return tool.execute(context=context, args=args)

    with ThreadPoolExecutor(max_workers=4) as executor:
        results = list(executor.map(execute, contexts * 2))

    assert all(result.ok for result in results)
    payloads = [result.data for result in results]
    assert all(payload == payloads[0] for payload in payloads)
    assert payloads[0]["items"][0]["base_filename"] == "shared"
    _clear_voice_report_cache()
