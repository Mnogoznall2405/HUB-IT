"""
Knowledge base service.
"""
from __future__ import annotations

import copy
import hashlib
import re
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional

from fastapi import UploadFile

from backend.json_db.manager import JSONDataManager
from backend.services.access_policy_service import (
    VISIBILITY_GLOBAL,
    can_edit_kb_item,
    can_publish_kb_item,
    can_view_kb_item,
    normalize_visibility_scope,
)
from backend.services.department_service import department_service


KB_ARTICLES_FILE = "kb_articles.json"
KB_CARDS_FILE = "kb_cards.json"
_VERSION_PROBE_UNSUPPORTED = object()

# A11 c3: query matching used to be a single literal substring check — any
# multi-word query missed every article unless it was a verbatim phrase
# («настройка VPN удаленная работа» never matches). Tokenized matching with
# morphology-lite stemming: ё→е normalization, each query token must appear in
# the blob allowing up to two trailing characters of inflection
# («удаленная» → stem «удаленн» ⊂ «удаленной»). Strict AND across tokens keeps
# precision; single-token queries behave exactly as before.
_SEARCH_WORD_RE = re.compile(r"[0-9a-zA-Zа-яА-ЯёЁ]+")


def _search_normalize(value: object) -> str:
    return str(value or "").lower().replace("ё", "е")


def _search_tokens(query: object) -> list[str]:
    return [
        token
        for token in _SEARCH_WORD_RE.findall(_search_normalize(query))
        if len(token) > 1 or token.isdigit()
    ]


def _search_token_matches(token: str, blob: str) -> bool:
    if token in blob:
        return True
    if len(token) >= 5 and token[:-1] in blob:
        return True
    if len(token) >= 6 and token[:-2] in blob:
        return True
    return False


def _search_blob_matches(query: object, blob_raw: object) -> bool:
    tokens = _search_tokens(query)
    if not tokens:
        return True
    blob = _search_normalize(blob_raw)
    return all(_search_token_matches(token, blob) for token in tokens)


def _search_match_count(tokens: list[str], blob: str) -> int:
    return sum(1 for token in tokens if _search_token_matches(token, blob))


def _ranked_filter(rows: list[dict[str, Any]], query: object, blob_of) -> list[dict[str, Any]]:
    """Two-pass tokenized matching over prebuilt row blobs.

    Pass 1 — strict AND across all query tokens (precision). Pass 2, only when
    pass 1 is empty — ranked fallback: rows are scored by matched-token count
    and kept when they cover most of the query (n-1 tokens for up to 3 tokens,
    n-2 for longer queries, at least 1). Natural-language synonyms and
    suppletive morphology («сдать» vs «сдайте», «утилизация» absent but
    «картридж»+«замена» present) must not yield an empty result set: an empty
    result pushed both users and the AI agent towards "nothing found" when a
    relevant article existed. Fallback rows are ordered best-match first.
    """
    tokens = _search_tokens(query)
    if not tokens:
        return list(rows)
    scored: list[tuple[int, dict[str, Any]]] = []
    for row in rows:
        blob = _search_normalize(blob_of(row))
        scored.append((_search_match_count(tokens, blob), row))
    total = len(tokens)
    strict = [row for count, row in scored if count == total]
    if strict:
        return strict
    need = max(1, total - (1 if total <= 3 else 2))
    fallback = [(count, row) for count, row in scored if count >= need]
    fallback.sort(key=lambda item: item[0], reverse=True)
    return [row for _, row in fallback]

# Uploads are buffered in memory before writing: cap the body so one request
# cannot exhaust process RAM (IIS limits are a net boundary, not a backstop).
_ATTACHMENT_MAX_BYTES = 64 * 1024 * 1024


def _read_upload_bounded(source: Any, max_bytes: int) -> bytes:
    chunks: list[bytes] = []
    total = 0
    while True:
        chunk = source.read(1024 * 1024)
        if not chunk:
            break
        total += len(chunk)
        if total > max_bytes:
            raise ValueError("Attachment exceeds the 64 MB limit")
        chunks.append(chunk)
    return b"".join(chunks)


def _file_sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        while True:
            chunk = handle.read(1024 * 1024)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()


KB_DEFAULT_CATEGORIES = [
    {"id": "mail", "title": "Почта", "description": "Exchange/почтовые сценарии", "order": 10},
    {"id": "trueconf", "title": "TrueConf", "description": "ВКС, клиенты, диагностика", "order": 20},
    {"id": "apps", "title": "Приложения", "description": "Корпоративные приложения и клиенты", "order": 30},
    {"id": "otrs", "title": "OTRS", "description": "Процессы заявок и эскалации", "order": 40},
    {"id": "vpn", "title": "VPN", "description": "Удалённый доступ и туннели", "order": 50},
    {"id": "ad", "title": "AD", "description": "Учетные записи, группы, политики", "order": 60},
    {"id": "print", "title": "Печать и МФУ", "description": "Принтеры, картриджи, очереди", "order": 70},
    {"id": "network", "title": "Сеть", "description": "DNS, DHCP, маршрутизация, доступ", "order": 80},
    {"id": "monitoring", "title": "Мониторинг", "description": "Алерты, реакция, проверки", "order": 90},
    {"id": "backup", "title": "Резервные копии", "description": "Backup/restore процедуры", "order": 100},
    {"id": "instructions", "title": "Инструкции", "description": "Инструкции и памятки с корпоративного портала", "order": 110},
    {"id": "normative", "title": "Нормативные акты", "description": "Приказы, положения и нормативные документы", "order": 120},
    {"id": "forms", "title": "Формы заявлений", "description": "Бланки и шаблоны заявлений", "order": 130},
    {"id": "library", "title": "Корпоративная библиотека", "description": "Книги и материалы для развития", "order": 140},
]

KB_DEFAULT_SERVICES = [
    {"id": "mail", "title": "Почта", "description": "Exchange и корпоративная почта", "order": 10},
    {"id": "trueconf", "title": "TrueConf", "description": "Видеосвязь и клиентские проблемы", "order": 20},
    {"id": "apps", "title": "Приложения", "description": "Корпоративные приложения и клиенты", "order": 30},
    {"id": "otrs", "title": "OTRS", "description": "Заявки, эскалации и SLA", "order": 40},
    {"id": "vpn", "title": "VPN", "description": "Удаленный доступ и туннели", "order": 50},
    {"id": "print", "title": "Печать", "description": "Принтеры, МФУ и драйверы", "order": 60},
    {"id": "network", "title": "Сеть", "description": "DNS, DHCP, маршрутизация, доступ", "order": 70},
    {"id": "monitoring", "title": "Мониторинг", "description": "Оповещения, проверки и реакции", "order": 80},
    {"id": "other", "title": "Другое", "description": "Прочие инструкции", "order": 999},
]


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _normalize_tags(tags: Optional[list[str]]) -> list[str]:
    if not isinstance(tags, list):
        return []
    normalized = []
    seen = set()
    for item in tags:
        value = str(item or "").strip()
        if not value:
            continue
        low = value.lower()
        if low in seen:
            continue
        seen.add(low)
        normalized.append(value)
    return normalized


def _safe_file_name(file_name: str) -> str:
    base = Path(str(file_name or "").strip()).name
    base = re.sub(r"[^A-Za-z0-9._\-\u0400-\u04FF ]+", "_", base)
    return base.strip() or "file.bin"


def _normalize_primary_attachment_id(value: Any) -> str | None:
    normalized = str(value or "").strip()
    return normalized or None


def _normalize_department_id(value: Any) -> str | None:
    normalized = str(value or "").strip()
    return normalized or None


class KnowledgeBaseService:
    def __init__(self, data_manager: Optional[JSONDataManager] = None) -> None:
        self.data_manager = data_manager or JSONDataManager()
        self._lock = threading.RLock()
        self._articles_cache_rows: list[dict[str, Any]] | None = None
        self._articles_cache_version: str | None = None
        self._attachments_root = self.data_manager.data_dir / "kb_attachments"
        self._attachments_root.mkdir(parents=True, exist_ok=True)

    @staticmethod
    def _normalize_article_row(row: dict[str, Any]) -> dict[str, Any]:
        normalized = dict(row or {})
        attachments = normalized.get("attachments")
        if not isinstance(attachments, list):
            attachments = []
        normalized["attachments"] = [item for item in attachments if isinstance(item, dict)]
        normalized["primary_attachment_id"] = _normalize_primary_attachment_id(normalized.get("primary_attachment_id"))
        normalized["department_id"] = _normalize_department_id(normalized.get("department_id"))
        department = department_service.get_department(normalized["department_id"]) if normalized["department_id"] else None
        normalized["department_name"] = str((department or {}).get("name") or "").strip()
        normalized["visibility_scope"] = normalize_visibility_scope(normalized.get("visibility_scope"), default=VISIBILITY_GLOBAL)
        return normalized

    @staticmethod
    def _normalize_card_row(row: dict[str, Any]) -> dict[str, Any]:
        normalized = dict(row or {})
        normalized["department_id"] = _normalize_department_id(normalized.get("department_id"))
        department = department_service.get_department(normalized["department_id"]) if normalized["department_id"] else None
        normalized["department_name"] = str((department or {}).get("name") or "").strip()
        normalized["visibility_scope"] = normalize_visibility_scope(normalized.get("visibility_scope"), default=VISIBILITY_GLOBAL)
        return normalized

    @staticmethod
    def _find_attachment_by_id(article: dict[str, Any], attachment_id: str | None) -> Optional[dict[str, Any]]:
        target = _normalize_primary_attachment_id(attachment_id)
        if not target:
            return None
        for attachment in list(article.get("attachments") or []):
            if str((attachment or {}).get("id") or "").strip() == target:
                return attachment
        return None

    def _resolve_effective_primary_attachment(self, article: dict[str, Any]) -> Optional[dict[str, Any]]:
        normalized_article = self._normalize_article_row(article)
        primary_attachment = self._find_attachment_by_id(
            normalized_article,
            normalized_article.get("primary_attachment_id"),
        )
        if primary_attachment is not None:
            return primary_attachment
        if str(normalized_article.get("article_type") or "").strip().lower() != "template":
            return None
        attachments = list(normalized_article.get("attachments") or [])
        if len(attachments) == 1:
            return attachments[0]
        return None

    def _effective_primary_attachment_id(self, article: dict[str, Any]) -> str | None:
        attachment = self._resolve_effective_primary_attachment(article)
        return _normalize_primary_attachment_id((attachment or {}).get("id"))

    def resolve_effective_primary_attachment(self, article: dict[str, Any]) -> Optional[dict[str, Any]]:
        return self._resolve_effective_primary_attachment(article)

    def get_effective_primary_attachment_id(self, article: dict[str, Any]) -> str | None:
        return self._effective_primary_attachment_id(article)

    def _validate_primary_attachment_id(
        self,
        *,
        article: dict[str, Any],
        requested_primary_attachment_id: Any,
    ) -> str | None:
        normalized_id = _normalize_primary_attachment_id(requested_primary_attachment_id)
        if normalized_id is None:
            return None
        if self._find_attachment_by_id(article, normalized_id) is None:
            raise ValueError("Primary attachment must belong to the article")
        return normalized_id

    def _load_articles(self) -> list[dict[str, Any]]:
        rows = self.data_manager.load_json(KB_ARTICLES_FILE, default_content=[])
        if not isinstance(rows, list):
            return []
        return [row for row in rows if isinstance(row, dict)]

    def _probe_articles_version(self) -> Any:
        getter = getattr(self.data_manager, "get_document_version", None)
        if not callable(getter):
            return _VERSION_PROBE_UNSUPPORTED
        try:
            value = getter(KB_ARTICLES_FILE)
        except NotImplementedError:
            return _VERSION_PROBE_UNSUPPORTED
        except Exception:
            # Freshness is security-relevant for KB ACLs: a failed version probe
            # must bypass the cache rather than reuse content for a TTL.
            return _VERSION_PROBE_UNSUPPORTED
        return str(value) if value is not None else ""

    def _load_articles_cached(self) -> list[dict[str, Any]]:
        probe = self._probe_articles_version()
        if probe is _VERSION_PROBE_UNSUPPORTED:
            return self._load_articles()
        with self._lock:
            if self._articles_cache_rows is not None and self._articles_cache_version == probe:
                return self._articles_cache_rows
            rows = self._load_articles()
            self._articles_cache_rows = rows
            self._articles_cache_version = probe
            return rows

    def _invalidate_articles_cache(self) -> None:
        with self._lock:
            self._articles_cache_rows = None
            self._articles_cache_version = None

    def _save_articles(self, rows: list[dict[str, Any]]) -> None:
        self.data_manager.save_json(KB_ARTICLES_FILE, rows)
        self._invalidate_articles_cache()

    @staticmethod
    def _content_to_search_text(content: dict[str, Any]) -> str:
        if not isinstance(content, dict):
            return ""
        parts: list[str] = []
        for key in ("overview", "symptoms", "escalation"):
            parts.append(str(content.get(key) or ""))
        for key in ("checks", "commands", "resolution_steps", "rollback_steps"):
            value = content.get(key)
            if isinstance(value, list):
                parts.extend(str(item or "") for item in value)
        faq = content.get("faq")
        if isinstance(faq, list):
            for item in faq:
                if not isinstance(item, dict):
                    continue
                parts.append(str(item.get("question") or ""))
                parts.append(str(item.get("answer") or ""))
        return " ".join(parts)

    @staticmethod
    def _build_revision(
        *,
        action: str,
        version: int,
        status: str,
        changed_by: str,
        change_note: str = "",
    ) -> dict[str, Any]:
        return {
            "id": str(uuid.uuid4()),
            "action": str(action),
            "version": int(version),
            "status": str(status),
            "changed_at": _utc_now_iso(),
            "changed_by": str(changed_by or "").strip() or "system",
            "change_note": str(change_note or "").strip(),
        }

    def list_categories(self) -> list[dict[str, Any]]:
        rows = self._load_articles()
        counts: dict[str, dict[str, int]] = {}
        for row in rows:
            category = str(row.get("category") or "").strip().lower()
            if not category:
                continue
            if category not in counts:
                counts[category] = {"total": 0, "published": 0}
            counts[category]["total"] += 1
            if str(row.get("status") or "") == "published":
                counts[category]["published"] += 1

        result: list[dict[str, Any]] = []
        for item in KB_DEFAULT_CATEGORIES:
            category_id = str(item["id"]).strip().lower()
            category_counts = counts.get(category_id, {"total": 0, "published": 0})
            result.append(
                {
                    "id": category_id,
                    "title": item["title"],
                    "description": item["description"],
                    "order": int(item["order"]),
                    "total_articles": int(category_counts["total"]),
                    "published_articles": int(category_counts["published"]),
                }
            )

        result.sort(key=lambda row: (int(row.get("order", 0)), row.get("title", "")))
        return result

    def list_articles(
        self,
        *,
        q: str = "",
        category: str = "",
        article_type: str = "",
        status: str = "",
        tags: Optional[list[str]] = None,
        limit: int = 100,
        offset: int = 0,
        current_user: Optional[dict[str, Any]] = None,
    ) -> dict[str, Any]:
        rows = self._load_articles()
        query = str(q or "").strip().lower()
        category_filter = str(category or "").strip().lower()
        type_filter = str(article_type or "").strip().lower()
        status_filter = str(status or "").strip().lower()
        tag_filters = [str(tag or "").strip().lower() for tag in (tags or []) if str(tag or "").strip()]

        def _match(row: dict[str, Any]) -> bool:
            if category_filter and str(row.get("category") or "").strip().lower() != category_filter:
                return False
            if type_filter and str(row.get("article_type") or "").strip().lower() != type_filter:
                return False
            if status_filter and str(row.get("status") or "").strip().lower() != status_filter:
                return False
            row_tags = [str(tag or "").strip().lower() for tag in row.get("tags") or []]
            if tag_filters and not all(tag in row_tags for tag in tag_filters):
                return False
            return True

        prefiltered = [self._normalize_article_row(row) for row in rows if _match(row)]
        if query:
            filtered = _ranked_filter(
                prefiltered,
                query,
                lambda row: " ".join(
                    [
                        str(row.get("title") or ""),
                        str(row.get("summary") or ""),
                        " ".join(str(tag or "") for tag in row.get("tags") or []),
                        self._content_to_search_text(row.get("content") or {}),
                    ]
                ),
            )
        else:
            filtered = prefiltered
        if current_user is not None:
            filtered = [row for row in filtered if can_view_kb_item(current_user, row)]
        filtered.sort(key=lambda row: str(row.get("updated_at") or ""), reverse=True)

        safe_offset = max(0, int(offset or 0))
        safe_limit = max(1, min(500, int(limit or 100)))
        page = filtered[safe_offset:safe_offset + safe_limit]
        return {
            "items": [
                {
                    **row,
                    "primary_attachment_id": self._effective_primary_attachment_id(row),
                }
                for row in page
            ],
            "total": len(filtered),
            "limit": safe_limit,
            "offset": safe_offset,
        }

    def get_articles_by_ids(self, article_ids: list[str], *, current_user: Optional[dict[str, Any]] = None) -> dict[str, dict[str, Any]]:
        targets = {str(item or "").strip() for item in list(article_ids or []) if str(item or "").strip()}
        if not targets:
            return {}
        result: dict[str, dict[str, Any]] = {}
        for row in self._load_articles_cached():
            article_id = str(row.get("id") or "").strip()
            if article_id not in targets:
                continue
            normalized = self._normalize_article_row(copy.deepcopy(row))
            normalized["primary_attachment_id"] = self._effective_primary_attachment_id(normalized)
            if current_user is not None and not can_view_kb_item(current_user, normalized):
                continue
            result[article_id] = normalized
            if len(result) >= len(targets):
                break
        return result

    def get_article(self, article_id: str, *, current_user: Optional[dict[str, Any]] = None) -> Optional[dict[str, Any]]:
        target = str(article_id or "").strip()
        if not target:
            return None
        for row in self._load_articles_cached():
            if str(row.get("id") or "").strip() == target:
                normalized = self._normalize_article_row(copy.deepcopy(row))
                normalized["primary_attachment_id"] = self._effective_primary_attachment_id(normalized)
                if current_user is not None and not can_view_kb_item(current_user, normalized):
                    return None
                return normalized
        return None

    @staticmethod
    def _normalize_content(content: Any) -> dict[str, Any]:
        source = content if isinstance(content, dict) else {}

        def _list_of_text(value: Any) -> list[str]:
            if not isinstance(value, list):
                return []
            return [str(item or "").strip() for item in value if str(item or "").strip()]

        faq_rows = []
        raw_faq = source.get("faq")
        if isinstance(raw_faq, list):
            for item in raw_faq:
                if not isinstance(item, dict):
                    continue
                question = str(item.get("question") or "").strip()
                answer = str(item.get("answer") or "").strip()
                if question and answer:
                    faq_rows.append({"question": question, "answer": answer})

        return {
            "overview": str(source.get("overview") or "").strip(),
            "symptoms": str(source.get("symptoms") or "").strip(),
            "checks": _list_of_text(source.get("checks")),
            "commands": _list_of_text(source.get("commands")),
            "resolution_steps": _list_of_text(source.get("resolution_steps")),
            "rollback_steps": _list_of_text(source.get("rollback_steps")),
            "escalation": str(source.get("escalation") or "").strip(),
            "faq": faq_rows,
        }

    def create_article(
        self,
        *,
        payload: dict[str, Any],
        actor_username: str,
    ) -> dict[str, Any]:
        now = _utc_now_iso()
        article_id = str(uuid.uuid4())
        owner_name = str(payload.get("owner_name") or "").strip()
        department_id = _normalize_department_id(payload.get("department_id"))
        if department_id and not department_service.get_department(department_id):
            raise ValueError("Department is not available")
        visibility_scope = normalize_visibility_scope(payload.get("visibility_scope"), default=VISIBILITY_GLOBAL)
        if not department_id and visibility_scope in {"department", "department_managers"}:
            visibility_scope = VISIBILITY_GLOBAL
        article = {
            "id": article_id,
            "title": str(payload.get("title") or "").strip(),
            "category": str(payload.get("category") or "").strip().lower(),
            "article_type": str(payload.get("article_type") or "runbook").strip().lower(),
            "status": "draft",
            "summary": str(payload.get("summary") or "").strip(),
            "tags": _normalize_tags(payload.get("tags")),
            "owner_user_id": payload.get("owner_user_id"),
            "owner_name": owner_name,
            "department_id": department_id,
            "visibility_scope": visibility_scope,
            "version": 1,
            "last_reviewed_at": payload.get("last_reviewed_at"),
            "created_at": now,
            "updated_at": now,
            "created_by": actor_username,
            "updated_by": actor_username,
            "content": self._normalize_content(payload.get("content")),
            "primary_attachment_id": None,
            "attachments": [],
            "revisions": [
                self._build_revision(
                    action="create",
                    version=1,
                    status="draft",
                    changed_by=actor_username,
                    change_note=str(payload.get("change_note") or "").strip(),
                )
            ],
        }

        with self._lock:
            rows = self._load_articles()
            rows.append(article)
            self._save_articles(rows)
        normalized = self._normalize_article_row(article)
        normalized["primary_attachment_id"] = self._effective_primary_attachment_id(normalized)
        return normalized

    def update_article(
        self,
        *,
        article_id: str,
        payload: dict[str, Any],
        actor_username: str,
        current_user: Optional[dict[str, Any]] = None,
    ) -> Optional[dict[str, Any]]:
        target = str(article_id or "").strip()
        if not target:
            return None

        now = _utc_now_iso()
        with self._lock:
            rows = self._load_articles()
            for index, row in enumerate(rows):
                if str(row.get("id") or "") != target:
                    continue
                normalized_before = self._normalize_article_row(row)
                if current_user is not None and not can_edit_kb_item(current_user, normalized_before):
                    raise PermissionError("Article is not available for editing")

                if "title" in payload and payload.get("title") is not None:
                    row["title"] = str(payload.get("title") or "").strip()
                if "category" in payload and payload.get("category") is not None:
                    row["category"] = str(payload.get("category") or "").strip().lower()
                if "article_type" in payload and payload.get("article_type") is not None:
                    row["article_type"] = str(payload.get("article_type") or "runbook").strip().lower()
                if "summary" in payload and payload.get("summary") is not None:
                    row["summary"] = str(payload.get("summary") or "").strip()
                if "tags" in payload and payload.get("tags") is not None:
                    row["tags"] = _normalize_tags(payload.get("tags"))
                if "owner_user_id" in payload:
                    row["owner_user_id"] = payload.get("owner_user_id")
                if "owner_name" in payload and payload.get("owner_name") is not None:
                    row["owner_name"] = str(payload.get("owner_name") or "").strip()
                if "department_id" in payload:
                    department_id = _normalize_department_id(payload.get("department_id"))
                    if department_id and not department_service.get_department(department_id):
                        raise ValueError("Department is not available")
                    row["department_id"] = department_id
                if "visibility_scope" in payload and payload.get("visibility_scope") is not None:
                    scope = normalize_visibility_scope(payload.get("visibility_scope"), default=VISIBILITY_GLOBAL)
                    if not _normalize_department_id(row.get("department_id")) and scope in {"department", "department_managers"}:
                        scope = VISIBILITY_GLOBAL
                    row["visibility_scope"] = scope
                if "last_reviewed_at" in payload:
                    row["last_reviewed_at"] = payload.get("last_reviewed_at")
                if "content" in payload and payload.get("content") is not None:
                    row["content"] = self._normalize_content(payload.get("content"))
                if "primary_attachment_id" in payload:
                    row["primary_attachment_id"] = self._validate_primary_attachment_id(
                        article=row,
                        requested_primary_attachment_id=payload.get("primary_attachment_id"),
                    )

                row["updated_at"] = now
                row["updated_by"] = actor_username
                revisions = row.get("revisions")
                if not isinstance(revisions, list):
                    revisions = []
                revisions.append(
                    self._build_revision(
                        action="edit",
                        version=int(row.get("version") or 1),
                        status=str(row.get("status") or "draft"),
                        changed_by=actor_username,
                        change_note=str(payload.get("change_note") or "").strip(),
                    )
                )
                row["revisions"] = revisions
                rows[index] = row
                self._save_articles(rows)
                normalized = self._normalize_article_row(row)
                normalized["primary_attachment_id"] = self._effective_primary_attachment_id(normalized)
                return normalized

        return None

    def set_article_status(
        self,
        *,
        article_id: str,
        status: str,
        actor_username: str,
        change_note: str = "",
        current_user: Optional[dict[str, Any]] = None,
    ) -> Optional[dict[str, Any]]:
        target = str(article_id or "").strip()
        next_status = str(status or "").strip().lower()
        if not target or next_status not in {"draft", "published", "archived"}:
            return None

        now = _utc_now_iso()
        with self._lock:
            rows = self._load_articles()
            for index, row in enumerate(rows):
                if str(row.get("id") or "") != target:
                    continue
                normalized_before = self._normalize_article_row(row)
                if current_user is not None and not can_publish_kb_item(current_user, normalized_before):
                    raise PermissionError("Article status is not available for current user")

                current_status = str(row.get("status") or "draft")
                if current_status == "published" and next_status == "published":
                    row["version"] = int(row.get("version") or 1) + 1
                elif current_status != "published" and next_status == "published":
                    row["version"] = max(1, int(row.get("version") or 1))

                row["status"] = next_status
                row["updated_at"] = now
                row["updated_by"] = actor_username
                if next_status == "published":
                    row["last_reviewed_at"] = now

                revisions = row.get("revisions")
                if not isinstance(revisions, list):
                    revisions = []
                revisions.append(
                    self._build_revision(
                        action=f"status:{next_status}",
                        version=int(row.get("version") or 1),
                        status=next_status,
                        changed_by=actor_username,
                        change_note=change_note,
                    )
                )
                row["revisions"] = revisions
                rows[index] = row
                self._save_articles(rows)
                normalized = self._normalize_article_row(row)
                normalized["primary_attachment_id"] = self._effective_primary_attachment_id(normalized)
                return normalized
        return None

    def get_feed(self, *, limit: int = 50, current_user: Optional[dict[str, Any]] = None) -> list[dict[str, Any]]:
        events: list[dict[str, Any]] = []
        for article in self._load_articles():
            normalized_article = self._normalize_article_row(article)
            if current_user is not None and not can_view_kb_item(current_user, normalized_article):
                continue
            title = str(article.get("title") or "")
            article_id = str(article.get("id") or "")
            for revision in article.get("revisions") or []:
                if not isinstance(revision, dict):
                    continue
                events.append(
                    {
                        "article_id": article_id,
                        "article_title": title,
                        "action": str(revision.get("action") or ""),
                        "status": str(revision.get("status") or article.get("status") or "draft"),
                        "version": int(revision.get("version") or article.get("version") or 1),
                        "changed_at": str(revision.get("changed_at") or ""),
                        "changed_by": str(revision.get("changed_by") or ""),
                        "change_note": str(revision.get("change_note") or ""),
                    }
                )
        events.sort(key=lambda item: item.get("changed_at", ""), reverse=True)
        return events[: max(1, min(500, int(limit or 50)))]

    def add_attachment(
        self,
        *,
        article_id: str,
        upload: UploadFile,
        actor_username: str,
        current_user: Optional[dict[str, Any]] = None,
    ) -> Optional[dict[str, Any]]:
        target = str(article_id or "").strip()
        if not target:
            return None
        article = self.get_article(target, current_user=current_user)
        if not article:
            return None
        if current_user is not None and not can_edit_kb_item(current_user, article):
            raise PermissionError("Article is not available for editing")

        raw_name = _safe_file_name(upload.filename or "file.bin")
        attachment_id = str(uuid.uuid4())
        stored_name = f"{attachment_id}_{raw_name}"
        article_dir = self._attachments_root / target
        article_dir.mkdir(parents=True, exist_ok=True)
        full_path = article_dir / stored_name
        payload = _read_upload_bounded(upload.file, _ATTACHMENT_MAX_BYTES)
        full_path.write_bytes(payload)

        attachment = {
            "id": attachment_id,
            "sha256": hashlib.sha256(payload).hexdigest(),
            "file_name": raw_name,
            "content_type": str(upload.content_type or "application/octet-stream"),
            "size": int(len(payload)),
            "uploaded_at": _utc_now_iso(),
            "uploaded_by": actor_username,
            "storage_name": stored_name,
        }

        with self._lock:
            rows = self._load_articles()
            for index, row in enumerate(rows):
                if str(row.get("id") or "") != target:
                    continue
                attachments = row.get("attachments")
                if not isinstance(attachments, list):
                    attachments = []
                attachments.append(attachment)
                row["attachments"] = attachments
                if (
                    str(row.get("article_type") or "").strip().lower() == "template"
                    and not _normalize_primary_attachment_id(row.get("primary_attachment_id"))
                    and len(attachments) == 1
                ):
                    row["primary_attachment_id"] = attachment_id
                row["updated_at"] = _utc_now_iso()
                row["updated_by"] = actor_username
                revisions = row.get("revisions")
                if not isinstance(revisions, list):
                    revisions = []
                revisions.append(
                    self._build_revision(
                        action="attachment:add",
                        version=int(row.get("version") or 1),
                        status=str(row.get("status") or "draft"),
                        changed_by=actor_username,
                        change_note=raw_name,
                    )
                )
                row["revisions"] = revisions
                rows[index] = row
                self._save_articles(rows)
                return attachment
        # rollback orphan file
        try:
            full_path.unlink(missing_ok=True)
        except Exception:
            pass
        return None

    def get_attachment(
        self,
        *,
        article_id: str,
        attachment_id: str,
        current_user: Optional[dict[str, Any]] = None,
    ) -> Optional[dict[str, Any]]:
        article = self.get_article(article_id, current_user=current_user)
        if not article:
            return None

        attachments = self._normalize_article_row(article).get("attachments")
        if not isinstance(attachments, list):
            return None
        for attachment in attachments:
            if str(attachment.get("id") or "") != str(attachment_id or ""):
                continue
            storage_name = str(attachment.get("storage_name") or "").strip()
            # storage_name is a stored file name only — anything else would make
            # the JSON row an arbitrary file-read primitive.
            if not storage_name or Path(storage_name).name != storage_name:
                return None
            path = (self._attachments_root / str(article_id) / storage_name).resolve()
            try:
                path.relative_to(self._attachments_root.resolve())
            except ValueError:
                return None
            if not path.exists() or not path.is_file():
                return None
            expected_digest = str(attachment.get("sha256") or "").strip().lower()
            if not re.fullmatch(r"[0-9a-f]{64}", expected_digest):
                return None
            try:
                expected_size = int(attachment.get("size"))
            except (TypeError, ValueError):
                return None
            if path.stat().st_size != expected_size:
                return None
            actual_digest = _file_sha256(path)
            if actual_digest != expected_digest:
                return None
            result = dict(attachment)
            result["path"] = str(path)
            result["integrity_verified"] = True
            return result
        return None

    def delete_attachment(
        self,
        *,
        article_id: str,
        attachment_id: str,
        actor_username: str,
        current_user: Optional[dict[str, Any]] = None,
    ) -> bool:
        target_article = str(article_id or "").strip()
        target_attachment = str(attachment_id or "").strip()
        if not target_article or not target_attachment:
            return False
        article = self.get_article(target_article, current_user=current_user)
        if not article:
            return False
        if current_user is not None and not can_edit_kb_item(current_user, article):
            raise PermissionError("Article is not available for editing")

        with self._lock:
            rows = self._load_articles()
            for index, row in enumerate(rows):
                if str(row.get("id") or "") != target_article:
                    continue
                attachments = row.get("attachments")
                if not isinstance(attachments, list):
                    return False
                keep = []
                removed = None
                for item in attachments:
                    if str(item.get("id") or "") == target_attachment and removed is None:
                        removed = item
                    else:
                        keep.append(item)
                if removed is None:
                    return False
                row["attachments"] = keep
                if str(row.get("primary_attachment_id") or "").strip() == target_attachment:
                    row["primary_attachment_id"] = keep[0]["id"] if len(keep) == 1 else None
                row["updated_at"] = _utc_now_iso()
                row["updated_by"] = actor_username
                revisions = row.get("revisions")
                if not isinstance(revisions, list):
                    revisions = []
                revisions.append(
                    self._build_revision(
                        action="attachment:remove",
                        version=int(row.get("version") or 1),
                        status=str(row.get("status") or "draft"),
                        changed_by=actor_username,
                        change_note=str(removed.get("file_name") or ""),
                    )
                )
                row["revisions"] = revisions
                rows[index] = row
                self._save_articles(rows)

                storage_name = str(removed.get("storage_name") or "").strip()
                if storage_name and Path(storage_name).name == storage_name:
                    path = (self._attachments_root / target_article / storage_name).resolve()
                    try:
                        path.relative_to(self._attachments_root.resolve())
                    except ValueError:
                        path = None
                    if path is not None:
                        try:
                            path.unlink(missing_ok=True)
                        except Exception:
                            pass
                return True
        return False

    def _load_cards(self) -> list[dict[str, Any]]:
        rows = self.data_manager.load_json(KB_CARDS_FILE, default_content=[])
        if isinstance(rows, list):
            cards = [row for row in rows if isinstance(row, dict)]
            if cards:
                return cards
        # One-time compatibility bootstrap: old article records become card stubs.
        bootstrap_cards: list[dict[str, Any]] = []
        for article in self._load_articles():
            article_id = str(article.get("id") or "").strip()
            if not article_id:
                continue
            summary = str(article.get("summary") or "").strip()
            if not summary:
                summary = str((article.get("content") or {}).get("overview") or "").strip()
            service_key = self._normalize_service_key(article.get("category"))
            bootstrap_cards.append(
                {
                    "id": article_id,
                    "title": str(article.get("title") or "").strip() or "Без названия",
                    "summary_short": summary[:500] if summary else "Краткое описание не заполнено",
                    "service_key": service_key,
                    "external_url": "#",
                    "tags": _normalize_tags(article.get("tags")),
                    "priority": "normal",
                    "status": str(article.get("status") or "draft"),
                    "is_pinned": False,
                    "cover_image_url": "",
                    "gallery": [],
                    "quick_steps": self._normalize_steps((article.get("content") or {}).get("resolution_steps")),
                    "owner_name": str(article.get("owner_name") or "").strip(),
                    "version": int(article.get("version") or 1),
                    "created_at": str(article.get("created_at") or _utc_now_iso()),
                    "updated_at": str(article.get("updated_at") or _utc_now_iso()),
                    "created_by": str(article.get("created_by") or "system"),
                    "updated_by": str(article.get("updated_by") or "system"),
                    "revisions": article.get("revisions") if isinstance(article.get("revisions"), list) else [],
                }
            )
        if bootstrap_cards:
            self._save_cards(bootstrap_cards)
        return bootstrap_cards

    def _save_cards(self, rows: list[dict[str, Any]]) -> None:
        self.data_manager.save_json(KB_CARDS_FILE, rows)

    @staticmethod
    def _normalize_service_key(value: Any) -> str:
        raw = str(value or "").strip().lower()
        if not raw:
            return "other"
        return re.sub(r"[^a-z0-9_\-]+", "-", raw).strip("-") or "other"

    @staticmethod
    def _priority_rank(value: str) -> int:
        normalized = str(value or "").strip().lower()
        if normalized == "critical":
            return 4
        if normalized == "high":
            return 3
        if normalized == "normal":
            return 2
        if normalized == "low":
            return 1
        return 0

    @staticmethod
    def _normalize_steps(value: Any) -> list[str]:
        if not isinstance(value, list):
            return []
        result: list[str] = []
        for item in value:
            text = str(item or "").strip()
            if text:
                result.append(text)
            if len(result) >= 12:
                break
        return result

    @staticmethod
    def _normalize_gallery(value: Any) -> list[dict[str, Any]]:
        if not isinstance(value, list):
            return []
        result: list[dict[str, Any]] = []
        for index, item in enumerate(value):
            if len(result) >= 3:
                break
            if isinstance(item, str):
                url = str(item or "").strip()
                if not url:
                    continue
                result.append(
                    {
                        "id": str(uuid.uuid4()),
                        "url": url,
                        "thumb_url": url,
                        "caption": "",
                        "order": index + 1,
                    }
                )
                continue
            if not isinstance(item, dict):
                continue
            url = str(item.get("url") or "").strip()
            if not url:
                continue
            thumb_url = str(item.get("thumb_url") or "").strip() or url
            caption = str(item.get("caption") or "").strip()
            order = item.get("order")
            try:
                numeric_order = int(order)
            except Exception:
                numeric_order = index + 1
            result.append(
                {
                    "id": str(item.get("id") or str(uuid.uuid4())),
                    "url": url,
                    "thumb_url": thumb_url,
                    "caption": caption[:200],
                    "order": numeric_order,
                }
            )
        result.sort(key=lambda row: int(row.get("order") or 0))
        return result

    def list_services_with_counts(self) -> list[dict[str, Any]]:
        rows = self._load_cards()
        counts: dict[str, dict[str, int]] = {}
        for row in rows:
            key = self._normalize_service_key(row.get("service_key"))
            if key not in counts:
                counts[key] = {"total": 0, "published": 0, "critical": 0}
            counts[key]["total"] += 1
            if str(row.get("status") or "") == "published":
                counts[key]["published"] += 1
            if str(row.get("priority") or "") == "critical":
                counts[key]["critical"] += 1

        result: list[dict[str, Any]] = []
        default_ids = set()
        for item in KB_DEFAULT_SERVICES:
            service_id = self._normalize_service_key(item.get("id"))
            default_ids.add(service_id)
            meta = counts.get(service_id, {"total": 0, "published": 0, "critical": 0})
            result.append(
                {
                    "id": service_id,
                    "title": str(item.get("title") or service_id),
                    "description": str(item.get("description") or ""),
                    "order": int(item.get("order") or 999),
                    "total_cards": int(meta["total"]),
                    "published_cards": int(meta["published"]),
                    "critical_cards": int(meta["critical"]),
                }
            )

        extra_keys = sorted(key for key in counts.keys() if key not in default_ids)
        for index, key in enumerate(extra_keys):
            meta = counts[key]
            result.append(
                {
                    "id": key,
                    "title": key.upper(),
                    "description": "Пользовательская категория",
                    "order": 1200 + index,
                    "total_cards": int(meta["total"]),
                    "published_cards": int(meta["published"]),
                    "critical_cards": int(meta["critical"]),
                }
            )

        result.sort(key=lambda row: (int(row.get("order") or 0), str(row.get("title") or "")))
        return result

    def list_cards(
        self,
        *,
        q: str = "",
        service: str = "",
        tags: Optional[list[str]] = None,
        status: str = "",
        priority: str = "",
        pinned: Optional[bool] = None,
        sort: str = "updated_desc",
        limit: int = 100,
        offset: int = 0,
        current_user: Optional[dict[str, Any]] = None,
    ) -> dict[str, Any]:
        rows = self._load_cards()
        query = str(q or "").strip().lower()
        service_filter = self._normalize_service_key(service) if str(service or "").strip() else ""
        status_filter = str(status or "").strip().lower()
        priority_filter = str(priority or "").strip().lower()
        tag_filters = [str(item or "").strip().lower() for item in (tags or []) if str(item or "").strip()]
        pinned_filter = pinned if isinstance(pinned, bool) else None

        def _match(row: dict[str, Any]) -> bool:
            if service_filter and self._normalize_service_key(row.get("service_key")) != service_filter:
                return False
            if status_filter and str(row.get("status") or "").strip().lower() != status_filter:
                return False
            if priority_filter and str(row.get("priority") or "").strip().lower() != priority_filter:
                return False
            if pinned_filter is not None and bool(row.get("is_pinned")) != pinned_filter:
                return False
            row_tags = [str(tag or "").strip().lower() for tag in row.get("tags") or []]
            if tag_filters and not all(tag in row_tags for tag in tag_filters):
                return False
            return True

        prefiltered = [self._normalize_card_row(row) for row in rows if _match(row)]
        if query:
            filtered = _ranked_filter(
                prefiltered,
                query,
                lambda row: " ".join(
                    [
                        str(row.get("title") or ""),
                        str(row.get("summary_short") or ""),
                        str(row.get("service_key") or ""),
                        " ".join(str(tag or "") for tag in row.get("tags") or []),
                        " ".join(str(step or "") for step in row.get("quick_steps") or []),
                    ]
                ),
            )
        else:
            filtered = prefiltered
        if current_user is not None:
            filtered = [row for row in filtered if can_view_kb_item(current_user, row)]
        sort_key = str(sort or "updated_desc").strip().lower()
        if sort_key == "critical":
            filtered.sort(
                key=lambda row: (
                    self._priority_rank(str(row.get("priority") or "")),
                    str(row.get("updated_at") or ""),
                ),
                reverse=True,
            )
        elif sort_key == "title_asc":
            filtered.sort(key=lambda row: str(row.get("title") or "").lower())
        else:
            filtered.sort(key=lambda row: str(row.get("updated_at") or ""), reverse=True)

        safe_offset = max(0, int(offset or 0))
        safe_limit = max(1, min(500, int(limit or 100)))
        page = filtered[safe_offset:safe_offset + safe_limit]
        return {
            "items": page,
            "total": len(filtered),
            "limit": safe_limit,
            "offset": safe_offset,
        }

    def get_card(self, card_id: str, *, current_user: Optional[dict[str, Any]] = None) -> Optional[dict[str, Any]]:
        target = str(card_id or "").strip()
        if not target:
            return None
        for row in self._load_cards():
            if str(row.get("id") or "").strip() == target:
                normalized = self._normalize_card_row(row)
                if current_user is not None and not can_view_kb_item(current_user, normalized):
                    return None
                return normalized
        return None

    def create_card(
        self,
        *,
        payload: dict[str, Any],
        actor_username: str,
    ) -> dict[str, Any]:
        now = _utc_now_iso()
        card_id = str(uuid.uuid4())
        title = str(payload.get("title") or "").strip()
        summary_short = str(payload.get("summary_short") or "").strip()
        service_key = self._normalize_service_key(payload.get("service_key"))
        external_url = str(payload.get("external_url") or "").strip()
        if not external_url:
            external_url = "#"
        department_id = _normalize_department_id(payload.get("department_id"))
        if department_id and not department_service.get_department(department_id):
            raise ValueError("Department is not available")
        visibility_scope = normalize_visibility_scope(payload.get("visibility_scope"), default=VISIBILITY_GLOBAL)
        if not department_id and visibility_scope in {"department", "department_managers"}:
            visibility_scope = VISIBILITY_GLOBAL

        card = {
            "id": card_id,
            "title": title,
            "summary_short": summary_short,
            "service_key": service_key,
            "external_url": external_url,
            "tags": _normalize_tags(payload.get("tags")),
            "priority": str(payload.get("priority") or "normal").strip().lower() or "normal",
            "status": "draft",
            "is_pinned": bool(payload.get("is_pinned")),
            "cover_image_url": str(payload.get("cover_image_url") or "").strip(),
            "gallery": self._normalize_gallery(payload.get("gallery")),
            "quick_steps": self._normalize_steps(payload.get("quick_steps")),
            "owner_name": str(payload.get("owner_name") or "").strip(),
            "department_id": department_id,
            "visibility_scope": visibility_scope,
            "version": 1,
            "created_at": now,
            "updated_at": now,
            "created_by": actor_username,
            "updated_by": actor_username,
            "revisions": [
                self._build_revision(
                    action="create",
                    version=1,
                    status="draft",
                    changed_by=actor_username,
                    change_note=str(payload.get("change_note") or "").strip(),
                )
            ],
        }

        with self._lock:
            rows = self._load_cards()
            rows.append(card)
            self._save_cards(rows)
        return card

    def update_card(
        self,
        *,
        card_id: str,
        payload: dict[str, Any],
        actor_username: str,
        current_user: Optional[dict[str, Any]] = None,
    ) -> Optional[dict[str, Any]]:
        target = str(card_id or "").strip()
        if not target:
            return None

        with self._lock:
            rows = self._load_cards()
            for index, row in enumerate(rows):
                if str(row.get("id") or "") != target:
                    continue
                normalized_before = self._normalize_card_row(row)
                if current_user is not None and not can_edit_kb_item(current_user, normalized_before):
                    raise PermissionError("Card is not available for editing")

                if "title" in payload and payload.get("title") is not None:
                    row["title"] = str(payload.get("title") or "").strip()
                if "summary_short" in payload and payload.get("summary_short") is not None:
                    row["summary_short"] = str(payload.get("summary_short") or "").strip()
                if "service_key" in payload and payload.get("service_key") is not None:
                    row["service_key"] = self._normalize_service_key(payload.get("service_key"))
                if "external_url" in payload and payload.get("external_url") is not None:
                    row["external_url"] = str(payload.get("external_url") or "").strip()
                if "tags" in payload and payload.get("tags") is not None:
                    row["tags"] = _normalize_tags(payload.get("tags"))
                if "priority" in payload and payload.get("priority") is not None:
                    row["priority"] = str(payload.get("priority") or "normal").strip().lower()
                if "is_pinned" in payload and payload.get("is_pinned") is not None:
                    row["is_pinned"] = bool(payload.get("is_pinned"))
                if "cover_image_url" in payload and payload.get("cover_image_url") is not None:
                    row["cover_image_url"] = str(payload.get("cover_image_url") or "").strip()
                if "gallery" in payload and payload.get("gallery") is not None:
                    row["gallery"] = self._normalize_gallery(payload.get("gallery"))
                if "quick_steps" in payload and payload.get("quick_steps") is not None:
                    row["quick_steps"] = self._normalize_steps(payload.get("quick_steps"))
                if "owner_name" in payload and payload.get("owner_name") is not None:
                    row["owner_name"] = str(payload.get("owner_name") or "").strip()
                if "department_id" in payload:
                    department_id = _normalize_department_id(payload.get("department_id"))
                    if department_id and not department_service.get_department(department_id):
                        raise ValueError("Department is not available")
                    row["department_id"] = department_id
                if "visibility_scope" in payload and payload.get("visibility_scope") is not None:
                    scope = normalize_visibility_scope(payload.get("visibility_scope"), default=VISIBILITY_GLOBAL)
                    if not _normalize_department_id(row.get("department_id")) and scope in {"department", "department_managers"}:
                        scope = VISIBILITY_GLOBAL
                    row["visibility_scope"] = scope

                row["updated_at"] = _utc_now_iso()
                row["updated_by"] = actor_username
                revisions = row.get("revisions")
                if not isinstance(revisions, list):
                    revisions = []
                revisions.append(
                    self._build_revision(
                        action="edit",
                        version=int(row.get("version") or 1),
                        status=str(row.get("status") or "draft"),
                        changed_by=actor_username,
                        change_note=str(payload.get("change_note") or "").strip(),
                    )
                )
                row["revisions"] = revisions
                rows[index] = row
                self._save_cards(rows)
                return self._normalize_card_row(row)
        return None

    def set_card_status(
        self,
        *,
        card_id: str,
        status: str,
        actor_username: str,
        change_note: str = "",
        current_user: Optional[dict[str, Any]] = None,
    ) -> Optional[dict[str, Any]]:
        target = str(card_id or "").strip()
        next_status = str(status or "").strip().lower()
        if not target or next_status not in {"draft", "published", "archived"}:
            return None

        with self._lock:
            rows = self._load_cards()
            for index, row in enumerate(rows):
                if str(row.get("id") or "") != target:
                    continue
                normalized_before = self._normalize_card_row(row)
                if current_user is not None and not can_publish_kb_item(current_user, normalized_before):
                    raise PermissionError("Card status is not available for current user")

                current_status = str(row.get("status") or "draft").lower()
                if current_status == "published" and next_status == "published":
                    row["version"] = int(row.get("version") or 1) + 1
                elif current_status != "published" and next_status == "published":
                    row["version"] = max(1, int(row.get("version") or 1))
                row["status"] = next_status
                row["updated_at"] = _utc_now_iso()
                row["updated_by"] = actor_username

                revisions = row.get("revisions")
                if not isinstance(revisions, list):
                    revisions = []
                revisions.append(
                    self._build_revision(
                        action=f"status:{next_status}",
                        version=int(row.get("version") or 1),
                        status=next_status,
                        changed_by=actor_username,
                        change_note=str(change_note or "").strip(),
                    )
                )
                row["revisions"] = revisions
                rows[index] = row
                self._save_cards(rows)
                return self._normalize_card_row(row)
        return None


kb_service = KnowledgeBaseService()
