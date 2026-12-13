"""Fill a private chat copy from an explicit employee command, never from model arguments."""
from __future__ import annotations

import json
import re
from dataclasses import dataclass
from hashlib import sha256
from pathlib import Path

from backend.ai_chat.template_docx import TemplateFillError
from backend.ai_chat.tools.templates import _document_attachments, _is_template_article
from backend.appdb.db import app_session
from backend.appdb.models import AppAiBotRun
from backend.chat.db import chat_session
from backend.chat.models import ChatMessage
from backend.services.kb_service import kb_service


_COMMAND = re.compile(
    r"^(?:пожалуйста,?[ \t]+)?(?:заполни(?:те)?|прошу заполнить)"
    r"(?:,?[ \t]+пожалуйста,?)?[ \t]+"
    r"(?:(?:корпоративн(?:ый|ую)[ \t]+)?(?:бланк|шаблон|форму)\b[ \t]*"
    r'|(?=заявление\b|[«"]))', re.I,
)
_TITLE = re.compile(r'(?:«([^»\r\n]+)»|"([^"\r\n]+)"|([^:"«»\r\n]+))[ \t]*(?:[:\r\n]|\Z)')
_USAGE = "Укажите название и каждое поле с новой строки. Например:\n\nЗаполни бланк «Заявление на отпуск»\nФИО: Иван Иванов"
_UNAVAILABLE = "Бланк не найден или недоступен. Проверьте название и доступ к базе знаний."
_MAX_BYTES = 32 * 1024 * 1024
QUESTION_HINT = "Ответьте на это сообщение: укажите все недостающие поля в формате «Поле: значение», каждое с новой строки."
_STALE = "Бланк или исходное поручение изменились. Запросите заполнение заново."


@dataclass(frozen=True)
class TemplateSource:
    article_id: str
    attachment_id: str
    file_name: str
    sha256: str

    def question_pin(self, command: str) -> dict:
        return {
            "article_id": self.article_id, "attachment_id": self.attachment_id, "sha256": self.sha256,
            "command_sha256": sha256(command.encode()).hexdigest(),
        }


def is_fill_request(text: str) -> bool:
    return bool(_COMMAND.match(text))


def looks_like_question(message: ChatMessage | None) -> bool:
    # Only a routing hint. The originating run and hashes below are the authority.
    return bool(message and (message.body or "").endswith(QUESTION_HINT))


def original_command(run: AppAiBotRun, reply_id: str, reset_seq: int) -> tuple[str, dict]:
    """Resolve exactly the quoted question, never the last matching form in history."""
    with chat_session() as db:
        question = db.get(ChatMessage, reply_id)
        if (not question or question.is_deleted or question.conversation_id != run.conversation_id
                or question.conversation_seq <= reset_seq or not looks_like_question(question)
                or not (question.client_message_id or "").startswith("ai-run:")):
            raise TemplateFillError(_STALE)
        previous_id = question.client_message_id.removeprefix("ai-run:")
    with app_session() as db:
        previous = db.get(AppAiBotRun, previous_id)
        if (not previous or previous.status != "completed" or previous.bot_id != run.bot_id
                or previous.user_id != run.user_id or previous.conversation_id != run.conversation_id):
            raise TemplateFillError(_STALE)
        result = json.loads(previous.result_json)
        pin = result.get("template_question")
        if not pin or result.get("result_message_id") != reply_id or result.get("answer_markdown") != question.body:
            raise TemplateFillError(_STALE)
        trigger_id = previous.trigger_message_id
    with chat_session() as db:
        original = db.get(ChatMessage, trigger_id)
        if (not original or original.is_deleted or original.sender_user_id != run.user_id
                or original.conversation_id != run.conversation_id or original.conversation_seq <= reset_seq
                or sha256(original.body.strip().encode()).hexdigest() != pin["command_sha256"]):
            raise TemplateFillError(_STALE)
        return original.body.strip(), pin


def parse_request(text: str) -> tuple[str, dict[str, str]]:
    match = _COMMAND.match(text)
    if not match:
        raise TemplateFillError(_USAGE)
    heading = _TITLE.match(text, match.end())
    if not heading:
        raise TemplateFillError(_USAGE)
    title = next(part for part in heading.groups() if part).strip()
    if not 2 <= len(title) <= 200:
        raise TemplateFillError(_USAGE)
    values = {}
    for line in re.split(r"[;\r\n]", text[heading.end():]):
        if not line.strip():
            continue
        pair = re.split(r"[:=]", line, maxsplit=1)
        key = " ".join(pair[0].split()).casefold()
        if len(pair) != 2 or not key or not pair[1].strip() or len(values) >= 100:
            raise TemplateFillError(_USAGE)
        if key in values:
            raise TemplateFillError("Одно из полей повторяется. Оставьте одно значение для каждого поля.")
        values[key] = pair[1].strip()
    return title, values


def read_source(title: str, viewer: dict, scope: list[str]) -> tuple[TemplateSource, bytes]:
    """Require one published, visible title; never choose a search hit by rank."""
    result = kb_service.list_articles(q=title, status="published", limit=500, current_user=viewer)
    if result["total"] > len(result["items"]):
        raise TemplateFillError("Слишком много совпадений. Уточните полное название бланка.")
    allowed = {str(item).strip().casefold() for item in scope}
    rows = [
        row for row in result["items"]
        if _is_template_article(row) and str(row.get("title") or "").strip().casefold() == title.casefold()
        and (not allowed or str(row.get("category") or "").strip().casefold() in allowed)
    ]
    if not rows:
        raise TemplateFillError(_UNAVAILABLE)
    if len(rows) != 1:
        raise TemplateFillError("Найдено несколько бланков с таким названием. Нужен однозначный выбор в базе знаний.")
    article = rows[0]
    attachments = _document_attachments(article)
    primary = article.get("primary_attachment_id")
    if primary:
        attachments = [item for item in attachments if item.get("id") == primary]
    if len(attachments) != 1 or not attachments[0].get("id"):
        raise TemplateFillError("Не удалось определить основной файл бланка в базе знаний.")
    attachment = kb_service.get_attachment(
        article_id=article["id"], attachment_id=attachments[0]["id"], current_user=viewer,
    )
    if not attachment:
        raise TemplateFillError(_UNAVAILABLE)
    name = str(attachment.get("file_name") or "")
    if Path(name).suffix.lower() != ".docx":
        raise TemplateFillError("Для заполнения нужен бланк DOCX с текстовыми полями Word.")
    try:
        with Path(attachment["path"]).open("rb") as stream:
            source = stream.read(_MAX_BYTES + 1)
    except OSError as exc:
        raise TemplateFillError(_UNAVAILABLE) from exc
    if not 0 < len(source) <= _MAX_BYTES:
        raise TemplateFillError("Файл бланка пуст или превышает 32 МиБ.")
    return TemplateSource(article["id"], attachment["id"], name, sha256(source).hexdigest()), source
