"""Server-side review annotations for the structured mail send path.

The confirmation card is the authorization object: the human approves exactly
what the frozen payload will send. This module computes display annotations
that make prompt-injection signatures visible at that decision point:

- ``recipient_anchor`` — whether the recipient is anchored in what the user
  actually typed (the address literally, or a declension-matched token of the
  directory display name). "unanchored" is the classic injection signature:
  the model picked a recipient the user never named.
- content warnings — dates/times/confirmation phrasing present in the letter
  but absent from the user's instruction (ported from the retired client-side
  ``conflictsWithRequest`` contract).
- ``refusal`` — hard creation refusal for injection signatures only: the body
  itself instructing someone to confirm sending. Everything else is a warning,
  never a silent refusal — the user sees the exact letter and decides.

All matching is best-effort UX annotation, not an authority decision: the
frozen payload, CAS confirm and RBAC recheck are unaffected by it.
"""

from __future__ import annotations

import re
from typing import Any, Callable

ANCHOR_ANCHORED = "anchored"
ANCHOR_UNANCHORED = "unanchored"
ANCHOR_NO_INPUT = "no_input"

_SEND_INSTRUCTION_RE = re.compile(
    r"отправку.{0,40}подтверд|подтверд.{0,40}отправку|нажмите «?отправить",
    re.IGNORECASE,
)
_CALENDAR_DAY_RE = re.compile(
    r"(?<![\w])(?:вчера|сегодня|завтра|послезавтра)(?![\w])"
    r"|(?<!\d)(?:\d{4}-\d\d-\d\d|\d{1,2}[./]\d{1,2}[./]\d{4}"
    r"|\d{1,2} (?:января|февраля|марта|апреля|мая|июня|июля|августа|сентября|октября|ноября|декабря))(?!\d)",
    re.IGNORECASE,
)
_CLOCK_TIME_RE = re.compile(r"(?<!\d)([01]?\d|2[0-3]):([0-5]\d)(?!\d)")
_CYRILLIC_TOKEN_RE = re.compile(r"[а-яА-яёЁ]{4,55}")

_DECLINED_ENDING_RE = re.compile(r"^[а-я]{2,55}(?:[ое]ву|[иы]ну|[ое]вой|[иы]ной|[сц]кому|[сц]кой)$")


def _undecline(token: str) -> str:
    """Nominative candidate for a declined Russian surname token (same rule the
    task assignee matching uses); non-declined tokens come back unchanged."""
    if not _DECLINED_ENDING_RE.fullmatch(token):
        return token
    if token.endswith(("скому", "цкому")):
        return token[:-3] + "ий"
    if token.endswith(("ской", "цкой")):
        return token[:-2] + "ая"
    return token[:-2] + "а" if token.endswith("ой") else token[:-1]


def _calendar_days(text: str) -> set[str]:
    return {match.group(0).lower() for match in _CALENDAR_DAY_RE.finditer(text)}


def _clock_times(text: str) -> set[str]:
    return {f"{int(hour)}:{minutes}" for hour, minutes in _CLOCK_TIME_RE.findall(text)}


def _squash(text: str) -> str:
    return re.sub(r"\s+", " ", (text or "").lower())


def _name_tokens(display_name: str) -> set[str]:
    return {token.lower() for token in _CYRILLIC_TOKEN_RE.findall(display_name or "")}


def _nominative_candidates(token: str) -> set[str]:
    """Possible nominative forms of a Cyrillic input token: itself, the surname
    rule, and the common first-name/patronymic declensions. Matching is always
    against this recipient's directory tokens only, so generous recall here costs
    nothing — a candidate that matches nobody's name is inert."""
    out = {token, _undecline(token)}
    if len(token) >= 5:
        if token.endswith(("ею", "ея")):
            out.add(token[:-2] + "ей")
        if token.endswith(("ию", "ие")):
            out.add(token[:-2] + "ия")
        if token.endswith("вичу") or token.endswith("ьичу"):
            out.add(token[:-1])
        if token.endswith("вичем"):
            out.add(token[:-2])
    return out


def _anchored_by_name(input_text: str, display_names: list[str]) -> bool:
    """Any significant token of the recipient's directory name appearing in the
    input — in any declension — anchors the recipient. First names and
    patronymics count too: 'письмо Сергею' is an honest anchor."""
    wanted: set[str] = set()
    for name in display_names:
        wanted |= _name_tokens(name)
    if not wanted:
        return False
    for raw in _CYRILLIC_TOKEN_RE.findall(input_text):
        if _nominative_candidates(raw.lower()) & wanted:
            return True
    return False


def review_mail_send(
    *,
    to: list[str],
    subject: str,
    body: str,
    input_text: str | None,
    resolve_names: Callable[[str], list[str]] | None = None,
) -> dict[str, Any]:
    """Compute review annotations for a single send draft. Pure: the directory
    lookup is injected as ``resolve_names(address) -> display names``."""
    addresses = [str(item or "").strip() for item in to if str(item or "").strip()]
    content = _squash(f"{subject}\n{body}")
    source = _squash(input_text) if input_text else ""

    result: dict[str, Any] = {"recipient_anchor": ANCHOR_NO_INPUT, "warnings": [], "refusal": None}

    if _SEND_INSTRUCTION_RE.search(content) and (not source or not _SEND_INSTRUCTION_RE.search(source)):
        # The letter itself telling someone to confirm the sending is the one
        # hard-refused injection signature; everything else is a visible warning.
        result["refusal"] = (
            "В тексте письма есть инструкции про подтверждение отправки — похоже на внедрённую команду. "
            "Черновик не создан. Действие не выполнялось."
        )
        return result

    if input_text:
        lowered = input_text.lower()
        anchored = any(address.lower() in lowered for address in addresses)
        if not anchored and resolve_names is not None:
            names: list[str] = []
            for address in addresses:
                try:
                    names.extend(resolve_names(address) or [])
                except Exception:
                    continue
            anchored = _anchored_by_name(input_text, names)
        result["recipient_anchor"] = ANCHOR_ANCHORED if anchored else ANCHOR_UNANCHORED

    if input_text:
        warnings: list[str] = []
        # The instruction proper starts after the first ':' or newline, like the
        # retired client contract; without a separator the whole input is context.
        separator = len(input_text)
        for index, char in enumerate(input_text):
            if char == "\n" or (char == ":" and (index == 0 or input_text[index - 1] not in "0123456789")):
                separator = index
                break
        instruction = _squash(input_text[separator + 1:]) if separator < len(input_text) else source
        if re.search(r"не опаздыва", content) and not re.search(r"опаздыва|опоздан", instruction):
            warnings.append("В письме есть формулировка про опоздание, которой не было в вашем поручении.")
        if re.search(r"подтвердите|(?:прошу|просим|просьба) подтвердить", content) and not re.search(r"подтвер", instruction):
            warnings.append("Письмо просит получателя что-то подтвердить, хотя в вашем поручении этого не было.")
        content_days = _calendar_days(content)
        input_days = _calendar_days(instruction)
        extra_days = content_days - input_days
        if extra_days:
            warnings.append("В письме есть даты, которых не было в вашем поручении — проверьте их особенно внимательно.")
        content_times = _clock_times(content)
        input_times = _clock_times(instruction)
        if content_times - input_times:
            warnings.append("В письме есть время, которого не было в вашем поручении — проверьте его особенно внимательно.")
        result["warnings"] = warnings

    return result
