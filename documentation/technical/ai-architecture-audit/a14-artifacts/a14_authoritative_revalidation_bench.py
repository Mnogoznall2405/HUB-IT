"""Measure production-shaped KB authoritative revalidation cost on local PostgreSQL.

Uses a unique disposable local database and synthetic KB articles only. No production data.
"""
from __future__ import annotations

import gc
import json
import os
import statistics
import sys
import time
import uuid
from pathlib import Path
from urllib.parse import urlparse, urlunparse

import psycopg
import psutil

ROOT = Path(__file__).resolve().parents[4]
WEB = ROOT / "WEB-itinvent"
sys.path.insert(0, str(WEB))
os.environ.setdefault("APP_ENV", "development")
os.environ.setdefault("APP_SCHEMA_DEV_AUTO_CREATE", "1")
os.environ.setdefault("JWT_SECRET_KEY", "a14-kb-cost-bench-not-production")
os.environ.setdefault("SKIP_PG_SCHEMA_DOCS", "1")

from backend.appdb.db import get_app_engine
from backend.json_db.manager import JSONDataManager
from backend.services.kb_service import KnowledgeBaseService

URL = os.getenv("AI_RUN_TEST_DATABASE_URL", "").strip()
if not URL.startswith(("postgresql://", "postgresql+")):
    raise SystemExit("AI_RUN_TEST_DATABASE_URL is required")
if urlparse(URL).hostname not in {"127.0.0.1", "localhost"}:
    raise SystemExit("refusing non-local PostgreSQL host")

DB_NAME = "a14kbcost" + uuid.uuid4().hex[:10]
ADMIN_URL = URL.replace("postgresql+psycopg://", "postgresql://", 1)
USER = {"id": 1, "username": "admin", "role": "admin", "permissions": []}
COUNTS = [100, 1000, 5000]
BATCH_SIZES = [1, 5, 10]
REPEATS = 30
WARMUP = 5


def database_url(name: str) -> str:
    parsed = urlparse(ADMIN_URL)
    return urlunparse(parsed._replace(path="/" + name, query="", fragment="")).replace(
        "postgresql://", "postgresql+psycopg://", 1
    )


def admin_execute(sql: str) -> None:
    with psycopg.connect(ADMIN_URL, autocommit=True) as conn:
        conn.execute(sql)


def make_articles(count: int) -> list[dict]:
    rows = []
    for index in range(count):
        rows.append({
            "id": f"kb-{index:05d}",
            "title": f"Инструкция по эксплуатации рабочего места {index}",
            "summary": "Порядок проверки сети, учётной записи, печати и типовых обращений.",
            "category": "support",
            "article_type": "runbook",
            "status": "published",
            "visibility_scope": "global",
            "owner_user_id": 1,
            "created_by": "admin",
            "department_id": "",
            "tags": ["support", "network", "workspace"],
            "content": {
                "overview": "Синтетическая инструкция для измерения стоимости авторитетной проверки KB. " * 3,
                "symptoms": "Пользователь сообщает о типовой проблеме доступа или печати.",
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


def rss_bytes() -> int:
    return int(psutil.Process().memory_info().rss)


def measure(fn, *, repeats: int = REPEATS, warmup: int = WARMUP) -> dict:
    for _ in range(warmup):
        fn()
    samples = []
    for _ in range(repeats):
        started = time.perf_counter()
        fn()
        samples.append((time.perf_counter() - started) * 1000.0)
    ordered = sorted(samples)
    return {
        "avg_ms": round(statistics.fmean(samples), 3),
        "p50_ms": round(ordered[len(ordered) // 2], 3),
        "p95_ms": round(ordered[min(len(ordered) - 1, int(len(ordered) * 0.95))], 3),
        "max_ms": round(max(samples), 3),
        "repeats": repeats,
    }


def main() -> int:
    result = {
        "database": DB_NAME,
        "counts": COUNTS,
        "batch_sizes": BATCH_SIZES,
        "repeats": REPEATS,
        "warmup": WARMUP,
        "measurements": [],
        "limits": [
            "synthetic articles only",
            "local isolated PostgreSQL",
            "no concurrency",
            "cache-warm repeated batch measurements; cold batch measurements are single-shot",
        ],
    }
    admin_execute(f'CREATE DATABASE "{DB_NAME}"')
    app_url = database_url(DB_NAME)
    try:
        manager = JSONDataManager(data_dir=ROOT / ".codex_tmp" / "a14-kb-cost-data", database_url=app_url)
        service = KnowledgeBaseService(data_manager=manager)
        for count in COUNTS:
            articles = make_articles(count)
            manager.save_json("kb_articles.json", articles)
            row = {"article_count": count}
            row["serialized_bytes"] = len(json.dumps(articles, ensure_ascii=False).encode("utf-8"))
            row["load_json_ms"] = measure(lambda: manager.load_json("kb_articles.json", default_content=[]))
            row["version_probe_ms"] = measure(lambda: manager.get_document_version("kb_articles.json"))
            for batch_size in BATCH_SIZES:
                ids = [f"kb-{index:05d}" for index in range(count - batch_size, count)]
                def run_batch(targets=list(ids)):
                    found = service.get_articles_by_ids(targets, current_user=USER)
                    if len(found) != len(targets):
                        raise RuntimeError("authoritative benchmark did not resolve all target articles")

                service._invalidate_articles_cache()
                gc.collect()
                rss_before = rss_bytes()
                cold_started = time.perf_counter()
                run_batch()
                row[f"batch_{batch_size}_cold_ms"] = round((time.perf_counter() - cold_started) * 1000.0, 3)
                gc.collect()
                row[f"batch_{batch_size}_cold_rss_delta_bytes"] = rss_bytes() - rss_before
                row[f"batch_{batch_size}_ms"] = measure(run_batch)
            first_id = f"kb-{count - 1:05d}"
            articles[0]["summary"] += f" external-write-{count}"
            manager.save_json("kb_articles.json", articles)
            gc.collect()
            rss_before = rss_bytes()
            started = time.perf_counter()
            service.get_articles_by_ids([first_id], current_user=USER)
            row["post_write_cold_ms"] = round((time.perf_counter() - started) * 1000.0, 3)
            gc.collect()
            row["post_write_cold_rss_delta_bytes"] = rss_bytes() - rss_before
            result["measurements"].append(row)
    finally:
        try:
            get_app_engine(app_url).dispose()
        except Exception:
            pass
        try:
            admin_execute(f'DROP DATABASE IF EXISTS "{DB_NAME}"')
        except Exception as exc:
            result["cleanup_warning"] = type(exc).__name__

    out = Path(__file__).with_name("a14_authoritative_revalidation_bench_result.json")
    out.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
