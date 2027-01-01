"""Идентичность Core-выборок AppInventoryStore прежним ORM-путям (SQLite и временная PostgreSQL).

Оракул: тот же запрос через ORM-сущности и тот же построитель payload (_row_payload), а для
list_sql_contexts — прежняя ORM-выборка с построением словаря контекста. Сценарии: скрытые хосты,
hidden_only, хосты без MAC (ключ по hostname), контексты без inv_no (не привязка), контексты
другой БД и выборка по набору хостов.
"""
from __future__ import annotations

from pathlib import Path

import pytest
from sqlalchemy import event, or_, select, text
from sqlalchemy.orm import sessionmaker

from test_equipment_pg_reads import engine  # noqa: F401 - isolated PostgreSQL fixture

from backend.appdb.db import app_session
from backend.appdb.inventory_store import AppInventoryStore, _normalize_mac, _normalize_text
from backend.appdb.models import AppInventoryHost, AppInventoryHostSqlContext


def _host_payload(index: int, *, mac: str, hostname: str) -> dict:
    return {
        "mac_address": mac,
        "hostname": hostname,
        "user_login": f"user{index}",
        "user_full_name": f"Сотрудник {index}",
        "ip_primary": f"10.0.0.{index}",
        "report_type": "full_snapshot",
        "last_seen_at": 1_710_000_000 + index,
        "os_name": "Windows 11 Pro",
        "hardware": {"cpu": f"CPU{index}"},
    }


def _seed(store: AppInventoryStore) -> None:
    for index in range(1, 5):
        store.upsert_host(_host_payload(index, mac=f"AA-BB-CC-DD-EE-0{index}", hostname=f"PC-0{index}"))
    store.upsert_host(_host_payload(9, mac="", hostname="NOMAC-PC"))
    store.set_host_hidden("AA-BB-CC-DD-EE-02", hidden=True, hidden_by="admin")

    store.bind_sql_context_row(
        mac_address="AA-BB-CC-DD-EE-01",
        hostname="PC-01",
        db_id="DB1",
        context={"inv_no": "INV-1", "branch_name": "Tyumen", "branch_no": "101", "employee_name": "Иванов"},
    )
    store.bind_sql_context_row(
        mac_address="AA-BB-CC-DD-EE-02",
        hostname="PC-02",
        db_id="DB1",
        context={"inv_no": "INV-2", "branch_name": "Moscow"},
    )
    store.bind_sql_context_row(
        mac_address="AA-BB-CC-DD-EE-03",
        hostname="PC-03",
        db_id="DB2",
        context={"inv_no": "INV-3", "branch_name": "Kazan", "model_name": "HP"},
    )
    # Контекст без inv_no: строка есть, но привязкой не считается.
    store.upsert_sql_context(
        mac_address="AA-BB-CC-DD-EE-04",
        hostname="PC-04",
        db_id="DB1",
        context={"branch_name": "Tyumen"},
    )


def _oracle_hosts(url: str, *, host_keys=None, include_hidden=False, hidden_only=False) -> list[dict]:
    with app_session(url) as session:
        stmt = select(AppInventoryHost).order_by(AppInventoryHost.mac_address.asc())
        if host_keys is not None:
            normalized = [_normalize_mac(item) or str(item or "").strip().lower() for item in host_keys]
            normalized = [item for item in normalized if item]
            if not normalized:
                return []
            stmt = stmt.where(AppInventoryHost.mac_address.in_(normalized))
        if hidden_only:
            stmt = stmt.where(AppInventoryHost.hidden_at.is_not(None))
        elif not include_hidden:
            stmt = stmt.where(AppInventoryHost.hidden_at.is_(None))
        rows = session.scalars(stmt).all()
        return [AppInventoryStore._row_payload(row) for row in rows]


def _oracle_sql_contexts(url: str, *, hosts: list[dict], db_ids: list[str]) -> dict:
    normalized_db_ids = [_normalize_text(item) for item in db_ids if _normalize_text(item)]
    macs: list[str] = []
    hostnames: list[str] = []
    for host in hosts:
        mac = _normalize_mac(host.get("mac_address"))
        hostname = _normalize_text(host.get("hostname")).lower()
        if mac and mac not in macs:
            macs.append(mac)
        if hostname and hostname not in hostnames:
            hostnames.append(hostname)
    filters = []
    if macs:
        filters.append(AppInventoryHostSqlContext.mac_address.in_(macs))
    if hostnames:
        filters.append(AppInventoryHostSqlContext.hostname.in_(hostnames))
    with app_session(url) as session:
        rows = session.scalars(
            select(AppInventoryHostSqlContext)
            .where(AppInventoryHostSqlContext.db_id.in_(normalized_db_ids))
            .where(AppInventoryHostSqlContext.inventory_inv_no.isnot(None))
            .where(AppInventoryHostSqlContext.inventory_inv_no != "")
            .where(or_(*filters))
            .order_by(AppInventoryHostSqlContext.updated_at.desc())
        ).all()
    contexts: dict = {}
    for row in rows:
        mac = _normalize_mac(row.mac_address)
        hostname = _normalize_text(row.hostname).lower()
        db_id = _normalize_text(row.db_id)
        if not db_id:
            continue
        payload = {
            "branch_no": row.branch_no,
            "branch_name": row.branch_name,
            "location_name": row.location_name,
            "employee_name": row.employee_name,
            "inv_no": row.inventory_inv_no,
            "model_name": row.inventory_model_name,
            "ip_address": row.ip_address,
        }
        for key in ((mac, hostname, db_id), (mac, "", db_id), ("", hostname, db_id)):
            if (key[0] or key[1]) and key not in contexts:
                contexts[key] = payload
    return contexts


def test_list_hosts_core_select_matches_orm_rows_for_visibility_modes(temp_dir):
    url = f"sqlite:///{(Path(temp_dir) / 'parity_hosts.db').as_posix()}"
    store = AppInventoryStore(database_url=url)
    _seed(store)

    assert store.list_hosts() == _oracle_hosts(url)
    assert store.list_hosts(include_hidden=True) == _oracle_hosts(url, include_hidden=True)
    assert store.list_hosts(hidden_only=True) == _oracle_hosts(url, hidden_only=True)
    keys = ["aa-bb-cc-dd-ee-03", "AA-BB-CC-DD-EE-02", "missing"]
    assert store.list_hosts(keys, include_hidden=True) == _oracle_hosts(url, host_keys=keys, include_hidden=True)
    hidden_row = store.list_hosts(hidden_only=True)[0]
    assert hidden_row["is_hidden"] is True and hidden_row["hidden_by"] == "admin"


def test_list_sql_contexts_core_select_matches_orm_for_bound_rows_only(temp_dir):
    url = f"sqlite:///{(Path(temp_dir) / 'parity_contexts.db').as_posix()}"
    store = AppInventoryStore(database_url=url)
    _seed(store)
    hosts = store.list_hosts(include_hidden=True) + [{"mac_address": "", "hostname": "pc-04"}]

    for db_ids in (["DB1"], ["DB1", "DB2"], ["DB2"]):
        actual = store.list_sql_contexts(hosts=hosts, db_ids=db_ids)
        assert actual == _oracle_sql_contexts(url, hosts=hosts, db_ids=db_ids), db_ids

    contexts = store.list_sql_contexts(hosts=hosts, db_ids=["DB1"])
    assert ("AABBCCDDEE01", "pc-01", "DB1") in contexts
    assert ("AABBCCDDEE04", "pc-04", "DB1") not in contexts, "контекст без inv_no не привязка"


@pytest.fixture(scope="module")
def context_engine(engine):
    with engine.begin() as conn:
        conn.execute(text("CREATE SCHEMA app"))
        AppInventoryHostSqlContext.__table__.create(conn)
        conn.execute(text("""
            INSERT INTO app.inventory_host_sql_contexts (mac_address,hostname,db_id,inventory_inv_no,updated_at)
            SELECT lpad(n::text,12,'0'), 'pc-' || n, db, 'inv-' || n, '2026-03-01'
            FROM generate_series(1,1000) n CROSS JOIN (VALUES ('DB1'),('DB2')) catalogs(db)
        """))
        conn.execute(text("""
            INSERT INTO app.inventory_host_sql_contexts (mac_address,hostname,db_id,inventory_inv_no,updated_at) VALUES
                ('000000000001','retired','DB1','old','2025-03-01'),
                ('','pc-1','DB1','', '2026-04-01'),
                ('AA','shared','DB1','one','2026-04-01'),
                ('BB','shared','DB1','two','2026-04-01')
        """))
    return engine


@pytest.fixture
def context_store(context_engine, monkeypatch):
    from backend.appdb import db

    factory = sessionmaker(bind=context_engine, expire_on_commit=False)
    monkeypatch.setattr(db, "get_app_session_factory", lambda url: factory)
    return AppInventoryStore()


@pytest.mark.parametrize("size", [1, 50, 200])
def test_context_page_fetches_only_matching_bindings(context_engine, context_store, size):
    hosts = [{"mac_address": f"{i:012d}", "hostname": f"PC-{i}"} for i in range(1, size + 1)]
    counts = []

    def trace(conn, cursor, statement, params, context, many):
        if "inventory_host_sql_contexts" in statement:
            counts.append(cursor.rowcount)

    event.listen(context_engine, "after_cursor_execute", trace)
    try:
        result = context_store.list_sql_contexts(hosts=hosts, db_ids=["DB1"])
    finally:
        event.remove(context_engine, "after_cursor_execute", trace)
    assert result == _oracle_sql_contexts(None, hosts=hosts, db_ids=["DB1"])
    assert result[("000000000001", "", "DB1")]["inv_no"] == "inv-1"
    assert result[("", "retired", "DB1")]["inv_no"] == "old"
    assert counts == [size + 1]  # The previous hostname matches the same MAC.


def test_context_page_keeps_full_list_alias_choice_and_handles_bad_inputs(context_store):
    hosts = [{"hostname": "SHARED"}, {"mac_address": "00:00:00:00:00:01"}, {"hostname": "pc-2"}]
    fleet = hosts + [{"hostname": f"not-bound-{i}"} for i in range(1000)]
    expected = context_store.list_sql_contexts(hosts=fleet, db_ids=["DB1", "DB2"])
    assert expected[("", "shared", "DB1")]["inv_no"] in {"one", "two"}
    assert context_store.list_sql_contexts(hosts=hosts, db_ids=["DB1", "DB2"]) == expected
    dirty = [None, {}, {"mac_address": "bad\x00mac", "hostname": "pc-2"}, {"hostname": "bad\ud800"}]
    assert context_store.list_sql_contexts(hosts=dirty, db_ids=["DB1"]) == {
        key: value for key, value in expected.items() if key[2] == "DB1" and value["inv_no"] == "inv-2"
    }


def test_snapshot_and_change_events_commit_together_or_not_at_all(temp_dir):
    # A snapshot accepted without its diff cannot be repaired later: the next report diffs against it.
    url = f"sqlite:///{Path(temp_dir).as_posix()}/snapshot_events.db"
    store = AppInventoryStore(database_url=url)
    mac = "AA-BB-CC-DD-EE-77"
    event = {
        "event_id": "evt-1",
        "detected_at": 1_710_000_100,
        "mac_address": mac,
        "hostname": "PC-77",
        "change_types": ["cpu"],
    }

    broken = {**event, "event_id": "evt-bad", "detected_at": "not-a-number"}
    try:
        store.upsert_host(_host_payload(7, mac=mac, hostname="PC-77"), change_events=[event, broken])
    except (TypeError, ValueError):
        pass
    assert store.list_change_events() == []
    assert store.get_host(mac) is None  # the snapshot was rolled back with the failed events

    assert store.upsert_host(_host_payload(7, mac=mac, hostname="PC-77"), change_events=[event]) is True
    assert [row["event_id"] for row in store.list_change_events()] == ["evt-1"]
    assert store.get_host(mac) is not None
