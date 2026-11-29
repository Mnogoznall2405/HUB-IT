"""Local synthetic operability probe for A14 migration 0187.

Measures generated-column rewrite cost, index build cost, storage growth, WAL bytes,
write maintenance overhead, and blocking behavior on a disposable PostgreSQL schema.
No production data or production migration is used.
"""
from __future__ import annotations

import json
import os
import statistics
import threading
import time
import uuid
from pathlib import Path
from urllib.parse import urlparse

import psycopg

URL = str(os.getenv("AI_RUN_TEST_DATABASE_URL") or "").strip()
if not URL.startswith(("postgresql://", "postgresql+")):
    raise SystemExit("AI_RUN_TEST_DATABASE_URL is required")
if urlparse(URL).hostname not in {"127.0.0.1", "localhost"}:
    raise SystemExit("refusing non-local PostgreSQL host")
ADMIN_URL = URL.replace("postgresql+psycopg://", "postgresql://", 1)

SCHEMA = "a14migops" + uuid.uuid4().hex[:10]
DOC_COUNT = int(os.getenv("A14_MIGOPS_DOCS", "5000"))
CHUNK_SIZE = 1200
CHUNK_OVERLAP = 180
WRITE_DOCS = int(os.getenv("A14_MIGOPS_WRITE_DOCS", "10"))
WRITE_REPEATS = int(os.getenv("A14_MIGOPS_WRITE_REPEATS", "3"))
UPDATE_ROWS = int(os.getenv("A14_MIGOPS_UPDATE_ROWS", "350"))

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


def chunk_text(text: str) -> list[str]:
    chunks = []
    start = 0
    while start < len(text):
        end = min(len(text), start + CHUNK_SIZE)
        chunks.append(text[start:end].strip())
        if end >= len(text):
            break
        start = max(0, end - CHUNK_OVERLAP)
    return [item for item in chunks if item]


def metadata(index: int, article_id: str) -> str:
    visibility = "global"
    owner = 1
    department = ""
    if index % 20 == 18:
        visibility = "department"
        department = "dept-inaccessible"
    elif index % 20 == 19:
        visibility = "private"
        owner = 999
    return json.dumps({
        "article_id": article_id,
        "title": f"KB {index}",
        "category": "support" if index % 3 else "network",
        "article_type": "runbook",
        "summary": TOPICS[index % len(TOPICS)][1],
        "tags": ["support", "network", "workspace"],
        "visibility_scope": visibility,
        "owner_user_id": owner,
        "created_by": "admin",
        "department_id": department,
    }, ensure_ascii=False)


def article_rows(index: int, prefix: str = "kb"):
    article_id = f"{prefix}-{index:05d}"
    if index == 0:
        title = "Wi-Fi офис"
        base = "Подключение к корпоративной сети wifi в офисе. Точная инструкция для типовой диагностики."
    elif index == 1:
        title = "Переезд оборудования"
        base = "Перенос устройства ИНВ-88123 между кабинетами с отметкой ответственного."
    else:
        topic, base = TOPICS[index % len(TOPICS)]
        title = f"{topic} {index:05d}"
    repeatable = base + f" Внутренний номер инструкции {index:05d}. "
    overview = (repeatable * ((6000 // len(repeatable)) + 1))[:6000]
    combined = "\n".join([
        title,
        base,
        overview,
        "Пользователь сообщает о типовой проблеме доступа, печати или сети.",
        "Проверить сеть\nПроверить права\nПроверить журнал",
        "Выполнить диагностику\nПрименить типовое решение",
        "Когда эскалировать?\nПосле базовых проверок.",
    ])
    return article_id, title, chunk_text(combined)


def sizes(conn) -> dict:
    row = conn.execute(
        "SELECT pg_total_relation_size(%s), pg_relation_size(%s), pg_indexes_size(%s)",
        (f"{SCHEMA}.ai_kb_chunks", f"{SCHEMA}.ai_kb_chunks", f"{SCHEMA}.ai_kb_chunks"),
    ).fetchone()
    return {"total_bytes": int(row[0]), "heap_bytes": int(row[1]), "indexes_bytes": int(row[2])}


def wal_lsn(conn) -> int:
    return int(conn.execute("SELECT pg_current_wal_insert_lsn()::pg_lsn - '0/0'::pg_lsn").fetchone()[0])


def measure(conn, label: str, fn) -> dict:
    started = time.perf_counter()
    before_wal = wal_lsn(conn)
    value = fn()
    wal_bytes = wal_lsn(conn) - before_wal
    return {
        "label": label,
        "elapsed_ms": round((time.perf_counter() - started) * 1000, 3),
        "wal_bytes": int(wal_bytes),
        "value": value,
    }


def execute_count(conn, sql: str) -> dict:
    cursor = conn.execute(sql)
    return {"rowcount": cursor.rowcount}


def insert_batch(conn, prefix: str, start_index: int) -> dict:
    doc_rows = []
    chunk_rows = []
    for index in range(start_index, start_index + WRITE_DOCS):
        article_id, title, chunks = article_rows(index, prefix)
        doc_id = f"doc-{article_id}"
        doc_rows.append((doc_id, article_id, title, "published", "probe", "{}"))
        for chunk_index, content in enumerate(chunks):
            chunk_rows.append((f"chunk-{article_id}-{chunk_index}", doc_id, article_id, chunk_index, title, content, metadata(index, article_id)))
    with conn.cursor() as cur:
        cur.executemany(f'INSERT INTO "{SCHEMA}".ai_kb_documents VALUES (%s,%s,%s,%s,%s,%s,now(),now())', doc_rows)
        cur.executemany(f'INSERT INTO "{SCHEMA}".ai_kb_chunks VALUES (%s,%s,%s,%s,%s,%s,%s,now(),now())', chunk_rows)
    return {"docs": len(doc_rows), "chunks": len(chunk_rows)}


def update_batch(conn, tag: str) -> dict:
    row = conn.execute(
        f'''
        UPDATE "{SCHEMA}".ai_kb_chunks
        SET content = content || %s, updated_at = now()
        WHERE id IN (SELECT id FROM "{SCHEMA}".ai_kb_chunks ORDER BY id LIMIT %s)
        ''',
        (f" {tag}", UPDATE_ROWS),
    )
    return {"rows": row.rowcount}


def write_suite(conn, phase: str) -> dict:
    insert_samples = []
    update_samples = []
    insert_wal = []
    update_wal = []
    insert_rows = {}
    update_rows = {}
    for repeat in range(WRITE_REPEATS):
        item = measure(conn, f"{phase}_insert_{repeat}", lambda r=repeat: insert_batch(conn, f"{phase}w{r}", r * WRITE_DOCS))
        insert_samples.append(item["elapsed_ms"])
        insert_wal.append(item["wal_bytes"])
        insert_rows = item["value"]
        item = measure(conn, f"{phase}_update_{repeat}", lambda r=repeat: update_batch(conn, f"{phase}{r}"))
        update_samples.append(item["elapsed_ms"])
        update_wal.append(item["wal_bytes"])
        update_rows = item["value"]
    return {
        "insert_avg_ms": round(statistics.fmean(insert_samples), 3),
        "insert_samples_ms": [round(x, 3) for x in insert_samples],
        "insert_avg_wal_bytes": round(statistics.fmean(insert_wal), 1),
        "insert_wal_bytes": insert_wal,
        "insert_rows": insert_rows,
        "update_avg_ms": round(statistics.fmean(update_samples), 3),
        "update_samples_ms": [round(x, 3) for x in update_samples],
        "update_avg_wal_bytes": round(statistics.fmean(update_wal), 1),
        "update_wal_bytes": update_wal,
        "update_rows": update_rows,
    }


def ddl_with_writer(label: str, ddl: str, delay_sec: float) -> dict:
    result = {"label": label, "writer_delay_sec": delay_sec}
    errors = []
    ddl_done = threading.Event()

    def run_ddl():
        try:
            with psycopg.connect(ADMIN_URL, autocommit=True) as conn:
                started = time.perf_counter()
                conn.execute(ddl)
                result["ddl_elapsed_ms"] = round((time.perf_counter() - started) * 1000, 3)
        except Exception as exc:
            errors.append(f"ddl:{type(exc).__name__}:{exc}")
        finally:
            ddl_done.set()

    thread = threading.Thread(target=run_ddl, daemon=True)
    thread.start()
    time.sleep(delay_sec)
    try:
        with psycopg.connect(ADMIN_URL, autocommit=True) as conn:
            started = time.perf_counter()
            conn.execute(
                f'UPDATE "{SCHEMA}".ai_kb_chunks SET content = content || %s, updated_at = now() WHERE id = %s',
                (f" {label}", "chunk-kb-00000-0"),
            )
            result["writer_elapsed_ms"] = round((time.perf_counter() - started) * 1000, 3)
    except Exception as exc:
        errors.append(f"writer:{type(exc).__name__}:{exc}")
    thread.join(timeout=60)
    result["ddl_finished"] = ddl_done.is_set()
    if errors:
        result["errors"] = errors
    return result


def main() -> int:
    started_total = time.perf_counter()
    result = {
        "schema": SCHEMA,
        "docs": DOC_COUNT,
        "write_docs_per_batch": WRITE_DOCS,
        "write_repeats": WRITE_REPEATS,
        "update_rows_per_batch": UPDATE_ROWS,
        "limits": [
            "synthetic repetitive corpus, not production data",
            "single local PostgreSQL instance",
            "WAL bytes include possible background noise but measure one operation at a time",
            "lock probes measure one writer only, not full production concurrency",
        ],
    }
    with psycopg.connect(ADMIN_URL, autocommit=True) as conn:
        conn.execute("CREATE EXTENSION IF NOT EXISTS pg_trgm")
        conn.execute(f'CREATE SCHEMA "{SCHEMA}"')
        try:
            conn.execute(f'''
                CREATE TABLE "{SCHEMA}".ai_kb_documents (
                    id text PRIMARY KEY,
                    kb_article_id text NOT NULL,
                    title text NOT NULL,
                    status text NOT NULL,
                    content_hash text NOT NULL,
                    payload_json text NOT NULL,
                    created_at timestamptz NOT NULL DEFAULT now(),
                    updated_at timestamptz NOT NULL DEFAULT now()
                )
            ''')
            conn.execute(f'''
                CREATE TABLE "{SCHEMA}".ai_kb_chunks (
                    id text PRIMARY KEY,
                    document_id text NOT NULL,
                    kb_article_id text NOT NULL,
                    chunk_index integer NOT NULL,
                    title text NOT NULL,
                    content text NOT NULL,
                    metadata_json text NOT NULL,
                    created_at timestamptz NOT NULL DEFAULT now(),
                    updated_at timestamptz NOT NULL DEFAULT now()
                )
            ''')
            seed_started = time.perf_counter()
            for offset in range(0, DOC_COUNT, 500):
                doc_rows = []
                chunk_rows = []
                for index in range(offset, min(offset + 500, DOC_COUNT)):
                    article_id, title, chunks = article_rows(index)
                    doc_id = f"doc-{article_id}"
                    doc_rows.append((doc_id, article_id, title, "published", "probe", "{}"))
                    for chunk_index, content in enumerate(chunks):
                        chunk_rows.append((f"chunk-{article_id}-{chunk_index}", doc_id, article_id, chunk_index, title, content, metadata(index, article_id)))
                with conn.cursor() as cur:
                    cur.executemany(f'INSERT INTO "{SCHEMA}".ai_kb_documents VALUES (%s,%s,%s,%s,%s,%s,now(),now())', doc_rows)
                    cur.executemany(f'INSERT INTO "{SCHEMA}".ai_kb_chunks VALUES (%s,%s,%s,%s,%s,%s,%s,now(),now())', chunk_rows)
            result["seed"] = {
                "elapsed_sec": round(time.perf_counter() - seed_started, 3),
                "chunks": conn.execute(f'SELECT count(*) FROM "{SCHEMA}".ai_kb_chunks').fetchone()[0],
            }
            conn.execute(f'ANALYZE "{SCHEMA}".ai_kb_chunks')
            conn.execute(f'ANALYZE "{SCHEMA}".ai_kb_documents')
            result["sizes_before"] = sizes(conn)
            result["writes_before"] = write_suite(conn, "before")

            add_sql = f'''ALTER TABLE "{SCHEMA}".ai_kb_chunks
                ADD COLUMN search_vector tsvector
                GENERATED ALWAYS AS (setweight(to_tsvector('russian', title), 'A') || setweight(to_tsvector('russian', content), 'D')) STORED'''
            fts_sql = f'CREATE INDEX ix_migops_search_vector_fts ON "{SCHEMA}".ai_kb_chunks USING GIN (search_vector)'
            trgm_sql = f'''CREATE INDEX ix_migops_trgm_lower ON "{SCHEMA}".ai_kb_chunks
                USING GIN (lower(title || ' ' || content) gin_trgm_ops)'''
            drop_fts = 'DROP INDEX IF EXISTS "' + SCHEMA + '".ix_migops_search_vector_fts'
            drop_trgm = 'DROP INDEX IF EXISTS "' + SCHEMA + '".ix_migops_trgm_lower'
            drop_column = f'ALTER TABLE "{SCHEMA}".ai_kb_chunks DROP COLUMN IF EXISTS search_vector'

            ddl_results = []
            ddl_results.append(measure(conn, "add_generated_column", lambda: execute_count(conn, add_sql)))
            result["sizes_after_generated_column"] = sizes(conn)
            ddl_results.append(measure(conn, "create_fts_index", lambda: execute_count(conn, fts_sql)))
            result["sizes_after_fts_index"] = sizes(conn)
            ddl_results.append(measure(conn, "create_trgm_index", lambda: execute_count(conn, trgm_sql)))
            result["sizes_after_trgm_index"] = sizes(conn)
            analyze = measure(conn, "analyze_chunks", lambda: execute_count(conn, f'ANALYZE "{SCHEMA}".ai_kb_chunks'))
            ddl_results.append(analyze)
            result["migration_steps"] = ddl_results

            result["writes_after"] = write_suite(conn, "after")
            before = result["writes_before"]
            after = result["writes_after"]
            result["write_ratios"] = {
                "insert_avg_after_before": round(after["insert_avg_ms"] / before["insert_avg_ms"], 3) if before["insert_avg_ms"] else None,
                "update_avg_after_before": round(after["update_avg_ms"] / before["update_avg_ms"], 3) if before["update_avg_ms"] else None,
                "insert_wal_after_before": round(after["insert_avg_wal_bytes"] / before["insert_avg_wal_bytes"], 3) if before["insert_avg_wal_bytes"] else None,
                "update_wal_after_before": round(after["update_avg_wal_bytes"] / before["update_avg_wal_bytes"], 3) if before["update_avg_wal_bytes"] else None,
            }

            result["downgrade_steps"] = [
                measure(conn, "drop_trgm_index", lambda: execute_count(conn, drop_trgm)),
                measure(conn, "drop_fts_index", lambda: execute_count(conn, drop_fts)),
                measure(conn, "drop_generated_column", lambda: execute_count(conn, drop_column)),
            ]
            result["sizes_after_downgrade"] = sizes(conn)

            result["lock_probes"] = [
                ddl_with_writer("alter_add_generated_column_blocks_writer", add_sql, 0.20),
                ddl_with_writer("create_fts_index_blocks_writer", fts_sql, 0.05),
                ddl_with_writer("create_trgm_index_blocks_writer", trgm_sql, 0.10),
            ]
            result["sizes_final"] = sizes(conn)
            result["total_elapsed_sec"] = round(time.perf_counter() - started_total, 3)
        finally:
            conn.execute(f'DROP SCHEMA IF EXISTS "{SCHEMA}" CASCADE')

    out = Path(__file__).with_name("a14_migration_operability_probe_result.json")
    out.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
