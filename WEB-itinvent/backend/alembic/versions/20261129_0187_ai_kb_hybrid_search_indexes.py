"""Hybrid Russian FTS and trigram indexes for AI KB chunks.

The FTS side uses a stored generated tsvector column. Ranking with ts_rank over
that column is materially cheaper than recomputing tsvector values and evaluating
cover-density rank for every broad-query candidate. The existing simple FTS index
remains in place for rollback/compatibility.
"""

from alembic import op
import sqlalchemy as sa

revision = "20261129_0187"
down_revision = "20261128_0186"
branch_labels = None
depends_on = None

FTS_INDEX_NAME = "ix_app_ai_kb_chunks_search_vector_fts"
LEGACY_FTS_INDEX_NAME = "ix_app_ai_kb_chunks_fts_russian"
TRGM_INDEX_NAME = "ix_app_ai_kb_chunks_trgm_lower"


def _scope() -> str:
    return str(op.get_context().config.attributes.get("itinvent_scope", "all") or "all").strip().lower()


def _is_postgres() -> bool:
    return op.get_bind().dialect.name == "postgresql"


def _index_definitions(schema: str, table_name: str) -> dict[str, tuple[str, bool, bool, str]]:
    inspector = sa.inspect(op.get_bind())
    if not inspector.has_table(table_name, schema=schema):
        return {}
    rows = op.get_bind().execute(
        sa.text(
            "SELECT i.indexname, i.indexdef, x.indisvalid, x.indisready, "
            "coalesce(pg_get_expr(x.indpred, x.indrelid), '') AS predicate "
            "FROM pg_indexes i "
            "JOIN pg_class c ON c.relname = i.indexname "
            "JOIN pg_namespace cn ON cn.oid = c.relnamespace AND cn.nspname = i.schemaname "
            "JOIN pg_index x ON x.indexrelid = c.oid "
            "JOIN pg_class t ON t.oid = x.indrelid AND t.relname = i.tablename "
            "JOIN pg_namespace n ON n.oid = t.relnamespace AND n.nspname = i.schemaname "
            "WHERE i.schemaname = :schema AND i.tablename = :table_name"
        ),
        {"schema": schema, "table_name": table_name},
    )
    return {
        str(row.indexname or "").strip(): (str(row.indexdef or ""), bool(row.indisvalid), bool(row.indisready), str(row.predicate or ""))
        for row in rows
    }


def _validate_existing_index(name: str, definition_info, *, required: tuple[str, ...], forbidden: tuple[str, ...] = ()) -> None:
    definition, is_valid, is_ready, predicate = definition_info
    normalized = " ".join(str(definition or "").lower().split())
    missing = [fragment for fragment in required if fragment not in normalized]
    unexpected = [fragment for fragment in forbidden if fragment in normalized]
    if predicate.strip():
        unexpected.append("partial-index predicate")
    if not is_valid or not is_ready:
        unexpected.append("invalid-or-not-ready index")
    if missing or unexpected:
        raise RuntimeError(
            f"Existing index {name} does not match the expected AI KB hybrid search definition; "
            "resolve the conflict manually instead of silently reusing it"
        )


def _search_vector_column_info() -> tuple[str, str, str] | None:
    row = op.get_bind().execute(
        sa.text(
            "SELECT t.typname, a.attgenerated, coalesce(pg_get_expr(d.adbin, d.adrelid), '') AS expression "
            "FROM pg_attribute a "
            "JOIN pg_class c ON c.oid = a.attrelid AND c.relname = 'ai_kb_chunks' "
            "JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'app' "
            "JOIN pg_type t ON t.oid = a.atttypid "
            "LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum "
            "WHERE a.attname = 'search_vector' AND NOT a.attisdropped"
        )
    ).first()
    if row is None:
        return None
    return (str(row.typname or ""), str(row.attgenerated or ""), str(row.expression or ""))


def _ensure_search_vector_column() -> None:
    info = _search_vector_column_info()
    if info is None:
        op.execute(
            """
            ALTER TABLE app.ai_kb_chunks
            ADD COLUMN search_vector tsvector
            GENERATED ALWAYS AS (to_tsvector('russian', title || ' ' || content)) STORED
            """
        )
        return
    typname, generated, expression = info
    normalized = " ".join(expression.lower().split())
    expected_fragments = ("to_tsvector('russian'", "title", "' '", "content")
    if typname != "tsvector" or generated != "s" or any(fragment not in normalized for fragment in expected_fragments):
        raise RuntimeError(
            "Existing app.ai_kb_chunks.search_vector does not match the expected stored generated "
            "Russian tsvector definition; resolve the conflict manually"
        )


def upgrade() -> None:
    if _scope() == "chat" or not _is_postgres():
        return
    if not sa.inspect(op.get_bind()).has_table("ai_kb_chunks", schema="app"):
        return
    _ensure_search_vector_column()
    op.execute(f"DROP INDEX IF EXISTS app.{LEGACY_FTS_INDEX_NAME}")
    existing = _index_definitions("app", "ai_kb_chunks")
    if FTS_INDEX_NAME in existing:
        _validate_existing_index(
            FTS_INDEX_NAME,
            existing[FTS_INDEX_NAME],
            required=("using gin", "search_vector"),
            forbidden=("to_tsvector(", " where "),
        )
    else:
        op.execute(
            f"""
            CREATE INDEX {FTS_INDEX_NAME}
            ON app.ai_kb_chunks
            USING GIN (search_vector)
            """
        )
    if TRGM_INDEX_NAME in existing:
        _validate_existing_index(
            TRGM_INDEX_NAME,
            existing[TRGM_INDEX_NAME],
            required=("using gin", "lower(", "title", "' '::text", "content", "gin_trgm_ops"),
            forbidden=("coalesce(", " where "),
        )
    else:
        op.execute("CREATE EXTENSION IF NOT EXISTS pg_trgm")
        op.execute(
            f"""
            CREATE INDEX {TRGM_INDEX_NAME}
            ON app.ai_kb_chunks
            USING GIN (
                lower(title || ' ' || content) gin_trgm_ops
            )
            """
        )


def downgrade() -> None:
    if _scope() == "chat" or not _is_postgres():
        return
    if not sa.inspect(op.get_bind()).has_table("ai_kb_chunks", schema="app"):
        return
    op.execute(f"DROP INDEX IF EXISTS app.{TRGM_INDEX_NAME}")
    op.execute(f"DROP INDEX IF EXISTS app.{FTS_INDEX_NAME}")
    op.execute("ALTER TABLE app.ai_kb_chunks DROP COLUMN IF EXISTS search_vector")
