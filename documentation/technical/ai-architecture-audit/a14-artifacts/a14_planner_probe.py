"""Production-like synthetic planner probe for A14 trigram/exact identifier stages.

Uses only a unique disposable local PostgreSQL schema. No production data.
"""
from __future__ import annotations

import json
import os
import re
import sys
import time
import uuid
from pathlib import Path
from urllib.parse import urlparse

import sqlalchemy as sa
from sqlalchemy.orm import Session

ROOT = Path(__file__).resolve().parents[4]
WEB = ROOT / "WEB-itinvent"
sys.path.insert(0, str(WEB))
os.environ.setdefault("APP_ENV", "development")
os.environ.setdefault("JWT_SECRET_KEY", "a14-planner-probe-not-production")

from backend.ai_chat import retrieval_interface as ri
from backend.appdb.models import AppAiKbChunk, AppAiKbDocument, AppBase

ROW_COUNT = int(os.getenv("A14_PLANNER_ROWS", "50000"))
URL = os.getenv("AI_RUN_TEST_DATABASE_URL", "").strip()
if not URL.startswith(("postgresql://", "postgresql+")):
    raise SystemExit("AI_RUN_TEST_DATABASE_URL is required")
if urlparse(URL).hostname not in {"127.0.0.1", "localhost"}:
    raise SystemExit("refusing non-local PostgreSQL host")

SCHEMA = "a14plantest" + uuid.uuid4().hex[:10]
USER = {"id": 2, "username": "bench", "role": "viewer", "permissions": []}


def metadata(article_id: str) -> str:
    return json.dumps({
        "article_id": article_id,
        "category": "network",
        "article_type": "runbook",
        "visibility_scope": "global",
        "owner_user_id": 1,
        "created_by": "admin",
        "department_id": "",
        "summary": "",
        "tags": [],
    }, ensure_ascii=False)


def main() -> int:
    engine = sa.create_engine(URL, pool_pre_ping=True).execution_options(
        schema_translate_map={"app": SCHEMA, "system": SCHEMA, "chat": SCHEMA}
    )
    with engine.begin() as conn:
        conn.execute(sa.text(f'CREATE SCHEMA IF NOT EXISTS "{SCHEMA}"'))
        conn.execute(sa.text("CREATE EXTENSION IF NOT EXISTS pg_trgm"))
    AppBase.metadata.create_all(engine, tables=[AppAiKbDocument.__table__, AppAiKbChunk.__table__])
    with engine.begin() as conn:
        conn.execute(sa.text(
            f'ALTER TABLE "{SCHEMA}".ai_kb_chunks ADD COLUMN IF NOT EXISTS search_vector tsvector '
            "GENERATED ALWAYS AS (setweight(to_tsvector('russian', title), 'A') || setweight(to_tsvector('russian', content), 'D')) STORED"
        ))
        conn.execute(sa.text(
            f'CREATE INDEX IF NOT EXISTS ix_plan_fts ON "{SCHEMA}".ai_kb_chunks '
            "USING GIN (search_vector)"
        ))
        conn.execute(sa.text(
            f'CREATE INDEX IF NOT EXISTS ix_plan_trgm ON "{SCHEMA}".ai_kb_chunks '
            "USING GIN (lower(title || ' ' || content) gin_trgm_ops)"
        ))

    topics = [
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
    started = time.perf_counter()
    with Session(engine) as session:
        for offset in range(0, ROW_COUNT, 1000):
            docs = []
            chunks = []
            for index in range(offset, min(offset + 1000, ROW_COUNT)):
                article_id = f"article-{index:06d}"
                if index == 0:
                    title, body = "Wi-Fi офис", "Подключение к корпоративной сети wifi в офисе."
                elif index == 1:
                    title, body = "Переезд оборудования", "Перенос устройства ИНВ-88123 между кабинетами."
                else:
                    topic, text = topics[index % len(topics)]
                    title = f"{topic} {index:06d}"
                    body = f"{text} Внутренняя инструкция номер {index:06d} для корпоративной работы."
                docs.append({
                    "id": f"doc-{article_id}",
                    "kb_article_id": article_id,
                    "title": title,
                    "status": "published",
                    "content_hash": "probe",
                    "payload_json": "{}",
                })
                chunks.append({
                    "id": f"chunk-{article_id}",
                    "document_id": f"doc-{article_id}",
                    "kb_article_id": article_id,
                    "chunk_index": 0,
                    "title": title,
                    "content": body,
                    "metadata_json": metadata(article_id),
                })
            session.execute(sa.insert(AppAiKbDocument), docs)
            session.execute(sa.insert(AppAiKbChunk), chunks)
            session.commit()
    with engine.begin() as conn:
        conn.execute(sa.text(f'ANALYZE "{SCHEMA}".ai_kb_chunks'))
        conn.execute(sa.text(f'ANALYZE "{SCHEMA}".ai_kb_documents'))
    print(json.dumps({"schema": SCHEMA, "rows": ROW_COUNT, "seed_seconds": round(time.perf_counter() - started, 3)}))

    adapter = ri.PostgresFtsAiKbRetrievalAdapter(object())
    with Session(engine) as session:
        tokens = ri._meaningful_fts_tokens(session, ri._fallback_tokens("падключение"))
        variants = []
        for label, query, mode, token_list in [
            ("exact_current", "ИНВ-88123", "exact_identifiers", tokens),
            ("trgm_current", "падключение", "trgm", tokens),
        ]:
            stmt = adapter._build_postgres_fts_statement(
                query=query,
                limit=3,
                current_user=USER,
                mode=mode,
                tokens=token_list,
                member_department_ids=[],
                manager_department_ids=[],
                exact_identifier_tokens=ri._exact_identifier_tokens(query),
            )
            sql = str(stmt.compile(compile_kwargs={"literal_binds": True}))
            sql = sql.replace("app.ai_kb_chunks", f'"{SCHEMA}".ai_kb_chunks')
            sql = sql.replace("app.ai_kb_documents", f'"{SCHEMA}".ai_kb_documents')
            sql = sql.replace("%>", "%%>")
            rows = session.connection().exec_driver_sql("EXPLAIN (ANALYZE, BUFFERS) " + sql).fetchall()
            lines = [str(row[0]) for row in rows]
            text = "\n".join(lines)
            execution = re.search(r"Execution Time: ([0-9.]+) ms", text)
            variants.append({
                "variant": label,
                "uses_fts_index": "ix_plan_fts" in text,
                "uses_trgm_index": "ix_plan_trgm" in text,
                "has_seq_scan": "Seq Scan" in text,
                "execution_time_ms": float(execution.group(1)) if execution else None,
                "plan": lines,
            })

        # Exact identifier candidate: use escaped LIKE containment as a trigram-indexable
        # prefilter, then keep the precise regex boundary check as a recheck.
        exact_stmt = adapter._build_postgres_fts_statement(
            query="ИНВ-88123",
            limit=3,
            current_user=USER,
            mode="exact_identifiers",
            tokens=tokens,
            member_department_ids=[],
            manager_department_ids=[],
            exact_identifier_tokens=ri._exact_identifier_tokens("ИНВ-88123"),
        )
        exact_sql = str(exact_stmt.compile(compile_kwargs={"literal_binds": True}))
        exact_sql = exact_sql.replace("app.ai_kb_chunks", f'"{SCHEMA}".ai_kb_chunks')
        exact_sql = exact_sql.replace("app.ai_kb_documents", f'"{SCHEMA}".ai_kb_documents')
        marker = "WHERE "
        pos = exact_sql.index(marker) + len(marker)
        like_clause = "lower(\"{schema}\".ai_kb_chunks.title || ' ' || \"{schema}\".ai_kb_chunks.content) LIKE '%%инв-88123%%' AND ".format(schema=SCHEMA)
        exact_like_sql = exact_sql[:pos] + like_clause + exact_sql[pos:]
        rows = session.connection().exec_driver_sql("EXPLAIN (ANALYZE, BUFFERS) " + exact_like_sql).fetchall()
        lines = [str(row[0]) for row in rows]
        text = "\n".join(lines)
        execution = re.search(r"Execution Time: ([0-9.]+) ms", text)
        variants.append({
            "variant": "exact_like_prefilter",
            "uses_fts_index": "ix_plan_fts" in text,
            "uses_trgm_index": "ix_plan_trgm" in text,
            "has_seq_scan": "Seq Scan" in text,
            "execution_time_ms": float(execution.group(1)) if execution else None,
            "plan": lines,
        })

    output = {"schema": SCHEMA, "rows": ROW_COUNT, "variants": variants}
    out_path = Path(__file__).with_name("a14_planner_probe_result.json")
    out_path.write_text(json.dumps(output, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({
        "schema": SCHEMA,
        "rows": ROW_COUNT,
        "summary": [{k: v for k, v in item.items() if k != "plan"} for item in variants],
        "result": str(out_path),
    }, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
