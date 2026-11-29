"""PostgreSQL proof for ACL-aware hybrid AI KB retrieval.

Runs only against a dedicated disposable PostgreSQL schema. The table is created
through the normal ORM metadata with schema translation; no production/shared
schema is touched.
"""
import json
import os
from contextlib import contextmanager

import pytest
from sqlalchemy import create_engine, text
from sqlalchemy.orm import Session

import conftest  # noqa: F401  (import order: sys.path bootstrap)

from backend.ai_chat import retrieval as retrieval_module
from backend.ai_chat import retrieval_interface as retrieval_interface_module
from backend.appdb.models import AppAiKbChunk, AppAiKbDocument, AppBase
from backend.services.department_service import DEPARTMENT_MANAGER_ROLE, department_service


def _test_database_url() -> str:
    url = str(os.getenv("AI_RUN_TEST_DATABASE_URL") or "").strip()
    return url if url.startswith(("postgresql://", "postgresql+")) else ""


def _test_schema() -> str:
    schema = str(os.getenv("AI_RUN_TEST_SCHEMA") or "a4test").strip()
    return schema if "test" in schema.lower() else ""


pytestmark = pytest.mark.skipif(
    not (_test_database_url() and _test_schema()),
    reason="AI_RUN_TEST_DATABASE_URL/AI_RUN_TEST_SCHEMA not configured for a dedicated test schema",
)

PG_URL = _test_database_url()
PG_SCHEMA = _test_schema()
TABLE = "ai_kb_chunks"


@pytest.fixture(scope="module")
def pg_engine():
    admin = create_engine(PG_URL, pool_pre_ping=True)
    with admin.connect() as conn:
        conn.execute(text(f'CREATE SCHEMA IF NOT EXISTS "{PG_SCHEMA}"'))
        conn.execute(text("CREATE EXTENSION IF NOT EXISTS pg_trgm"))
        conn.commit()
    admin.dispose()
    engine = create_engine(PG_URL, pool_pre_ping=True).execution_options(
        schema_translate_map={"app": PG_SCHEMA, "system": PG_SCHEMA, "chat": PG_SCHEMA}
    )
    AppBase.metadata.create_all(engine, tables=[AppAiKbDocument.__table__, AppAiKbChunk.__table__])
    with engine.connect() as conn:
        conn.execute(text(f'DROP INDEX IF EXISTS "{PG_SCHEMA}"."ix_test_ai_kb_chunks_fts_russian"'))
        conn.execute(text(f'ALTER TABLE "{PG_SCHEMA}"."{TABLE}" DROP COLUMN IF EXISTS search_vector'))
        conn.execute(text(
            f'ALTER TABLE "{PG_SCHEMA}"."{TABLE}" ADD COLUMN search_vector tsvector '
            "GENERATED ALWAYS AS (setweight(to_tsvector('russian', title), 'A') || setweight(to_tsvector('russian', content), 'D')) STORED"
        ))
        conn.execute(text(
            f'CREATE INDEX IF NOT EXISTS ix_test_ai_kb_chunks_fts_russian ON "{PG_SCHEMA}"."{TABLE}" '
            "USING GIN (search_vector)"
        ))
        conn.execute(text(
            f'CREATE INDEX IF NOT EXISTS ix_test_ai_kb_chunks_trgm_lower ON "{PG_SCHEMA}"."{TABLE}" '
            "USING GIN (lower(title || ' ' || content) gin_trgm_ops)"
        ))
        conn.commit()
    yield engine
    engine.dispose()


def _metadata(**overrides) -> str:
    payload = {
        "article_id": "",
        "category": "network",
        "article_type": "runbook",
        "visibility_scope": "global",
        "owner_user_id": 1,
        "created_by": "admin",
        "department_id": "",
        "summary": "",
        "tags": [],
    }
    payload.update(overrides)
    return json.dumps(payload, ensure_ascii=False)


def _chunk(row_id: str, article_id: str, title: str, content: str, **metadata) -> AppAiKbChunk:
    return AppAiKbChunk(
        id=row_id,
        document_id=f"doc-{article_id}",
        kb_article_id=article_id,
        chunk_index=0,
        title=title,
        content=content,
        metadata_json=_metadata(article_id=article_id, **metadata),
    )


@pytest.fixture
def adapter(pg_engine, monkeypatch):
    with pg_engine.connect() as conn:
        conn.execute(text(f'TRUNCATE "{PG_SCHEMA}"."{TABLE}"'))
        conn.execute(text(f'TRUNCATE "{PG_SCHEMA}"."ai_kb_documents"'))
        conn.commit()

    @contextmanager
    def session(*_args, **_kwargs):
        db = Session(pg_engine, expire_on_commit=False)
        try:
            yield db
            db.commit()
        except Exception:
            db.rollback()
            raise
        finally:
            db.close()

    monkeypatch.setenv("AI_KB_PG_HYBRID_FTS_ENABLED", "1")
    monkeypatch.setattr(retrieval_interface_module, "app_session", session)
    monkeypatch.setattr(
        retrieval_interface_module,
        "_authoritative_article_states",
        lambda article_ids, current_user: {
            str(item or "").strip(): {"content_hash": "test-hash"}
            for item in article_ids
            if str(item or "").strip() and current_user is not None
        },
    )

    class _Fallback:
        def ensure_index_fresh(self, **_kwargs):
            return None

        def retrieve(self, **_kwargs):
            raise AssertionError("python fallback must not be used in the PostgreSQL proof")

        def retrieve_template_candidates(self, **_kwargs):
            return []

        def get_metrics(self):
            return {"backend": "python"}

    return retrieval_interface_module.PostgresFtsAiKbRetrievalAdapter(_Fallback())


def _seed(engine, rows: list[AppAiKbChunk]) -> None:
    with Session(engine) as db:
        db.add_all(rows)
        db.add_all([
            AppAiKbDocument(
                id=document_id,
                kb_article_id=article_id,
                title=title,
                status="published",
                content_hash="test-hash",
                payload_json="{}",
            )
            for document_id, article_id, title in {
                (row.document_id, row.kb_article_id, row.title) for row in rows
            }
        ])
        db.commit()


def test_pg_hybrid_retrieval_handles_morphology_and_typo(adapter, pg_engine):
    _seed(pg_engine, [
        _chunk("r-vpn", "vpn", "Инструкция VPN", "Настройки VPN для удаленной работы через корпоративный портал."),
        _chunk("r-wifi", "wifi", "Wi-Fi офис", "Подключение к корпоративной сети wifi в офисе."),
    ])
    user = {"id": 2, "username": "user", "role": "viewer", "permissions": []}

    exact = adapter.retrieve(query="настройки vpn удаленная работа", limit=3, current_user=user)
    assert exact and exact[0]["article_id"] == "vpn"
    assert exact[0]["match_stage"] == "strict"
    assert exact[0]["score_unit"] == "postgres_ts_rank_weighted_len2_v1"

    typo = adapter.retrieve(query="падключение", limit=3, current_user=user)
    assert typo and typo[0]["article_id"] == "wifi"
    assert typo[0]["match_stage"] == "trgm"
    assert typo[0]["score_unit"] == "postgres_word_similarity_sum_v1"


def test_pg_index_sync_lock_excludes_competing_processes_and_releases(pg_engine, monkeypatch):
    import backend.ai_chat.retrieval as retrieval

    monkeypatch.setattr(retrieval, "get_app_engine", lambda *args, **kwargs: pg_engine)
    key = retrieval._KB_INDEX_ADVISORY_LOCK_KEY

    with retrieval._cross_process_index_sync_lock() as acquired:
        assert acquired is True
        with retrieval._cross_process_index_sync_lock() as competing:
            assert competing is False

    with retrieval._cross_process_index_sync_lock() as reacquired:
        assert reacquired is True

    with pg_engine.connect() as conn:
        lock_free = bool(
            conn.execute(
                text("SELECT pg_try_advisory_lock(:lock_key)"),
                {"lock_key": key},
            ).scalar()
        )
        conn.commit()
        assert lock_free is True
        conn.execute(text("SELECT pg_advisory_unlock(:lock_key)"), {"lock_key": key})
        conn.commit()


def test_pg_expression_indexes_are_usable_by_runtime_query_shapes(pg_engine):
    with pg_engine.connect() as conn:
        conn.execute(text("SET enable_seqscan=off"))
        fts_plan = "\n".join(
            str(row[0])
            for row in conn.execute(text(
                f'EXPLAIN SELECT id FROM "{PG_SCHEMA}"."{TABLE}" '
                "WHERE search_vector @@ plainto_tsquery('russian', 'vpn')"
            ))
        )
        trgm_plan = "\n".join(
            str(row[0])
            for row in conn.execute(text(
                f'EXPLAIN SELECT id FROM "{PG_SCHEMA}"."{TABLE}" '
                "WHERE lower(title || ' ' || content) %> 'падключение'"
            ))
        )

    assert "ix_test_ai_kb_chunks_fts_russian" in fts_plan
    assert "ix_test_ai_kb_chunks_trgm_lower" in trgm_plan


def test_pg_length_normalized_ranking_prefers_concise_title_match(adapter, pg_engine):
    repetitive_body = ("Сетевой диск и права доступа. " * 18) + "Дополнительный технический журнал без отношения к настройке."
    _seed(pg_engine, [
        _chunk("r-body-repetitive", "body-repetitive", "Общая инструкция поддержки", repetitive_body),
        _chunk("r-title-concise", "title-concise", "Настройка сетевого диска", "Проверьте права доступа перед подключением сетевого диска."),
    ])
    user = {"id": 2, "username": "user", "role": "viewer", "permissions": []}

    rows = adapter.retrieve(query="настройка сетевого диска права доступа", limit=3, current_user=user)

    assert [row["article_id"] for row in rows[:2]] == ["title-concise", "body-repetitive"]
    assert rows[0]["score_unit"] == "postgres_ts_rank_weighted_len2_v1"


def test_pg_weighted_ranking_prefers_title_match_at_controlled_length(adapter, pg_engine):
    def padded(value: str) -> str:
        filler = " Служебное примечание без ключевых слов запроса."
        return (value + filler * 20)[:700]

    _seed(pg_engine, [
        _chunk("r-body-equal-length", "body-equal-length", "Инструкция поддержки", padded("В разделе описаны настройка сетевого диска и права доступа. " * 3)),
        _chunk("r-title-equal-length", "title-equal-length", "Настройка сетевого диска", padded("Проверьте права доступа перед подключением сетевого диска.")),
    ])
    user = {"id": 2, "username": "user", "role": "viewer", "permissions": []}

    rows = adapter.retrieve(query="настройка сетевого диска права доступа", limit=3, current_user=user)

    assert [row["article_id"] for row in rows[:2]] == ["title-equal-length", "body-equal-length"]
    assert rows[0]["score_unit"] == "postgres_ts_rank_weighted_len2_v1"


def test_pg_natural_language_stopwords_do_not_break_fallback_coverage(adapter, pg_engine):
    _seed(pg_engine, [
        _chunk("r-wifi", "wifi", "Wi-Fi офис", "Подключение к корпоративной сети wifi в офисе."),
    ])
    user = {"id": 2, "username": "user", "role": "viewer", "permissions": []}

    rows = adapter.retrieve(query="что делать если не работает корпоративный wifi", limit=3, current_user=user)

    assert [row["article_id"] for row in rows] == ["wifi"]


def test_pg_exact_inventory_identifiers_do_not_cross_match(adapter, pg_engine):
    _seed(pg_engine, [
        _chunk("r-inv-hyphen", "inv-hyphen", "Переезд оборудования", "Перенос устройства ИНВ-88123 между кабинетами."),
        _chunk("r-inv-under", "inv-under", "Списание оборудования", "Осмотр устройства INV_88124 перед списанием."),
        _chunk("r-inv-long", "inv-long", "Резервное устройство", "Устройство ИНВ-881234 хранится на складе."),
        _chunk("r-inv-suffix", "inv-suffix", "Комплект оборудования", "Комплект ИНВ-88123-01 хранится отдельно."),
    ])
    user = {"id": 2, "username": "user", "role": "viewer", "permissions": []}

    hyphen_rows = adapter.retrieve(query="ИНВ-88123", limit=5, current_user=user)
    underscore_rows = adapter.retrieve(query="INV_88124", limit=5, current_user=user)
    numeric_rows = adapter.retrieve(query="88123", limit=5, current_user=user)

    assert [row["article_id"] for row in hyphen_rows] == ["inv-hyphen"]
    assert [row["article_id"] for row in underscore_rows] == ["inv-under"]
    assert [row["article_id"] for row in numeric_rows] == ["inv-hyphen"]


def test_pg_plain_year_does_not_disable_fallback_recall(adapter, pg_engine):
    _seed(pg_engine, [
        _chunk("r-forms", "forms", "Кадровые документы", "Как оформить отпуск для сотрудников."),
    ])
    user = {"id": 2, "username": "user", "role": "viewer", "permissions": []}

    rows = adapter.retrieve(query="как оформить отпуск в 2026 году", limit=3, current_user=user)

    assert [row["article_id"] for row in rows] == ["forms"]


def test_pg_acl_is_applied_before_limit_and_owner_private_is_visible(adapter, pg_engine):
    _seed(pg_engine, [
        _chunk(
            "r-private",
            "private",
            "Секретный VPN",
            "vpn vpn vpn vpn сервер сервер сервер приватная инструкция",
            visibility_scope="private",
            owner_user_id=2,
            created_by="owner",
        ),
        _chunk("r-global", "global", "Публичный VPN", "Общая инструкция vpn сервер"),
    ])
    other = {"id": 9, "username": "other", "role": "viewer", "permissions": []}
    owner = {"id": 2, "username": "owner", "role": "viewer", "permissions": []}

    other_rows = adapter.retrieve(query="vpn сервер", limit=1, current_user=other)
    assert [row["article_id"] for row in other_rows] == ["global"]
    anonymous_rows = adapter.retrieve(query="vpn сервер", limit=2, current_user=None)
    assert anonymous_rows == []
    owner_rows = adapter.retrieve(query="vpn сервер", limit=2, current_user=owner)
    assert {row["article_id"] for row in owner_rows} == {"private", "global"}


def test_pg_department_acl_matches_membership_and_manager_roles(adapter, pg_engine, monkeypatch):
    _seed(pg_engine, [
        _chunk(
            "r-dept",
            "dept",
            "Отдел VPN",
            "Отдельная инструкция vpn сервер",
            visibility_scope="department",
            department_id="dept-1",
        ),
        _chunk(
            "r-managers",
            "managers",
            "Руководители VPN",
            "Управленческая инструкция vpn сервер",
            visibility_scope="department_managers",
            department_id="dept-1",
        ),
    ])

    def _departments(user, *, roles=None):
        role_set = set(roles or [])
        if role_set == {DEPARTMENT_MANAGER_ROLE}:
            return {"dept-1"} if int(user.get("id") or 0) == 7 else set()
        return {"dept-1"} if int(user.get("id") or 0) in {6, 7} else set()

    monkeypatch.setattr(department_service, "get_user_department_ids", _departments)
    member = {"id": 6, "username": "member", "role": "viewer", "permissions": []}
    manager = {"id": 7, "username": "manager", "role": "viewer", "permissions": []}
    outsider = {"id": 8, "username": "outsider", "role": "viewer", "permissions": []}

    assert [row["article_id"] for row in adapter.retrieve(query="vpn сервер", limit=5, current_user=member)] == ["dept"]
    assert {row["article_id"] for row in adapter.retrieve(query="vpn сервер", limit=5, current_user=manager)} == {"dept", "managers"}
    assert adapter.retrieve(query="vpn сервер", limit=5, current_user=outsider) == []

def test_pg_retrieval_revalidates_authoritative_article_state(adapter, pg_engine, monkeypatch):
    article = {
        "id": "acl-stale",
        "title": "VPN сервер",
        "summary": "",
        "status": "published",
        "updated_at": "2026-10-02T00:00:00Z",
        "content": {},
        "attachments": [],
        "article_type": "runbook",
        "category": "network",
        "tags": [],
        "visibility_scope": "global",
        "owner_user_id": 1,
        "created_by": "admin",
        "department_id": "",
    }
    content_hash = retrieval_module._article_index_content_hash(article, None)
    with Session(pg_engine) as db:
        db.add(_chunk("r-acl-stale", "acl-stale", "VPN сервер", "Инструкция vpn сервер"))
        db.add(AppAiKbDocument(
            id="doc-acl-stale",
            kb_article_id="acl-stale",
            title="VPN сервер",
            status="published",
            content_hash=content_hash,
            payload_json="{}",
        ))
        db.commit()

    def _get_articles_by_ids(article_ids, current_user=None):
        if "acl-stale" not in set(article_ids or []):
            return {}
        if current_user is not None and not retrieval_module.can_view_kb_item(current_user, article):
            return {}
        return {"acl-stale": article}

    monkeypatch.setattr(retrieval_interface_module, "_authoritative_article_states", retrieval_module._authoritative_article_states)
    monkeypatch.setattr(retrieval_module.kb_service, "get_articles_by_ids", _get_articles_by_ids)
    monkeypatch.setattr(retrieval_module.kb_service, "resolve_effective_primary_attachment", lambda item: None)
    user = {"id": 2, "username": "user", "role": "viewer", "permissions": []}

    assert [row["article_id"] for row in adapter.retrieve(query="vpn сервер", limit=3, current_user=user)] == ["acl-stale"]

    article["visibility_scope"] = "private"
    article["owner_user_id"] = 99

    assert adapter.retrieve(query="vpn сервер", limit=3, current_user=user) == []
