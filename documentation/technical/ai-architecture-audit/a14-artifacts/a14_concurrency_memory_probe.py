"""Concurrency and memory probe for the A14 retrieval prototype.

Uses a unique disposable local PostgreSQL database and synthetic KB articles only.
No production data, production service, or paid provider call is used.
"""
from __future__ import annotations

import gc
import json
import os
import statistics
import sys
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import urlparse, urlunparse

import psycopg

ROOT = Path(__file__).resolve().parents[4]
BASE_URL = str(os.getenv("AI_RUN_TEST_DATABASE_URL") or "").strip()
if not BASE_URL.startswith(("postgresql://", "postgresql+")):
    raise SystemExit("AI_RUN_TEST_DATABASE_URL is required")
if urlparse(BASE_URL).hostname not in {"127.0.0.1", "localhost"}:
    raise SystemExit("refusing non-local PostgreSQL host")

DB_NAME = "a14load" + uuid.uuid4().hex[:10]
ADMIN_URL = BASE_URL.replace("postgresql+psycopg://", "postgresql://", 1)
parsed = urlparse(ADMIN_URL)
APP_URL = urlunparse(parsed._replace(path="/" + DB_NAME, query="", fragment="")).replace(
    "postgresql://", "postgresql+psycopg://", 1
)

os.environ["APP_ENV"] = "development"
os.environ["APP_SCHEMA_DEV_AUTO_CREATE"] = "1"
os.environ["SKIP_PG_SCHEMA_DOCS"] = "1"
os.environ["JWT_SECRET_KEY"] = "a14-load-probe-not-production"
os.environ["APP_DATABASE_URL"] = APP_URL
os.environ["AI_KB_PG_HYBRID_FTS_ENABLED"] = "1"
os.environ.setdefault("APP_DB_POOL_SIZE", "10")
os.environ.setdefault("APP_DB_MAX_OVERFLOW", "10")


def admin_execute(sql: str) -> None:
    with psycopg.connect(ADMIN_URL, autocommit=True) as conn:
        conn.execute(sql)


# Backend service singletons initialize the app schema during module import, so
# the disposable database must exist before any backend module is imported.
admin_execute(f'CREATE DATABASE "{DB_NAME}"')

WEB = ROOT / "WEB-itinvent"
sys.path.insert(0, str(WEB))

import psutil
import sqlalchemy as sa
from sqlalchemy.orm import Session

from backend.ai_chat import retrieval as retrieval_module
from backend.ai_chat import retrieval_interface as retrieval_interface_module
from backend.appdb.db import get_app_engine
from backend.appdb.models import AppAiKbChunk, AppAiKbDocument
from backend.json_db.manager import JSONDataManager
from backend.services.kb_service import KnowledgeBaseService

ARTICLE_COUNT = int(os.getenv("A14_LOAD_ARTICLES", "5000"))
CONTENT_CHARS = int(os.getenv("A14_LOAD_CONTENT_CHARS", "6000"))
OPERATIONS = int(os.getenv("A14_LOAD_OPERATIONS", "96"))
CONCURRENCY_LEVELS = [int(item) for item in os.getenv("A14_LOAD_CONCURRENCY", "1,4,8").split(",") if item.strip()]
USER = {"id": 2, "username": "bench-viewer", "role": "viewer", "permissions": []}

TOPICS = [
    ("Чистка компьютера", "Плановая чистка системного блока и проверка температур компонентов."),
    ("Замена картриджа", "Порядок замены картриджа в принтере и контроль качества печати."),
    ("Почтовый профиль", "Настройка почтового профиля сотрудника после переезда рабочего места."),
    ("Видеоконференция", "Проверка камеры микрофона и динамиков перед совещанием."),
    ("Резервная копия", "Проверка расписания резервного копирования файлового сервера."),
    ("Учетная запись", "Разблокировка учетной записи после нескольких ошибок ввода пароля."),
    ("Сетевой диск", "Настройка сетевого диска отдела и проверка прав доступа."),
    ("Мониторинг", "Реакция на предупреждение мониторинга и эскалация ответственному."),
    ("Рабочее место", "Подготовка рабочего места нового сотрудника в офисе."),
    ("Антивирус", "Проверка состояния антивирусной защиты и обновления баз."),
]


def percentile(values: list[float], fraction: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    return ordered[min(len(ordered) - 1, max(0, int(round((len(ordered) - 1) * fraction))))]


def summarize(latencies: list[float], wall_sec: float, operations: int) -> dict[str, float | int]:
    return {
        "operations": operations,
        "wall_sec": round(wall_sec, 3),
        "throughput_ops_sec": round(operations / wall_sec, 3) if wall_sec else 0,
        "avg_ms": round(statistics.fmean(latencies), 3) if latencies else 0,
        "p50_ms": round(statistics.median(latencies), 3) if latencies else 0,
        "p95_ms": round(percentile(latencies, 0.95), 3),
        "max_ms": round(max(latencies), 3) if latencies else 0,
    }


def make_articles(count: int, content_chars: int) -> list[dict]:
    rows = []
    for index in range(count):
        article_id = f"kb-{index:05d}"
        if index == 0:
            title = "Wi-Fi офис"
            base = "Подключение к корпоративной сети wifi в офисе. Точная инструкция для типовой диагностики."
        elif index == 1:
            title = "Переезд оборудования"
            base = "Перенос устройства ИНВ-88123 между кабинетами с отметкой ответственного."
        elif index == 2:
            title = "Редкий инцидент a14rarebeacon"
            base = "Диагностика a14rarebeacon для редкого сетевого инцидента в филиале."
        else:
            topic, base = TOPICS[index % len(TOPICS)]
            title = f"{topic} {index:05d}"
        repeatable = (base + f" Внутренний номер инструкции {index:05d}. ")
        body = (repeatable * ((content_chars // len(repeatable)) + 1))[:content_chars]
        visibility_scope = "global"
        owner_user_id = 1
        department_id = ""
        if index % 20 == 18:
            visibility_scope = "department"
            department_id = "dept-inaccessible"
        elif index % 20 == 19:
            visibility_scope = "private"
            owner_user_id = 999
        rows.append({
            "id": article_id,
            "title": title,
            "summary": base,
            "category": "support" if index % 3 else "network",
            "article_type": "runbook",
            "status": "published",
            "visibility_scope": visibility_scope,
            "owner_user_id": owner_user_id,
            "created_by": "admin",
            "department_id": department_id,
            "tags": ["support", "network", "workspace"],
            "content": {
                "overview": body,
                "symptoms": "Пользователь сообщает о типовой проблеме доступа, печати или сети.",
                "checks": ["Проверить сеть", "Проверить права", "Проверить журнал"],
                "resolution_steps": ["Выполнить диагностику", "Применить типовое решение"],
                "faq": [{"question": "Когда эскалировать?", "answer": "После базовых проверок."}],
            },
            "attachments": [],
            "primary_attachment_id": None,
            "created_at": "2026-01-01T00:00:00Z",
            "updated_at": "2026-01-01T00:00:00Z",
        })
    return rows


def query_for_operation(index: int) -> str:
    bucket = index % 10
    if bucket in {0, 1, 2, 3, 4}:
        return "как настроить сетевой диск и проверить права доступа"
    if bucket in {5, 6}:
        return "a14rarebeacon"
    if bucket == 7:
        return "падключение"
    if bucket == 8:
        return "ИНВ-88123"
    return "zxqwnoitak"


def main() -> int:
    started_total = time.perf_counter()
    result = {
        "database": DB_NAME,
        "articles": ARTICLE_COUNT,
        "content_chars_per_article": CONTENT_CHARS,
        "operations_per_level": OPERATIONS,
        "concurrency_levels": CONCURRENCY_LEVELS,
        "pool_defaults": {"pool_size": 10, "max_overflow": 10},
        "limits": [
            "synthetic skewed corpus, not production data",
            "single local PostgreSQL instance",
            "RSS memory delta includes allocator retention and is an upper-bound operational signal",
            "threaded single-process probe; multi-worker contention is not measured",
        ],
    }
    engine = None
    try:
        data_dir = ROOT / ".codex_tmp" / "a14-load-data"
        manager = JSONDataManager(data_dir=data_dir, database_url=APP_URL)
        service = KnowledgeBaseService(data_manager=manager)
        retrieval_module.kb_service = service

        seed_started = time.perf_counter()
        articles = make_articles(ARTICLE_COUNT, CONTENT_CHARS)
        if not manager.save_json("kb_articles.json", articles):
            raise RuntimeError("failed to seed synthetic KB articles")
        result["json_seed_sec"] = round(time.perf_counter() - seed_started, 3)

        sync_started = time.perf_counter()
        fallback = retrieval_module.AiKbRetrievalService()
        fallback.sync_index()
        result["index_sync_sec"] = round(time.perf_counter() - sync_started, 3)

        engine = get_app_engine(APP_URL)
        with engine.begin() as conn:
            conn.execute(sa.text("CREATE EXTENSION IF NOT EXISTS pg_trgm"))
            conn.execute(sa.text(
                "ALTER TABLE app.ai_kb_chunks ADD COLUMN IF NOT EXISTS search_vector tsvector "
                "GENERATED ALWAYS AS (setweight(to_tsvector('russian', title), 'A') || setweight(to_tsvector('russian', content), 'D')) STORED"
            ))
            conn.execute(sa.text(
                "CREATE INDEX IF NOT EXISTS ix_app_ai_kb_chunks_search_vector_fts "
                "ON app.ai_kb_chunks USING GIN (search_vector)"
            ))
            conn.execute(sa.text(
                "CREATE INDEX IF NOT EXISTS ix_app_ai_kb_chunks_trgm_lower "
                "ON app.ai_kb_chunks USING GIN (lower(title || ' ' || content) gin_trgm_ops)"
            ))
            conn.execute(sa.text("ANALYZE app.ai_kb_chunks"))
            conn.execute(sa.text("ANALYZE app.ai_kb_documents"))
            counts = conn.execute(sa.text(
                "SELECT (SELECT count(*) FROM app.ai_kb_documents), "
                "(SELECT count(*) FROM app.ai_kb_chunks), "
                "pg_total_relation_size('app.ai_kb_chunks'), "
                "pg_total_relation_size('app.ai_kb_documents')"
            )).one()
        result["index_rows"] = {
            "documents": int(counts[0]),
            "chunks": int(counts[1]),
            "chunks_total_bytes": int(counts[2]),
            "documents_total_bytes": int(counts[3]),
        }

        process = psutil.Process()
        service._invalidate_articles_cache()
        gc.collect()
        rss_before = process.memory_info().rss
        warm_started = time.perf_counter()
        warm = service.get_articles_by_ids(["kb-00000", "kb-00001", "kb-00002"], current_user=USER)
        warm_ms = (time.perf_counter() - warm_started) * 1000.0
        gc.collect()
        rss_after = process.memory_info().rss
        if len(warm) != 3:
            raise RuntimeError("authoritative warm lookup did not resolve target articles")
        result["memory"] = {
            "rss_before_bytes": rss_before,
            "rss_after_warm_bytes": rss_after,
            "rss_delta_bytes": rss_after - rss_before,
            "rss_delta_mib": round((rss_after - rss_before) / 1024 / 1024, 3),
            "cold_warm_lookup_ms": round(warm_ms, 3),
        }

        adapter = retrieval_interface_module.PostgresFtsAiKbRetrievalAdapter(fallback)
        # Prime cache/pool/query paths before measuring.
        adapter.retrieve(query="a14rarebeacon", limit=3, current_user=USER)
        measurements = []
        for level in CONCURRENCY_LEVELS:
            def one_operation(operation_index: int):
                query = query_for_operation(operation_index)
                started = time.perf_counter()
                rows = adapter.retrieve(query=query, limit=3, current_user=USER)
                elapsed_ms = (time.perf_counter() - started) * 1000.0
                return {
                    "query": query,
                    "elapsed_ms": elapsed_ms,
                    "rows": len(rows),
                    "stage": str((rows[0] or {}).get("match_stage") or "no_rows") if rows else "no_rows",
                }

            level_started = time.perf_counter()
            with ThreadPoolExecutor(max_workers=level) as pool:
                outcomes = list(pool.map(one_operation, range(OPERATIONS)))
            wall_sec = time.perf_counter() - level_started
            latencies = [float(item["elapsed_ms"]) for item in outcomes]
            row = summarize(latencies, wall_sec, OPERATIONS)
            row["concurrency"] = level
            row["zero_result_operations"] = sum(1 for item in outcomes if int(item["rows"]) == 0)
            row["stage_counts"] = {
                stage: sum(1 for item in outcomes if item["stage"] == stage)
                for stage in sorted({str(item["stage"]) for item in outcomes})
            }
            row["query_stats"] = {}
            for query in sorted({str(item["query"]) for item in outcomes}):
                query_items = [item for item in outcomes if item["query"] == query]
                query_latencies = [float(item["elapsed_ms"]) for item in query_items]
                row["query_stats"][query] = {
                    "count": len(query_items),
                    "avg_ms": round(statistics.fmean(query_latencies), 3),
                    "p95_ms": round(percentile(query_latencies, 0.95), 3),
                    "max_ms": round(max(query_latencies), 3),
                    "stage_counts": {
                        stage: sum(1 for item in query_items if item["stage"] == stage)
                        for stage in sorted({str(item["stage"]) for item in query_items})
                    },
                }
            measurements.append(row)
        result["retrieval_concurrency"] = measurements
        result["total_elapsed_sec"] = round(time.perf_counter() - started_total, 3)
    finally:
        try:
            if engine is not None:
                engine.dispose()
        except Exception:
            pass
        keep_db = str(os.getenv("A14_LOAD_KEEP_DB") or "").strip() == "1"
        if keep_db:
            result["kept_database"] = DB_NAME
        else:
            try:
                admin_execute(f'DROP DATABASE IF EXISTS "{DB_NAME}"')
            except Exception as exc:
                result["cleanup_warning"] = type(exc).__name__

    out = Path(__file__).with_name(str(os.getenv("A14_LOAD_OUTPUT") or "a14_concurrency_memory_probe_result.json"))
    out.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
