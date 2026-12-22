"""Server-owned message identity and reply/forward routing, independent of model-written text."""
from __future__ import annotations

import hashlib
import hmac
import json
import re
from email.utils import parseaddr
from typing import Any

from backend.config import config
from backend.services.mail_message_listing import received_at_epoch


_REPLY_REQUEST = re.compile(r"\b(?:ответь(?:те)?|подготовь(?:те)? ответ)\s+на\s+(?:последнее\s+)?письмо\b", re.I)
_FROM_ADDRESS = re.compile(r"\bписьмо\s+от\s+<?([\w.+-]+@[\w.-]+\.[a-z]{2,})\b", re.I)

# Match the whole command, never search for a verb or an address in prose.
# Sender and destination have separate slots, even when both are mailboxes.
_FORWARD_ADDRESS = (
    r"[a-z0-9_+-]+(?:\.[a-z0-9_+-]+)*@"
    r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}"
)
_FORWARD_MAILBOX = rf"(?:{_FORWARD_ADDRESS}|<{_FORWARD_ADDRESS}>)"
_FORWARD_WORD = (
    r"(?!(?:последнее|это|от|на|кому|для|и|или|не|ни|нельзя|как|можно|ли|если|с|без|копи\w*|"
    r"cc|bcc|to|from|and|or|not)\b)"
    r"[а-яёa-z]+(?:-[а-яёa-z]+)?"
)
_FORWARD_NAME = rf"{_FORWARD_WORD}(?: {_FORWARD_WORD}){{0,2}}"
_FORWARD_SENDER = rf"(?:{_FORWARD_MAILBOX}|{_FORWARD_NAME}(?: <{_FORWARD_ADDRESS}>)?)"
_FORWARD_REQUEST = re.compile(
    r"(?:(?:пожалуйста|please),? )?"
    r"(?:(?:перешли(?:те)?|пересылай(?:те)?|прошу переслать|переслать)(?:,? пожалуйста,?)? "
    rf"(?:(?P<before>{_FORWARD_NAME}) )?(?:(?:(?P<latest>последнее)|это) )?письмо|forward (?:the )?e-?mail)"
    rf"(?: (?P<source>(?:от|from) (?P<sender>{_FORWARD_SENDER})|(?:об?|про) (?P<topic>{_FORWARD_NAME})))?"
    rf"(?: (?:(?P<marker>на(?: адрес| почту)?|кому|для|to) )?(?P<target>{_FORWARD_MAILBOX}|{_FORWARD_NAME}))?"
    r"(?:,? (?:без вложений|с вложениями))?(?:,? с комментарием)?[.!]?"
)


def _forward_header(text: str) -> re.Match[str] | None:
    header = re.split(r"[:\r\n]", text, maxsplit=1)[0]
    match = _FORWARD_REQUEST.fullmatch(" ".join(header.lower().split()))
    if not match or (match["before"] and match["target"]):
        return None
    # Two adjacent addresses after «от» do not establish who should receive it.
    if match["source"] and not match["marker"] and "@" in (match["target"] or ""):
        return None
    return match


def forward_requested(text: str) -> bool:
    return _forward_header(text) is not None


def forward_name(text: str) -> str:
    match = _forward_header(text)
    target = (match["before"] or match["target"] or "") if match else ""
    return target if "@" not in target else ""


def forward_name_matches(name: str, display_name: str) -> bool:
    """Check every named part against a single contact, including common dative endings."""
    display = set(display_name.casefold().split())
    if not name or not display:
        return False
    for word in name.casefold().split():
        forms = {word}
        if word.endswith(("овой", "евой", "иной")):
            forms.add(word[:-2] + "а")
        if word.endswith("у"):
            forms.add(word[:-1])
        if word.endswith("е"):
            forms.update((word[:-1] + "а", word[:-1] + "я"))
        if word.endswith("ю"):
            forms.update((word[:-1] + "й", word[:-1] + "ь"))
        matches = display & forms
        if len(matches) != 1:
            return False
        display -= matches
    return True


def forward_topic(text: str) -> bool:
    """Broader than authorization: malformed requests must not become ordinary sends."""
    header = re.split(r"[:\r\n]", text, maxsplit=1)[0]
    return bool(re.search(r"\b(?:перешл\w*|пересл\w*|пересыл\w*|forward)\b", header, re.I)
                and re.search(r"\b(?:письм\w*|e-?mail)\b", header, re.I))


def forward_recipient(text: str) -> str | None:
    """Names require independent resolution; never fall back to sender or body."""
    match = _forward_header(text)
    if not match or "@" not in (match["target"] or ""):
        return None
    address = match["target"].strip("<>")
    if len(address) > 254 or len(address.partition("@")[0]) > 64:
        return None
    return address


def _forward_subject_matches(topic: str, subject: str) -> bool:
    """Require whole words in the original subject, not a body/search hit or a model title."""
    words = set(re.findall(r"\w+(?:-\w+)*", subject.casefold().replace("ё", "е")))
    for word in topic.replace("ё", "е").split():
        forms = {word}
        # Common prepositional forms: «об акте» → «акт», «о заявке» → «заявка».
        if len(word) >= 4 and word.endswith("е"):
            forms.update((word[:-1], word[:-1] + "а"))
        if not words.intersection(forms):
            return False
    return True


def check_forward_selection(text: str, anchor: str, observed: dict[str, dict[str, Any] | None],
                            search_hits: dict[str, tuple[str, float]], partial_search: bool) -> str:
    match = _forward_header(text)
    if not match or not observed.get(anchor):
        return "Уточните исходное письмо."
    sender = (match["sender"] or "").rsplit(" ", 1)[-1].strip("<>")
    if sender and "@" not in sender:
        return "Укажите адрес отправителя исходного письма."
    topic = match["topic"]
    # Opening one hit or repeating a narrower search does not resolve a choice
    # between multiple messages already seen in this request.
    candidates = set()
    for key, source in observed.items():
        if not source:
            return "Данные исходных писем изменились. Уточните письмо."
        if sender and source["sender"] != sender:
            continue
        if topic and not _forward_subject_matches(topic, source["subject"]):
            continue
        candidates.add(key)
    if anchor not in candidates:
        return "Тема или отправитель не совпадает с запросом. Уточните исходное письмо."
    if not match["latest"]:
        if partial_search or len(candidates) != 1:
            return "Не удалось однозначно выбрать письмо. Уточните тему или отправителя."
        return ""
    if not candidates.issubset(search_hits):
        return "Для выбора последнего письма нужен поиск с начала списка."
    times = {key: search_hits[key][1] for key in candidates}
    if float("-inf") in times.values():
        return "Не удалось проверить время получения последнего письма."
    # A truncated page must also show a strictly older row to exclude a tie across pages.
    if partial_search and not any(float("-inf") < ts < times[anchor] for _, ts in search_hits.values()):
        return "Уточните поиск последнего письма."
    if any(ts >= times[anchor] for key, ts in times.items() if key != anchor):
        return "Не удалось однозначно выбрать последнее письмо. Уточните тему или отправителя."
    return ""


def reply_requested(text: str) -> bool:
    return bool(_REPLY_REQUEST.search(text.partition(":")[0]))


def check_reply_selection(text: str, anchor: str, source: dict[str, Any],
                          search_hits: dict[str, tuple[str, float]]) -> str:
    header = text.partition(":")[0]
    sender = _FROM_ADDRESS.search(header)
    if sender and source["sender"] != sender[1].lower():
        return "Отправитель не совпадает с указанным в запросе. Уточните исходное письмо."
    if not re.search(r"\bпоследнее\s+письмо\b", header, re.I):
        return ""
    if not search_hits:
        return "Нужен поиск последних писем с начала списка. Откройте первое письмо после проверки времени получения."
    candidates = {key: timestamp for key, (address, timestamp) in search_hits.items()
                  if not sender or address == sender[1].lower()}
    if anchor not in candidates or float("-inf") in candidates.values():
        return "Не удалось проверить время получения последнего письма. Уточните исходное письмо."
    newest = max(candidates.values())
    if candidates[anchor] != newest or list(candidates.values()).count(newest) != 1:
        return "Не удалось однозначно выбрать последнее письмо. Уточните тему или время получения."
    return ""


def first_page_hits(data: dict[str, Any]) -> dict[str, tuple[str, float]]:
    items = data.get("items") or []
    # A single row with unseen neighbours cannot exclude a tie.
    if data.get("offset") or (data.get("truncated") and len(items) < 2):
        return {}
    return {
        str(item["id"]): (reply_source(item)["sender"], received_at_epoch(item.get("received_at")))
        for item in items if isinstance(item, dict) and item.get("id")
    }


def reply_source(message: dict[str, Any]) -> dict[str, Any]:
    sender = parseaddr(str(message.get("sender_email") or message.get("sender") or ""))[1].lower()
    context = message.get("compose_context") or {}
    source = {
        "id": str(message.get("id") or message.get("message_id") or "").strip(),
        "mailbox_id": str(message.get("mailbox_id") or "").strip(),
        "sender": sender,
        "subject": str(message.get("subject") or "").strip(),
    }
    # Search rows have no compose context. Detail uses the same Reply-To and
    # sent-folder rules as the manual composer; never infer them from the body.
    if "reply" in context:
        source["to"] = [str(address).strip().lower() for address in context["reply"].get("to") or []]
        source["mailbox_email"] = str(context.get("mailbox_email") or "").strip().lower()
    if message.get("internet_message_id"):
        source["internet_message_id"] = message["internet_message_id"]
    return source


def mail_content_digest(message: dict) -> str:
    """Digest of exactly the content fields a body-level recheck must cover."""
    content = json.dumps([message.get("body_text"), message.get("body_html")], ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(content.encode("utf-8")).hexdigest()


def mail_source_ref(user_id: int, session_id: str, message: dict) -> str:
    """Read receipt pinning the exact opened original to one account and one tab.

    This is NOT an authorization or a grant: it only proves the model read this
    precise message projection in this conversation, so a later draft request can
    be rejected when the source changed underneath it.
    """
    key = str(config.jwt.secret_key or "").encode("utf-8")
    if not key or not session_id:
        raise ValueError("Нет контекста исходного письма.")
    compose = message.get("compose_context")
    if not isinstance(compose, dict):
        compose = {}
    subjects = []
    for kind in ("reply", "forward"):
        entry = compose.get(kind)
        subjects.append(entry.get("subject") if isinstance(entry, dict) else None)
    identity = [user_id, session_id, reply_source(message), message.get("received_at") or message.get("sent_at"),
                mail_content_digest(message), subjects,
                [[a.get(k) for k in ("id", "name", "size", "content_type", "is_inline", "downloadable")]
                 for a in message.get("attachments") or [] if isinstance(a, dict)]]
    payload = json.dumps(identity, ensure_ascii=False, separators=(",", ":"), sort_keys=True, default=str).encode("utf-8")
    return hmac.new(key, b"hub-opencode-mail-source-v1\x00" + payload, hashlib.sha256).hexdigest()[:32]


def reply_targets(source: dict[str, Any]) -> list[str]:
    return source.get("to", [source["sender"]] if source.get("sender") else [])


def requested_copies(text: str, *, blind: bool) -> set[str]:
    """A mention inside the dictated answer is not a request to copy that address."""
    header = re.split(r"[:\n«\"]", text.lower(), maxsplit=1)[0]
    parts = re.split(r"\b(в\s+(?:скрытую\s+)?копию|bcc|cc)\b", header)
    addresses = set()
    for marker, values in zip(parts[1::2], parts[2::2]):
        if ("скрытую" in marker or marker == "bcc") != blind:
            continue
        for value in re.split(r"[,;]|\s+и\s+", values):
            match = re.match(r"\s*<?([\w.+-]+@[\w.-]+\.[a-z]{2,})\b", value)
            if not match:
                break
            addresses.add(match.group(1))
    return addresses
