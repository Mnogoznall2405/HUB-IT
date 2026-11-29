"""Cost decomposition probe for residual A14 retrieval latency.

Uses a unique disposable local PostgreSQL schema with long synthetic KB chunks.
No production data, production service, or paid provider call is used.
"""
from __future__ import annotations

import json
import os
import re
import statistics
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
os.environ.setdefault("JWT_SECRET_KEY", "a14-trgm-probe-not-production")

from backend.ai_chat import retrieval_interface as ri
from backend.appdb.models import AppAiKbChunk, AppAiKbDocument, AppBase

URL = os.getenv("AI_RUN_TEST_DATABASE_URL", "").strip()
if not URL.startswith(("postgresql://", "postgresql+")):
    raise SystemExit("AI_RUN_TEST_DATABASE_URL is required")
if urlparse(URL).hostname not in {"127.0.0.1", "localhost"}:
    raise SystemExit("refusing non-local PostgreSQL host")

SCHEMA = "a14trgmtest" + uuid.uuid4().hex[:10]
DOC_COUNT = int(os.getenv("A14_TRGM_DOCS", "5000"))
CHUNKS_PER_DOC = int(os.getenv("A14_TRGM_CHUNKS_PER_DOC", "7"))
REPEATS = int(os.getenv("A14_TRGM_REPEATS", "5"))
QUERY = "падключение"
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
    ordered = sorted(values)
    return ordered[min(len(ordered) - 1, max(0, int(round((len(ordered) - 1) * fraction))))]


def metadata(doc_index: int, article_id: str) -> str:
    visibility = "global"
    owner = 1
    department = ""
    if doc_index % 20 == 18:
        visibility = "department"
        department = "dept-inaccessible"
    elif doc_index % 20 == 19:
        visibility = "private"
        owner = 999
    return json.dumps({
        "article_id": article_id,
        "category": "network" if doc_index % 3 == 0 else "support",
        "article_type": "runbook",
        "visibility_scope": visibility,
        "owner_user_id": owner,
        "created_by": "admin",
        "department_id": department,
        "summary": "",
        "tags": ["support", "network"],
    }, ensure_ascii=False)


def long_body(doc_index: int, chunk_index: int) -> str:
    if doc_index == 0:
        base = "Подключение к корпоративной сети wifi в офисе. Точная инструкция для типовой диагностики."
    else:
        _title, base = TOPICS[doc_index % len(TOPICS)]
    repeatable = base + f" Внутренний номер инструкции {doc_index:05d}-{chunk_index}. "
    filler = "Проверить сеть. Проверить права. Проверить журнал. Пользователь сообщает о типовой проблеме доступа. Проверяются сервер, клиент, учетная запись и типовые ошибки. "
    return (repeatable * 10 + filler * 2)[:1050]


def explain_lines(session: Session, sql: str) -> list[str]:
    rows = session.connection().exec_driver_sql("EXPLAIN (ANALYZE, BUFFERS) " + sql).fetchall()
    return [str(row[0]) for row in rows]


def measure(session: Session, label: str, sql: str) -> dict:
    def once() -> tuple[float, int]:
        started = time.perf_counter()
        rows = session.connection().exec_driver_sql(sql).fetchall()
        return (time.perf_counter() - started) * 1000.0, len(rows)

    once()
    samples = []
    row_count = 0
    for _ in range(REPEATS):
        elapsed, row_count = once()
        samples.append(elapsed)
    plan = explain_lines(session, sql)
    plan_text = "\n".join(plan)
    execution = re.search(r"Execution Time: ([0-9.]+) ms", plan_text)
    return {
        "label": label,
        "row_count": row_count,
        "avg_ms": round(statistics.fmean(samples), 3),
        "p95_ms": round(percentile(samples, 0.95), 3),
        "max_ms": round(max(samples), 3),
        "explain_execution_ms": float(execution.group(1)) if execution else None,
        "uses_trgm_index": "ix_tail_trgm" in plan_text,
        "has_seq_scan_chunks": "Seq Scan on ai_kb_chunks" in plan_text,
        "plan_head": plan[:16],
    }


def main() -> int:
    started_total = time.perf_counter()
    engine = sa.create_engine(URL, pool_pre_ping=True).execution_options(
        schema_translate_map={"app": SCHEMA, "system": SCHEMA, "chat": SCHEMA}
    )
    result = {
        "schema": SCHEMA,
        "docs": DOC_COUNT,
        "chunks_per_doc": CHUNKS_PER_DOC,
        "query": QUERY,
        "repeats": REPEATS,
        "hypotheses": [
            "planner does not use the trigram GIN for the runtime shape",
            "trigram operator selectivity is poor on long repetitive chunks",
            "word_similarity scoring/ordering dominates after candidate generation",
            "ACL JSONB predicates or document join dominate",
            "adapter stage overhead before trgm dominates end-to-end latency",
        ],
        "limits": [
            "synthetic repetitive corpus, not production data",
            "single local PostgreSQL instance",
            "direct SQL decomposition; adapter end-to-end timing is separate",
        ],
    }
    try:
        with engine.begin() as conn:
            conn.execute(sa.text(f'CREATE SCHEMA "{SCHEMA}"'))
            conn.execute(sa.text("CREATE EXTENSION IF NOT EXISTS pg_trgm"))
        AppBase.metadata.create_all(engine, tables=[AppAiKbDocument.__table__, AppAiKbChunk.__table__])

        seed_started = time.perf_counter()
        with Session(engine) as session:
            for doc_offset in range(0, DOC_COUNT, 500):
                docs = []
                chunks = []
                for doc_index in range(doc_offset, min(doc_offset + 500, DOC_COUNT)):
                    article_id = f"kb-{doc_index:05d}"
                    doc_id = f"doc-{doc_index:05d}"
                    title = "Wi-Fi офис" if doc_index == 0 else f"{TOPICS[doc_index % len(TOPICS)][0]} {doc_index:05d}"
                    docs.append({
                        "id": doc_id,
                        "kb_article_id": article_id,
                        "title": title,
                        "status": "published",
                        "content_hash": "probe",
                        "payload_json": "{}",
                    })
                    for chunk_index in range(CHUNKS_PER_DOC):
                        chunks.append({
                            "id": f"chunk-{doc_index:05d}-{chunk_index}",
                            "document_id": doc_id,
                            "kb_article_id": article_id,
                            "chunk_index": chunk_index,
                            "title": title,
                            "content": long_body(doc_index, chunk_index),
                            "metadata_json": metadata(doc_index, article_id),
                        })
                session.execute(sa.insert(AppAiKbDocument), docs)
                session.execute(sa.insert(AppAiKbChunk), chunks)
                session.commit()
        result["seed_sec"] = round(time.perf_counter() - seed_started, 3)
        print(f"[a14-trgm-probe] seeded {DOC_COUNT * CHUNKS_PER_DOC} chunks in {result['seed_sec']}s", flush=True)

        index_started = time.perf_counter()
        with engine.begin() as conn:
            conn.execute(sa.text(
                f'ALTER TABLE "{SCHEMA}".ai_kb_chunks ADD COLUMN search_vector tsvector '
                "GENERATED ALWAYS AS (setweight(to_tsvector('russian', title), 'A') || setweight(to_tsvector('russian', content), 'D')) STORED"
            ))
            conn.execute(sa.text(
                f'CREATE INDEX ix_tail_fts ON "{SCHEMA}".ai_kb_chunks USING GIN (search_vector)'
            ))
            conn.execute(sa.text(
                f'CREATE INDEX ix_tail_trgm ON "{SCHEMA}".ai_kb_chunks '
                "USING GIN (lower(title || ' ' || content) gin_trgm_ops)"
            ))
            conn.execute(sa.text(f'ANALYZE "{SCHEMA}".ai_kb_chunks'))
            conn.execute(sa.text(f'ANALYZE "{SCHEMA}".ai_kb_documents'))
        result["index_and_analyze_sec"] = round(time.perf_counter() - index_started, 3)
        print(f"[a14-trgm-probe] index/analyze in {result['index_and_analyze_sec']}s", flush=True)

        adapter = ri.PostgresFtsAiKbRetrievalAdapter(object())
        with Session(engine) as session:
            tokens = ri._meaningful_fts_tokens(session, ri._fallback_tokens(QUERY))
            stmt = adapter._build_postgres_fts_statement(
                query=QUERY,
                limit=3,
                current_user=USER,
                mode="trgm",
                tokens=tokens,
                member_department_ids=[],
                manager_department_ids=[],
                exact_identifier_tokens=ri._exact_identifier_tokens(QUERY),
            )
            full_sql = str(stmt.compile(compile_kwargs={"literal_binds": True}))
            full_sql = full_sql.replace("app.ai_kb_chunks", f'"{SCHEMA}".ai_kb_chunks')
            full_sql = full_sql.replace("app.ai_kb_documents", f'"{SCHEMA}".ai_kb_documents')
            full_sql = full_sql.replace("%>", "%%>")

            no_order_sql = str(stmt.order_by(None).compile(compile_kwargs={"literal_binds": True}))
            no_order_sql = no_order_sql.replace("app.ai_kb_chunks", f'"{SCHEMA}".ai_kb_chunks')
            no_order_sql = no_order_sql.replace("app.ai_kb_documents", f'"{SCHEMA}".ai_kb_documents')
            no_order_sql = no_order_sql.replace("%>", "%%>")

            doc_expr = f'lower("{SCHEMA}".ai_kb_chunks.title || \' \' || "{SCHEMA}".ai_kb_chunks.content)'
            acl_sql = f"""(
                lower(coalesce(CAST("{SCHEMA}".ai_kb_chunks.metadata_json AS JSONB) ->> 'visibility_scope', 'global')) NOT IN ('private', 'department', 'department_managers')
                OR (
                    lower(coalesce(CAST("{SCHEMA}".ai_kb_chunks.metadata_json AS JSONB) ->> 'visibility_scope', 'global')) = 'private'
                    AND (
                        (CAST("{SCHEMA}".ai_kb_chunks.metadata_json AS JSONB) ->> 'owner_user_id') = '2'
                        OR lower(coalesce(CAST("{SCHEMA}".ai_kb_chunks.metadata_json AS JSONB) ->> 'created_by', '')) = 'bench-viewer'
                    )
                )
            )"""
            operator_sql = f"{doc_expr} %%> '{QUERY}'"
            count_base = f'SELECT count(*) FROM "{SCHEMA}".ai_kb_chunks WHERE {operator_sql}'
            count_acl = count_base + " AND " + acl_sql
            no_acl_fetch = f"""
                SELECT id, document_id, kb_article_id, chunk_index
                FROM "{SCHEMA}".ai_kb_chunks
                WHERE {operator_sql}
                LIMIT 3
            """
            acl_fetch_no_order = f"""
                SELECT id, document_id, kb_article_id, chunk_index
                FROM "{SCHEMA}".ai_kb_chunks
                WHERE {operator_sql} AND {acl_sql}
                LIMIT 3
            """
            score_no_order = f"""
                SELECT count(*), sum(word_similarity('{QUERY}', {doc_expr}))
                FROM "{SCHEMA}".ai_kb_chunks
                WHERE {operator_sql} AND {acl_sql}
            """
            order_no_join = f"""
                SELECT id, document_id, kb_article_id, chunk_index,
                       word_similarity('{QUERY}', {doc_expr}) AS rank
                FROM "{SCHEMA}".ai_kb_chunks
                WHERE {operator_sql} AND {acl_sql}
                ORDER BY rank DESC, updated_at DESC, chunk_index ASC
                LIMIT 3
            """

            def compile_mode(query_text: str, mode: str) -> str:
                query_tokens = ri._meaningful_fts_tokens(session, ri._fallback_tokens(query_text))
                mode_stmt = adapter._build_postgres_fts_statement(
                    query=query_text,
                    limit=3,
                    current_user=USER,
                    mode=mode,
                    tokens=query_tokens,
                    member_department_ids=[],
                    manager_department_ids=[],
                    exact_identifier_tokens=ri._exact_identifier_tokens(query_text),
                )
                compiled = str(mode_stmt.compile(compile_kwargs={"literal_binds": True}))
                compiled = compiled.replace("app.ai_kb_chunks", f'"{SCHEMA}".ai_kb_chunks')
                compiled = compiled.replace("app.ai_kb_documents", f'"{SCHEMA}".ai_kb_documents')
                return compiled.replace("%>", "%%>")

            broad_query = "как настроить сетевой диск и проверить права доступа"
            broad_strict_sql = compile_mode(broad_query, "strict")
            broad_bounded_sql = compile_mode(broad_query, "bounded_or")
            broad_strict_no_order_sql = str(adapter._build_postgres_fts_statement(
                query=broad_query,
                limit=3,
                current_user=USER,
                mode="strict",
                tokens=ri._meaningful_fts_tokens(session, ri._fallback_tokens(broad_query)),
                member_department_ids=[],
                manager_department_ids=[],
                exact_identifier_tokens=[],
            ).order_by(None).compile(compile_kwargs={"literal_binds": True}))
            broad_strict_no_order_sql = broad_strict_no_order_sql.replace("app.ai_kb_chunks", f'"{SCHEMA}".ai_kb_chunks')
            broad_strict_no_order_sql = broad_strict_no_order_sql.replace("app.ai_kb_documents", f'"{SCHEMA}".ai_kb_documents')
            broad_strict_no_order_sql = broad_strict_no_order_sql.replace("%>", "%%>")

            broad_tokens = ri._meaningful_fts_tokens(session, ri._fallback_tokens(broad_query))
            broad_tsquery = ri._coverage_tsquery_text(broad_tokens).replace("'", "''")
            broad_count_sql = (
                f'SELECT count(*) FROM "{SCHEMA}".ai_kb_chunks '
                f"WHERE search_vector @@ to_tsquery('russian', '{broad_tsquery}')"
            )
            result["counts"] = {
                "chunks": session.execute(sa.text(f'SELECT count(*) FROM "{SCHEMA}".ai_kb_chunks')).scalar_one(),
                "broad_tokens": broad_tokens,
                "broad_bounded_matches_before_acl": session.connection().exec_driver_sql(broad_count_sql).scalar_one(),
                "operator_matches_before_acl": session.connection().exec_driver_sql(count_base).scalar_one(),
                "operator_matches_after_acl": session.connection().exec_driver_sql(count_acl).scalar_one(),
                "meaningful_tokens": tokens,
            }
            result["measurements"] = [
                measure(session, "broad_runtime_strict", broad_strict_sql),
                measure(session, "broad_runtime_strict_no_order_by", broad_strict_no_order_sql),
                measure(session, "broad_runtime_bounded_or", broad_bounded_sql),
                measure(session, "full_runtime_trgm", full_sql),
                measure(session, "full_runtime_trgm_no_order_by", no_order_sql),
                measure(session, "operator_fetch_no_acl_no_order", no_acl_fetch),
                measure(session, "operator_fetch_acl_no_order", acl_fetch_no_order),
                measure(session, "word_similarity_forced_no_order", score_no_order),
                measure(session, "order_acl_no_document_join", order_no_join),
            ]

            session.connection().exec_driver_sql("SET enable_seqscan = off")
            try:
                result["measurements"].append(measure(session, "full_runtime_trgm_forced_index", full_sql))
            finally:
                session.connection().exec_driver_sql("RESET enable_seqscan")

            result["total_elapsed_sec"] = round(time.perf_counter() - started_total, 3)
    finally:
        try:
            with engine.begin() as conn:
                conn.execute(sa.text(f'DROP SCHEMA IF EXISTS "{SCHEMA}" CASCADE'))
        except Exception as exc:
            result["cleanup_warning"] = type(exc).__name__
        engine.dispose()

    out = Path(__file__).with_name("a14_stage_cost_probe_result.json")
    out.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({
        "schema": SCHEMA,
        "counts": result.get("counts"),
        "measurements": [
            {key: value for key, value in item.items() if key != "plan_head"}
            for item in result.get("measurements", [])
        ],
        "result": str(out),
    }, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
