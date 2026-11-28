"""Cost decomposition probe for A14 broad PostgreSQL FTS queries.

Creates a unique disposable schema in a local PostgreSQL test database and fills it
with synthetic repetitive KB-like chunks. No production data or services are used.
"""
from __future__ import annotations

import itertools
import json
import os
import re
import statistics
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

SCHEMA = "a14costtest" + uuid.uuid4().hex[:10]
DOC_COUNT = int(os.getenv("A14_COST_DOCS", "2000"))
CHUNKS_PER_DOC = int(os.getenv("A14_COST_CHUNKS_PER_DOC", "6"))
REPEATS = int(os.getenv("A14_COST_REPEATS", "3"))
TOKENS = ["настроить", "сетевой", "диск", "проверить", "права", "доступа"]
NEEDED = 4


def coverage_tsquery(tokens: list[str], needed: int) -> str:
    return " | ".join(
        "(" + " & ".join(combination) + ")"
        for combination in itertools.combinations(tokens, needed)
    )


TSQUERY = coverage_tsquery(TOKENS, NEEDED)
TSVECTOR_SQL = "to_tsvector('russian', c.title || ' ' || c.content)"
TSQUERY_SQL = f"to_tsquery('russian', %s)"
ACL_SQL = """(
    lower(coalesce(c.metadata_json::jsonb ->> 'visibility_scope', 'global')) NOT IN ('private', 'department', 'department_managers')
    OR (
        lower(coalesce(c.metadata_json::jsonb ->> 'visibility_scope', 'global')) = 'private'
        AND (
            (c.metadata_json::jsonb ->> 'owner_user_id') = '2'
            OR lower(coalesce(c.metadata_json::jsonb ->> 'created_by', '')) = 'bench-viewer'
        )
    )
)
"""
MATCH_SQL = f"{TSVECTOR_SQL} @@ {TSQUERY_SQL}"


def percentile(values: list[float], fraction: float) -> float:
    ordered = sorted(values)
    return ordered[min(len(ordered) - 1, max(0, int(round((len(ordered) - 1) * fraction))))]


def make_chunk_text(doc_index: int, chunk_index: int) -> str:
    base = (
        "Настройка сетевого диска отдела и проверка прав доступа. "
        "Нужно настроить сетевой диск, проверить права доступа, журнал и учетную запись. "
        f"Внутренняя инструкция {doc_index:05d}-{chunk_index} содержит уникальный номер и технические детали. "
    )
    filler = (
        "Проверяются сервер, клиент, DNS, SMB, Kerberos, маршрутизация, время, сертификаты, "
        "антивирусные исключения, журналы аудита, типовые ошибки и обратная связь пользователя. "
    )
    text = (base + filler * 8)[:1350]
    return text


def metadata(doc_index: int) -> str:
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
        "visibility_scope": visibility,
        "owner_user_id": owner,
        "created_by": "admin",
        "department_id": department,
        "category": "network" if doc_index % 3 == 0 else "support",
    }, ensure_ascii=False)


def measure(conn, label: str, sql: str, params: tuple = ()) -> dict:
    # One warmup, then measured direct executions. Direct execution returns only
    # the limited rows, while PostgreSQL still performs the full ordering work.
    conn.execute(sql, params).fetchall()
    samples = []
    row_count = 0
    for _ in range(REPEATS):
        started = time.perf_counter()
        rows = conn.execute(sql, params).fetchall()
        samples.append((time.perf_counter() - started) * 1000.0)
        row_count = len(rows)
    plan_rows = conn.execute("EXPLAIN (ANALYZE, BUFFERS) " + sql, params).fetchall()
    plan = [str(row[0]) for row in plan_rows]
    execution = re.search(r"Execution Time: ([0-9.]+) ms", "\n".join(plan))
    return {
        "label": label,
        "row_count": row_count,
        "avg_ms": round(statistics.fmean(samples), 3),
        "p95_ms": round(percentile(samples, 0.95), 3),
        "max_ms": round(max(samples), 3),
        "explain_execution_ms": float(execution.group(1)) if execution else None,
        "uses_fts_index": "ix_cost_fts" in "\n".join(plan),
        "has_seq_scan_chunks": "Seq Scan on ai_kb_chunks" in "\n".join(plan),
        "plan_head": plan[:12],
    }


def main() -> int:
    started_total = time.perf_counter()
    result = {
        "schema": SCHEMA,
        "docs": DOC_COUNT,
        "chunks_per_doc": CHUNKS_PER_DOC,
        "tokens": TOKENS,
        "needed_coverage": NEEDED,
        "repeats": REPEATS,
        "limits": [
            "synthetic adversarial repetitive corpus",
            "single local PostgreSQL instance",
            "query-shape/cost decomposition evidence, not production SLO proof",
        ],
    }
    with psycopg.connect(ADMIN_URL, autocommit=True) as conn:
        conn.execute(f'CREATE SCHEMA "{SCHEMA}"')
        try:
            conn.execute(f"""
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
            """)
            conn.execute(f"""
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
            """)
            seed_started = time.perf_counter()
            with conn.cursor() as cur:
                doc_rows = []
                chunk_rows = []
                for doc_index in range(DOC_COUNT):
                    doc_id = f"doc-{doc_index:05d}"
                    title = f"Сетевой диск инструкция {doc_index:05d}"
                    doc_rows.append((doc_id, f"kb-{doc_index:05d}", title, "published", "probe", "{}"))
                    for chunk_index in range(CHUNKS_PER_DOC):
                        chunk_rows.append((
                            f"chunk-{doc_index:05d}-{chunk_index}",
                            doc_id,
                            f"kb-{doc_index:05d}",
                            chunk_index,
                            title,
                            make_chunk_text(doc_index, chunk_index),
                            metadata(doc_index),
                        ))
                cur.executemany(
                    f'INSERT INTO "{SCHEMA}".ai_kb_documents VALUES (%s,%s,%s,%s,%s,%s,now(),now())',
                    doc_rows,
                )
                cur.executemany(
                    f'INSERT INTO "{SCHEMA}".ai_kb_chunks VALUES (%s,%s,%s,%s,%s,%s,%s,now(),now())',
                    chunk_rows,
                )
            result["seed_sec"] = round(time.perf_counter() - seed_started, 3)

            index_started = time.perf_counter()
            conn.execute("CREATE EXTENSION IF NOT EXISTS pg_trgm")
            conn.execute(f"""
                CREATE INDEX ix_cost_fts ON "{SCHEMA}".ai_kb_chunks
                USING GIN (to_tsvector('russian', title || ' ' || content))
            """)
            conn.execute(f"""
                CREATE INDEX ix_cost_trgm ON "{SCHEMA}".ai_kb_chunks
                USING GIN (lower(title || ' ' || content) gin_trgm_ops)
            """)
            conn.execute(f'ANALYZE "{SCHEMA}".ai_kb_chunks')
            conn.execute(f'ANALYZE "{SCHEMA}".ai_kb_documents')
            result["index_and_analyze_sec"] = round(time.perf_counter() - index_started, 3)

            # Schema-local aliases keep SQL compact. All statements are still generated
            # with the unique schema name; no search_path mutation is used.
            total_rows = conn.execute(f'SELECT count(*) FROM "{SCHEMA}".ai_kb_chunks').fetchone()[0]
            visible_rows = conn.execute(
                f'SELECT count(*) FROM "{SCHEMA}".ai_kb_chunks c WHERE {ACL_SQL}'
            ).fetchone()[0]
            match_rows = conn.execute(
                f'SELECT count(*) FROM "{SCHEMA}".ai_kb_chunks c WHERE {MATCH_SQL}',
                (TSQUERY,),
            ).fetchone()[0]
            visible_match_rows = conn.execute(
                f'SELECT count(*) FROM "{SCHEMA}".ai_kb_chunks c WHERE {MATCH_SQL} AND {ACL_SQL}',
                (TSQUERY,),
            ).fetchone()[0]
            per_token = {}
            for token in TOKENS:
                per_token[token] = conn.execute(
                    f'SELECT count(*) FROM "{SCHEMA}".ai_kb_chunks c WHERE {TSVECTOR_SQL} @@ to_tsquery(\'russian\', %s)',
                    (token,),
                ).fetchone()[0]
            result["selectivity"] = {
                "total_chunks": total_rows,
                "visible_chunks_acl": visible_rows,
                "coverage_matches_before_acl": match_rows,
                "coverage_matches_after_acl": visible_match_rows,
                "per_token_matches": per_token,
            }

            from_sql = f'FROM "{SCHEMA}".ai_kb_chunks c JOIN "{SCHEMA}".ai_kb_documents d ON d.id = c.document_id'
            # ts_rank_cd must use the same document expression as the WHERE clause.
            rank_sql = f"ts_rank_cd({TSVECTOR_SQL}, {TSQUERY_SQL})"
            current_sql = f"""
                SELECT c.id, c.document_id, c.kb_article_id, c.chunk_index, c.title, c.content,
                       c.metadata_json, c.created_at, c.updated_at,
                       {rank_sql} AS rank, d.content_hash
                {from_sql}
                WHERE {MATCH_SQL} AND {ACL_SQL}
                ORDER BY rank DESC, c.updated_at DESC, c.chunk_index ASC
                LIMIT 3
            """
            narrow_sql = f"""
                WITH candidates AS (
                    SELECT c.id, c.document_id, c.kb_article_id, c.chunk_index, c.updated_at,
                           {rank_sql} AS rank
                    FROM "{SCHEMA}".ai_kb_chunks c
                    WHERE {MATCH_SQL} AND {ACL_SQL}
                    ORDER BY rank DESC, c.updated_at DESC, c.chunk_index ASC
                    LIMIT 3
                )
                SELECT c.id, c.document_id, c.kb_article_id, c.chunk_index, c.title, c.content,
                       c.metadata_json, c.created_at, c.updated_at, candidates.rank, d.content_hash
                FROM candidates
                JOIN "{SCHEMA}".ai_kb_chunks c ON c.id = candidates.id
                JOIN "{SCHEMA}".ai_kb_documents d ON d.id = c.document_id
                ORDER BY candidates.rank DESC, c.updated_at DESC, c.chunk_index ASC
            """
            no_acl_sql = f"""
                SELECT c.id, c.document_id, c.kb_article_id, c.chunk_index, c.title, c.content,
                       c.metadata_json, c.created_at, c.updated_at,
                       {rank_sql} AS rank, d.content_hash
                {from_sql}
                WHERE {MATCH_SQL}
                ORDER BY rank DESC, c.updated_at DESC, c.chunk_index ASC
                LIMIT 3
            """
            no_rank_sql = f"""
                SELECT c.id, c.document_id, c.kb_article_id, c.chunk_index, c.title, c.content,
                       c.metadata_json, c.created_at, c.updated_at,
                       0.0 AS rank, d.content_hash
                {from_sql}
                WHERE {MATCH_SQL} AND {ACL_SQL}
                ORDER BY c.updated_at DESC, c.chunk_index ASC
                LIMIT 3
            """
            no_join_sql = f"""
                SELECT c.id, c.document_id, c.kb_article_id, c.chunk_index, c.title, c.content,
                       c.metadata_json, c.created_at, c.updated_at,
                       {rank_sql} AS rank
                FROM "{SCHEMA}".ai_kb_chunks c
                WHERE {MATCH_SQL} AND {ACL_SQL}
                ORDER BY rank DESC, c.updated_at DESC, c.chunk_index ASC
                LIMIT 3
            """

            simple4 = " & ".join(TOKENS[:4])
            single_token = TOKENS[1]
            simple4_sql = current_sql
            single_token_sql = current_sql
            ts_rank_sql = current_sql.replace("ts_rank_cd(", "ts_rank(")
            coverage_rank_expr = " + ".join(
                "CASE WHEN {vector} @@ to_tsquery('russian', '{token}') THEN 1 ELSE 0 END".format(
                    vector=TSVECTOR_SQL,
                    token=token.replace("'", "''"),
                )
                for token in TOKENS
            )
            coverage_score_sql = f"""
                SELECT c.id, c.document_id, c.kb_article_id, c.chunk_index, c.title, c.content,
                       c.metadata_json, c.created_at, c.updated_at,
                       {coverage_rank_expr} AS rank, d.content_hash
                {from_sql}
                WHERE {MATCH_SQL} AND {ACL_SQL}
                ORDER BY rank DESC, c.updated_at DESC, c.chunk_index ASC
                LIMIT 3
            """
            measurements = [
                measure(conn, "current_wide_join_before_limit", current_sql, (TSQUERY, TSQUERY)),
                measure(conn, "narrow_candidates_then_wide_fetch", narrow_sql, (TSQUERY, TSQUERY)),
                measure(conn, "wide_no_acl_hypothesis", no_acl_sql, (TSQUERY, TSQUERY)),
                measure(conn, "wide_no_rank_hypothesis", no_rank_sql, (TSQUERY,)),
                measure(conn, "wide_no_document_join_hypothesis", no_join_sql, (TSQUERY, TSQUERY)),
                measure(conn, "simple4_boolean_hypothesis", simple4_sql, (simple4, simple4)),
                measure(conn, "single_token_hypothesis", single_token_sql, (single_token, single_token)),
                measure(conn, "ts_rank_hypothesis", ts_rank_sql, (TSQUERY, TSQUERY)),
                measure(conn, "coverage_count_score_hypothesis", coverage_score_sql, (TSQUERY,)),
            ]

            # Evaluate whether a materialized tsvector is the dominant cost lever.
            # The column is filled after baseline measurement so baseline build cost stays comparable.
            stored_started = time.perf_counter()
            conn.execute(f'ALTER TABLE "{SCHEMA}".ai_kb_chunks ADD COLUMN search_vector tsvector')
            conn.execute(f"""
                UPDATE "{SCHEMA}".ai_kb_chunks
                SET search_vector = to_tsvector('russian', title || ' ' || content)
            """)
            conn.execute(f"""
                CREATE INDEX ix_cost_stored_fts ON "{SCHEMA}".ai_kb_chunks
                USING GIN (search_vector)
            """)
            conn.execute(f'ANALYZE "{SCHEMA}".ai_kb_chunks')
            stored_size = conn.execute(
                "SELECT pg_total_relation_size(%s)",
                (f"{SCHEMA}.ai_kb_chunks",),
            ).fetchone()[0]
            result["stored_tsvector"] = {
                "populate_index_analyze_sec": round(time.perf_counter() - stored_started, 3),
                "table_total_bytes_after": int(stored_size),
            }
            stored_match = "c.search_vector @@ to_tsquery('russian', %s)"
            stored_rank = "ts_rank_cd(c.search_vector, to_tsquery('russian', %s))"
            stored_wide_sql = f"""
                SELECT c.id, c.document_id, c.kb_article_id, c.chunk_index, c.title, c.content,
                       c.metadata_json, c.created_at, c.updated_at,
                       {stored_rank} AS rank, d.content_hash
                {from_sql}
                WHERE {stored_match} AND {ACL_SQL}
                ORDER BY rank DESC, c.updated_at DESC, c.chunk_index ASC
                LIMIT 3
            """
            stored_narrow_sql = f"""
                WITH candidates AS (
                    SELECT c.id, c.document_id, c.kb_article_id, c.chunk_index, c.updated_at,
                           {stored_rank} AS rank
                    FROM "{SCHEMA}".ai_kb_chunks c
                    WHERE {stored_match} AND {ACL_SQL}
                    ORDER BY rank DESC, c.updated_at DESC, c.chunk_index ASC
                    LIMIT 3
                )
                SELECT c.id, c.document_id, c.kb_article_id, c.chunk_index, c.title, c.content,
                       c.metadata_json, c.created_at, c.updated_at, candidates.rank, d.content_hash
                FROM candidates
                JOIN "{SCHEMA}".ai_kb_chunks c ON c.id = candidates.id
                JOIN "{SCHEMA}".ai_kb_documents d ON d.id = c.document_id
                ORDER BY candidates.rank DESC, c.updated_at DESC, c.chunk_index ASC
            """
            stored_ts_rank_sql = stored_wide_sql.replace("ts_rank_cd(", "ts_rank(")
            stored_coverage_rank_expr = " + ".join(
                "CASE WHEN c.search_vector @@ to_tsquery('russian', '{token}') THEN 1 ELSE 0 END".format(
                    token=token.replace("'", "''"),
                )
                for token in TOKENS
            )
            stored_coverage_sql = f"""
                SELECT c.id, c.document_id, c.kb_article_id, c.chunk_index, c.title, c.content,
                       c.metadata_json, c.created_at, c.updated_at,
                       {stored_coverage_rank_expr} AS rank, d.content_hash
                {from_sql}
                WHERE {stored_match} AND {ACL_SQL}
                ORDER BY rank DESC, c.updated_at DESC, c.chunk_index ASC
                LIMIT 3
            """
            stored_simple4_sql = stored_wide_sql
            measurements.extend([
                measure(conn, "stored_tsvector_wide", stored_wide_sql, (TSQUERY, TSQUERY)),
                measure(conn, "stored_tsvector_narrow_candidates", stored_narrow_sql, (TSQUERY, TSQUERY)),
                measure(conn, "stored_tsvector_ts_rank", stored_ts_rank_sql, (TSQUERY, TSQUERY)),
                measure(conn, "stored_tsvector_coverage_count_score", stored_coverage_sql, (TSQUERY,)),
                measure(conn, "stored_tsvector_simple4", stored_simple4_sql, (simple4, simple4)),
            ])
            result["measurements"] = measurements
            result["total_elapsed_sec"] = round(time.perf_counter() - started_total, 3)
        finally:
            conn.execute(f'DROP SCHEMA IF EXISTS "{SCHEMA}" CASCADE')

    out = Path(__file__).with_name("a14_cost_decomposition_probe_result.json")
    out.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
