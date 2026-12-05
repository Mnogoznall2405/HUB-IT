"""Voice meeting protocol tools for ai_chat: search across protocols and open one.

Read-only. Reads ``*_report.json`` files under ``VOICEVIDEO_ROOT/output``.
Same visibility as ``voice.read``: every chat user sees every protocol.
"""
from __future__ import annotations

import fnmatch
import json
import os
import sys
import threading
from collections import OrderedDict
from pathlib import Path
from typing import Any, List, Optional

from pydantic import BaseModel, Field, field_validator

from backend.ai_chat.tools.base import AiTool, AiToolResult
from backend.ai_chat.tools.context import (
    AiToolExecutionContext,
    VOICE_TOOL_MEETING_GET,
    VOICE_TOOL_MEETINGS_SEARCH,
)
from backend.ai_chat.tools.registry import ai_tool_registry

DEFAULT_LIMIT = 10
MAX_LIMIT = 20
_MAX_TEXT = 1500
_MAX_SNIPPET = 400


def _normalize_text(value: object) -> str:
    return str(value or "").strip()


def _voicevideo_root() -> Optional[Path]:
    raw = _normalize_text(os.getenv("VOICEVIDEO_ROOT"))
    if raw:
        candidate = Path(raw)
        if candidate.exists():
            return candidate
    here = Path(__file__).resolve()
    for parent in here.parents:
        candidate = parent / "voice_video"
        if candidate.exists():
            return candidate
    return None


def _iter_report_file_stats(root: Path, context: AiToolExecutionContext | None = None):
    """Yield ``(path, stat)`` for the newest bounded set of report files.

    A1/P2: at most AI_VOICE_SCAN_MAX_ENTRIES filesystem entries are inspected
    and AI_VOICE_REPORT_MAX_FILES are kept in memory (bounded heap by mtime,
    newest first). ``os.scandir`` is deliberate: unlike ``Path.iterdir`` plus
    repeated ``Path.is_dir/is_file/stat`` calls, its entries carry bulk type
    metadata on Windows and avoid several syscalls per report on every search.
    Each call still enumerates the involved directories and takes fresh entry
    metadata, so sequential creates/deletes/renames/content updates are seen
    on the next call. Concurrent replacement during one scan is not a
    transactional snapshot; the cache key remains the observed file version.

    Limitation: "newest" here is newest-among-inspected — without a producer
    manifest a strict newest-of-everything pick needs a full walk.
    """
    import heapq

    from backend.ai_chat.timeouts import (
        ai_voice_report_max_files,
        ai_voice_scan_max_entries,
    )

    output = root / "output"
    if not output.exists():
        return
    max_files = ai_voice_report_max_files()
    max_entries = ai_voice_scan_max_entries()
    newest: list[tuple[float, int, Path, os.stat_result]] = []
    inspected = 0
    order = 0

    def _checkpoint() -> None:
        if context is not None and inspected % 32 == 0:
            context.raise_if_cancelled()

    def _consider(path: Path, stat_result: os.stat_result) -> None:
        nonlocal order
        order += 1
        item = (stat_result.st_mtime, order, path, stat_result)
        if len(newest) < max_files:
            heapq.heappush(newest, item)
        elif item > newest[0]:
            heapq.heapreplace(newest, item)

    def _consider_entry(path: Path, entry) -> None:
        # A report disappearing between directory enumeration and stat must not
        # abort the rest of that directory's scan (the previous pathlib scanner
        # swallowed exactly this per-file race inside _consider).
        try:
            stat_result = entry.stat()
        except OSError:
            return
        _consider(path, stat_result)

    # Do not materialize the whole tree: the heap stays bounded and only that
    # bounded heap is sorted. Traversal stops once the entry budget is spent.
    try:
        output_entries = os.scandir(output)
    except OSError:
        return
    with output_entries as entries:
        for entry in entries:
            _checkpoint()
            if inspected >= max_entries:
                break
            inspected += 1
            try:
                if entry.is_dir():
                    try:
                        child_entries = os.scandir(entry.path)
                    except OSError:
                        continue
                    with child_entries as reports:
                        for report in reports:
                            _checkpoint()
                            if inspected >= max_entries:
                                break
                            inspected += 1
                            # Path.glob("*_report.json") used platform-aware
                            # case matching; keep that contract while scanning
                            # every child entry for the filesystem budget.
                            if not fnmatch.fnmatch(report.name, "*_report.json"):
                                continue
                            if report.is_file():
                                _consider_entry(Path(report.path), report)
                elif entry.is_file() and entry.name.endswith("_report.json"):
                    _consider_entry(Path(entry.path), entry)
            except OSError:
                continue
    for _mtime, _idx, report, stat_result in sorted(newest, key=lambda item: item[0], reverse=True):
        yield report, stat_result


def _iter_report_files(root: Path, context: AiToolExecutionContext | None = None):
    """Compatibility iterator for callers that need only report paths."""
    for report, _stat_result in _iter_report_file_stats(root, context):
        yield report


_VOICE_REPORT_CACHE_LOCK = threading.Lock()
_VOICE_REPORT_CACHE_MAX_ENTRIES = 512
_VOICE_REPORT_CACHE_MAX_BYTES = 32 * 1024 * 1024
_VOICE_REPORT_CACHE_BYTES = 0


class _VoiceReportCacheEntry:
    """Parsed source report plus its derived search projection.

    The cache intentionally contains only filesystem source versions, never
    per-caller result sets. Voice protocol visibility is holder-wide by the
    existing voice.read contract, and database/permission enforcement remains
    outside this cache in the tool/registry layer.
    """

    __slots__ = ("data", "cost", "search_text", "search_text_lower")

    def __init__(self, data: dict, cost: int) -> None:
        self.data = data
        self.cost = cost
        self.search_text: str | None = None
        self.search_text_lower: str | None = None


_VOICE_REPORT_CACHE: OrderedDict[tuple[str, int, int], _VoiceReportCacheEntry] = OrderedDict()


def _evict_voice_report_cache_locked() -> None:
    global _VOICE_REPORT_CACHE_BYTES
    while (
        len(_VOICE_REPORT_CACHE) > _VOICE_REPORT_CACHE_MAX_ENTRIES
        or _VOICE_REPORT_CACHE_BYTES > _VOICE_REPORT_CACHE_MAX_BYTES
    ):
        _key, evicted = _VOICE_REPORT_CACHE.popitem(last=False)
        _VOICE_REPORT_CACHE_BYTES -= evicted.cost


def _cache_voice_report(key: tuple[str, int, int], data: dict, size: int) -> None:
    global _VOICE_REPORT_CACHE_BYTES
    if size > _VOICE_REPORT_CACHE_MAX_BYTES:
        return
    with _VOICE_REPORT_CACHE_LOCK:
        existing = _VOICE_REPORT_CACHE.pop(key, None)
        if existing is not None:
            _VOICE_REPORT_CACHE_BYTES -= existing.cost
        entry = _VoiceReportCacheEntry(data, int(size))
        _VOICE_REPORT_CACHE[key] = entry
        _VOICE_REPORT_CACHE_BYTES += entry.cost
        _evict_voice_report_cache_locked()


def _report_cache_key(path: Path, stat_result: os.stat_result) -> tuple[str, int, int]:
    return (str(path), int(stat_result.st_mtime_ns), int(stat_result.st_size))


def _load_report(path: Path, stat_result: os.stat_result | None = None) -> Optional[dict]:
    from backend.ai_chat.timeouts import ai_voice_report_max_bytes

    try:
        stat = stat_result if stat_result is not None else path.stat()
        if stat.st_size > ai_voice_report_max_bytes():
            return None
        key = _report_cache_key(path, stat)
    except OSError:
        return None

    with _VOICE_REPORT_CACHE_LOCK:
        cached = _VOICE_REPORT_CACHE.get(key)
        if cached is not None:
            _VOICE_REPORT_CACHE.move_to_end(key)
            return cached.data

    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict):
        return None
    # Cached reports are treated as immutable by the voice tools; returned
    # payloads are projections of their scalar fields, not mutated copies.
    _cache_voice_report(key, data, int(stat.st_size))
    return data


def _report_search_text(
    key: tuple[str, int, int],
    data: dict,
    context: AiToolExecutionContext | None = None,
) -> tuple[str, str]:
    """Return cached original/lowercase searchable text for one file version.

    The lowercase projection is the hot-path metadata: a repeated search must
    not rebuild and re-lowercase every report merely because the directory was
    rescanned. Cost is file size plus actual string object sizes, still bounded
    by the same process-local LRU budget as the parsed report cache.
    """
    global _VOICE_REPORT_CACHE_BYTES

    with _VOICE_REPORT_CACHE_LOCK:
        cached = _VOICE_REPORT_CACHE.get(key)
        if cached is not None and cached.search_text is not None and cached.search_text_lower is not None:
            _VOICE_REPORT_CACHE.move_to_end(key)
            return cached.search_text, cached.search_text_lower

    text = _searchable_text(data, context)
    text_lower = text.lower()
    derived_cost = sys.getsizeof(text) + sys.getsizeof(text_lower)

    with _VOICE_REPORT_CACHE_LOCK:
        entry = _VOICE_REPORT_CACHE.get(key)
        if entry is None:
            if key[2] > _VOICE_REPORT_CACHE_MAX_BYTES:
                return text, text_lower
            entry = _VoiceReportCacheEntry(data, int(key[2]))
            _VOICE_REPORT_CACHE[key] = entry
            _VOICE_REPORT_CACHE_BYTES += entry.cost
        if entry.search_text is not None and entry.search_text_lower is not None:
            _VOICE_REPORT_CACHE.move_to_end(key)
            return entry.search_text, entry.search_text_lower
        entry.search_text = text
        entry.search_text_lower = text_lower
        entry.cost += derived_cost
        _VOICE_REPORT_CACHE_BYTES += derived_cost
        _VOICE_REPORT_CACHE.move_to_end(key)
        _evict_voice_report_cache_locked()
    return text, text_lower


def _searchable_text(data: dict, context: AiToolExecutionContext | None = None) -> str:
    parts = [
        _normalize_text(data.get("summary")),
        _normalize_text(data.get("action_registry")),
        _normalize_text(data.get("protocol")),
    ]
    for index, topic in enumerate(data.get("topics") or []):
        if context is not None and index % 64 == 0:
            context.raise_if_cancelled()
        if isinstance(topic, dict):
            parts.append(_normalize_text(topic.get("topic_title")))
            parts.append(_normalize_text(topic.get("summary")))
    return "\n".join(part for part in parts if part)


def _snippet(text: str, query: str, radius: int = 120) -> str:
    lowered = text.lower()
    idx = lowered.find(query.lower())
    if idx < 0:
        return text[:_MAX_SNIPPET]
    start = max(0, idx - radius)
    end = min(len(text), idx + len(query) + radius)
    prefix = "…" if start > 0 else ""
    suffix = "…" if end < len(text) else ""
    return prefix + text[start:end].strip() + suffix


class VoiceMeetingsSearchArgs(BaseModel):
    query: str = Field(..., min_length=1, max_length=300)
    limit: int = Field(default=DEFAULT_LIMIT, ge=1, le=MAX_LIMIT)

    @field_validator("query", mode="before")
    @classmethod
    def _normalize(cls, value):
        return _normalize_text(value)


class VoiceMeetingGetArgs(BaseModel):
    base_filename: str = Field(..., min_length=1, max_length=300)

    @field_validator("base_filename", mode="before")
    @classmethod
    def _normalize(cls, value):
        return _normalize_text(value)


class VoiceMeetingsSearchTool(AiTool):
    tool_id = VOICE_TOOL_MEETINGS_SEARCH
    description = (
        "Search meeting protocols (transcripts, topics, action items). "
        "Use when the user asks what was decided or discussed at meetings. "
        "Returns matching meetings with a text snippet each."
    )
    input_model = VoiceMeetingsSearchArgs

    def execute(self, *, context: AiToolExecutionContext, args: BaseModel) -> AiToolResult:
        query = str(getattr(args, "query", "") or "").strip()
        limit = max(1, min(int(getattr(args, "limit", DEFAULT_LIMIT) or DEFAULT_LIMIT), MAX_LIMIT))
        root = _voicevideo_root()
        if root is None:
            return AiToolResult(tool_id=self.tool_id, ok=True, data={"items": [], "total": 0})
        hits: List[dict[str, Any]] = []
        query_lower = query.lower()
        for path, stat_result in _iter_report_file_stats(root, context):
            context.raise_if_cancelled()
            data = _load_report(path, stat_result)
            if not data:
                continue
            key = _report_cache_key(path, stat_result)
            text, text_lower = _report_search_text(key, data, context)
            if query_lower not in text_lower:
                continue
            base = path.parent.name if path.parent.name != "output" else path.stem[: -len("_report")]
            hits.append(
                {
                    "base_filename": base,
                    "snippet": _snippet(text, query)[:_MAX_SNIPPET],
                }
            )
            if len(hits) >= limit:
                break
        scan_truncated = len(hits) >= limit
        data = {"items": hits, "total": len(hits)}
        if scan_truncated:
            data = {"items": hits, "total": None, "count": len(hits), "truncated": True}
        return AiToolResult(tool_id=self.tool_id, ok=True, data=data)


class VoiceMeetingGetTool(AiTool):
    tool_id = VOICE_TOOL_MEETING_GET
    description = (
        "Open one meeting protocol by base_filename: summary, topics, "
        "action items with assignees and deadlines, and available reports."
    )
    input_model = VoiceMeetingGetArgs

    def execute(self, *, context: AiToolExecutionContext, args: BaseModel) -> AiToolResult:
        base = str(getattr(args, "base_filename", "") or "").strip()
        root = _voicevideo_root()
        if root is None:
            return AiToolResult(tool_id=self.tool_id, ok=False, error="Meeting not found")
        safe = "".join(ch for ch in base if ch.isalnum() or ch in ("-", "_", ".", " "))
        target = None
        target_stat = None
        for path, stat_result in _iter_report_file_stats(root, context):
            context.raise_if_cancelled()
            candidate = path.parent.name if path.parent.name != "output" else path.stem[: -len("_report")]
            if candidate == base or candidate == safe:
                target = path
                target_stat = stat_result
                break
        if target is None:
            return AiToolResult(tool_id=self.tool_id, ok=False, error="Meeting not found")
        data = _load_report(target, target_stat)
        if not data:
            return AiToolResult(tool_id=self.tool_id, ok=False, error="Cannot read meeting report")

        topics = []
        for topic in (data.get("topics") or [])[:40]:
            if not isinstance(topic, dict):
                continue
            title = _normalize_text(topic.get("topic_title"))
            if not title:
                continue
            topics.append(
                {
                    "title": title[:200],
                    "summary": _normalize_text(topic.get("summary"))[:_MAX_TEXT] or None,
                }
            )
        return AiToolResult(
            tool_id=self.tool_id,
            ok=True,
            data={
                "base_filename": base,
                "summary": _normalize_text(data.get("summary"))[:_MAX_TEXT * 2] or None,
                "topics": topics,
                "action_items": _normalize_text(data.get("action_items"))[:_MAX_TEXT * 2] or None,
                "open_questions": _normalize_text(data.get("questions"))[:_MAX_TEXT] or None,
            },
        )


ai_tool_registry.register(VoiceMeetingsSearchTool())
ai_tool_registry.register(VoiceMeetingGetTool())
