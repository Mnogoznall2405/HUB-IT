"""Prevent OpenCode from dispatching partial provider tool calls."""
from __future__ import annotations

import json
from collections.abc import Iterable, Iterator
from typing import Any


class IncompleteToolStream(Exception):
    pass


REPETITION_MESSAGE = "Модель начала повторяться. Текущий шаг остановлен, его инструменты не запущены."


def _check_choice(payload: dict[str, Any]) -> dict[str, Any]:
    choices = payload.get("choices") or []
    if not choices:
        return {}
    if len(choices) != 1 or choices[0].get("index", 0) != 0:
        raise IncompleteToolStream("Модель вернула несколько вариантов ответа. Шаг остановлен.")
    choice = choices[0]
    if choice.get("finish_reason") == "repetition":
        raise IncompleteToolStream(REPETITION_MESSAGE)
    return choice


def _check_tool_finish(choice: dict[str, Any]) -> None:
    if choice.get("finish_reason") != "tool_calls":
        raise IncompleteToolStream("Модель не завершила вызов инструмента. Разделите задачу на части.")


def check_completion(payload: dict[str, Any]) -> None:
    choice = _check_choice(payload)
    if (choice.get("message") or {}).get("tool_calls"):
        _check_tool_finish(choice)


def verified_tool_chunks(chunks: Iterable[dict[str, Any]]) -> Iterator[dict[str, Any]]:
    # OpenCode can start a tool as soon as its JSON parses. A provider can still
    # reject that same step afterwards. Keep text/reasoning streaming until the
    # first tool delta and release the pending suffix only on a terminal chunk.
    pending = []
    size = 0
    for chunk in chunks:
        choice = _check_choice(chunk)
        if not pending and not (choice.get("delta") or {}).get("tool_calls"):
            yield chunk
            continue
        size += len(json.dumps(chunk, ensure_ascii=False).encode("utf-8"))
        if size > 8 * 1024 * 1024 or len(pending) >= 32768:
            raise IncompleteToolStream("Слишком большой вызов инструмента. Разделите задачу на части.")
        pending.append(chunk)
        if choice.get("finish_reason"):
            _check_tool_finish(choice)
            yield from pending
            pending.clear()
            size = 0
    if pending:
        raise IncompleteToolStream("Модель прервала вызов инструмента. Повторите запрос.")
