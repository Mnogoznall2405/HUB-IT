from __future__ import annotations

import re
import sqlite3
import sys
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
WEB_ROOT = ROOT / "WEB-itinvent"
if str(WEB_ROOT) not in sys.path:
    sys.path.insert(0, str(WEB_ROOT))

from backend.database import queries as db_queries  # noqa: E402
from backend.database.equipment_act_history_reads import search_equipment_acts  # noqa: E402


class FakeDB:
    def __init__(self, responses=None):
        self.calls = []
        self._responses = list(responses or [])

    def execute_query(self, query, params=None):
        self.calls.append((query, tuple(params or ())))
        return self._responses.pop(0) if self._responses else []


def test_search_equipment_acts_falls_back_to_latest_feed_for_short_query():
    fake_db = FakeDB()

    def fake_get_db(db_id=None):
        return fake_db

    result = search_equipment_acts("a", db_id="main", get_db_fn=fake_get_db)

    assert result == {"query": "", "total": 0, "acts": [], "truncated": False}
    assert len(fake_db.calls) == 1
    assert "LIKE ?" not in fake_db.calls[0][0]
    assert fake_db.calls[0][1] == ()


def test_search_equipment_acts_matches_doc_number_and_enriches_type_name(monkeypatch):
    search_rows = [
        {
            "doc_no": 501,
            "doc_number": "Акт перемещения 501",
            "doc_date": "2026-01-10",
            "TYPE_NO": 7,
            "branch_name": "MSK",
            "location_name": "Office",
            "employee_name": "Иванов И.И.",
            "item_id": 11,
            "inv_no": "1001",
            "serial_no": "SN-1",
            "model_name": "HP 400",
        }
    ]
    fake_db = FakeDB(
        [
            search_rows,
            [{"ref_table": "DOC_TYPES", "ref_column": "TYPE_NO"}],
            [{"has_type_name": 1, "has_descr": 0}],
            [{"type_no": 7, "type_name": "Акт перемещения"}],
            [{"doc_no": 501}],
        ]
    )

    def fake_get_db(db_id=None):
        return fake_db

    result = search_equipment_acts("перемещ", db_id="main", get_db_fn=fake_get_db)

    assert result["query"] == "перемещ"
    assert result["total"] == 1
    assert result["acts"][0]["doc_no"] == 501
    assert result["acts"][0]["type_name"] == "Акт перемещения"
    assert result["acts"][0]["has_file"] is True
    assert result["acts"][0]["items"] == [
        {
            "item_id": 11,
            "inv_no": "1001",
            "serial_no": "SN-1",
            "model_name": "HP 400",
        }
    ]

    search_query, search_params = fake_db.calls[0]
    assert search_params == ("%перемещ%", "%перемещ%")
    where_sql = search_query.split("WHERE", 1)[1]
    assert "DOC_NUMBER" in where_sql
    assert "OWNER_DISPLAY_NAME" in where_sql
    assert "CAST(i.INV_NO" not in where_sql
    assert "i.SERIAL_NO" not in where_sql
    assert "FROM DOCS d" in search_query
    assert "INNER JOIN DOCS_LIST dl" in search_query
    assert "NOT LIKE N'%аннулир%'" not in search_query


def test_search_equipment_acts_groups_multiple_items_for_one_act(monkeypatch):
    search_rows = [
        {
            "doc_no": 900,
            "doc_number": "Акт 900",
            "doc_date": "2026-02-01",
            "TYPE_NO": 3,
            "branch_name": "SPB",
            "location_name": "Floor 2",
            "employee_name": "Петров П.П.",
            "item_id": 21,
            "inv_no": "2002",
            "serial_no": "SN-A",
            "model_name": "Dell 7090",
        },
        {
            "doc_no": 900,
            "doc_number": "Акт 900",
            "doc_date": "2026-02-01",
            "TYPE_NO": 3,
            "branch_name": "SPB",
            "location_name": "Floor 2",
            "employee_name": "Петров П.П.",
            "item_id": 22,
            "inv_no": "2003",
            "serial_no": "SN-B",
            "model_name": "Dell 7090",
        },
    ]
    fake_db = FakeDB([search_rows, [], [{"doc_no": 900}]])

    def fake_get_db(db_id=None):
        return fake_db

    result = search_equipment_acts("Петров", db_id="archive", get_db_fn=fake_get_db)

    assert result["total"] == 1
    assert len(result["acts"][0]["items"]) == 2
    assert {item["inv_no"] for item in result["acts"][0]["items"]} == {"2002", "2003"}

    search_query, search_params = fake_db.calls[0]
    assert search_params == ("%петров%", "%петров%")
    assert "OWNER_DISPLAY_NAME" in search_query


def test_search_equipment_acts_supports_numeric_doc_no_lookup():
    fake_db = FakeDB([[], []])

    def fake_get_db(db_id=None):
        return fake_db

    search_equipment_acts("12345", db_id="main", get_db_fn=fake_get_db)

    _, search_params = fake_db.calls[0]
    assert search_params[:2] == ("%12345%", "%12345%")
    assert 12345 in search_params


def test_queries_wrapper_delegates_to_act_history_search(monkeypatch):
    calls = []

    def fake_search(q, *, limit=50, db_id=None, get_db_fn=None):
        calls.append((q, limit, db_id))
        return {"query": q, "total": 0, "acts": [], "truncated": False}

    monkeypatch.setattr(
        "backend.database.queries._act_history_search_equipment_acts",
        fake_search,
    )

    result = db_queries.search_equipment_acts("акт 10", limit=25, db_id="main")

    assert result["query"] == "акт 10"
    assert calls == [("акт 10", 25, "main")]


class SQLiteSearchDB:
    def __init__(self, connection):
        self.connection = connection

    def execute_query(self, query, params=None):
        if not re.match(r"\s*SELECT\s+TOP\s+\d+", query, flags=re.IGNORECASE):
            return []
        sql, limit = self._translate_select_top(query)
        cursor = self.connection.execute(sql, tuple(params or ()))
        columns = [column[0] for column in cursor.description]
        return [dict(zip(columns, row)) for row in cursor.fetchall()[:limit]]

    @staticmethod
    def _translate_select_top(query):
        match = re.match(r"\s*SELECT\s+TOP\s+(\d+)\s+", query, flags=re.IGNORECASE)
        limit = int(match.group(1))
        sql = "SELECT " + query[match.end() :]
        sql = sql.replace("N'", "'")
        return f"{sql}\nLIMIT {limit}", limit


def make_file_marked_act_db():
    connection = sqlite3.connect(":memory:")
    connection.create_function("lower", 1, lambda value: None if value is None else str(value).lower())
    connection.executescript(
        """
        CREATE TABLE DOCS (
            DOC_NO INTEGER PRIMARY KEY,
            DOC_NUMBER TEXT,
            ADDINFO TEXT,
            DOC_DATE TEXT,
            TYPE_NO INTEGER,
            BRANCH_NO INTEGER,
            LOC_NO INTEGER,
            EMPL_NO INTEGER
        );
        CREATE TABLE DOCS_LIST (
            DOC_NO INTEGER,
            ITEM_ID INTEGER,
            CI_TYPE INTEGER
        );
        CREATE TABLE ITEMS (
            ID INTEGER PRIMARY KEY,
            CI_TYPE INTEGER,
            INV_NO TEXT,
            SERIAL_NO TEXT,
            MODEL_NO INTEGER,
            BRANCH_NO INTEGER
        );
        CREATE TABLE FILES (
            ITEM_ID INTEGER,
            CI_TYPE INTEGER,
            FILE_NAME TEXT
        );
        CREATE TABLE OWNERS (
            OWNER_NO INTEGER PRIMARY KEY,
            OWNER_DISPLAY_NAME TEXT
        );
        CREATE TABLE BRANCHES (
            BRANCH_NO INTEGER PRIMARY KEY,
            BRANCH_NAME TEXT
        );
        CREATE TABLE LOCATIONS (
            LOC_NO INTEGER PRIMARY KEY,
            DESCR TEXT
        );
        CREATE TABLE CI_MODELS (
            CI_TYPE INTEGER,
            MODEL_NO INTEGER,
            MODEL_NAME TEXT
        );
        """
    )
    connection.executemany(
        "INSERT INTO BRANCHES (BRANCH_NO, BRANCH_NAME) VALUES (?, ?)",
        [(1, "Allowed"), (2, "Disallowed")],
    )
    connection.executemany(
        "INSERT INTO LOCATIONS (LOC_NO, DESCR) VALUES (?, ?)",
        [(10, "Office"), (20, "Remote")],
    )
    connection.executemany(
        "INSERT INTO OWNERS (OWNER_NO, OWNER_DISPLAY_NAME) VALUES (?, ?)",
        [(100, "Иванов И.И."), (200, "Петров П.П.")],
    )
    connection.execute(
        "INSERT INTO CI_MODELS (CI_TYPE, MODEL_NO, MODEL_NAME) VALUES (1, 5, 'Dell 7090')"
    )
    connection.executemany(
        """
        INSERT INTO DOCS (DOC_NO, DOC_NUMBER, ADDINFO, DOC_DATE, TYPE_NO, BRANCH_NO, LOC_NO, EMPL_NO)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        """,
        [
            (1827, "639", "", "2024-01-10", 1, 1, 10, 100),
            (1830, "Акт 1639", "", "2024-02-10", 1, 1, 10, 100),
            (1900, "639", "", "2024-03-01", 1, 1, 10, 100),
            (1901, "639", "", "2024-03-02", 1, 1, 10, 100),
            (1828, "639", "", "2024-01-20", 1, 2, 20, 200),
        ],
    )
    connection.executemany(
        """
        INSERT INTO ITEMS (ID, CI_TYPE, INV_NO, SERIAL_NO, MODEL_NO, BRANCH_NO)
        VALUES (?, 1, ?, ?, 5, ?)
        """,
        [
            (11, "INV-639", "SN-639", 1),
            (12, "INV-1639", "SN-1639", 1),
            (13, "INV-UNMARKED", "SN-UNMARKED", 1),
            (14, "INV-NO-FILE", "SN-NO-FILE", 1),
            (15, "INV-DISALLOWED", "SN-DISALLOWED", 2),
        ],
    )
    connection.executemany(
        "INSERT INTO DOCS_LIST (DOC_NO, ITEM_ID, CI_TYPE) VALUES (?, ?, 1)",
        [(1827, 11), (1830, 12), (1900, 13), (1901, 14), (1828, 15)],
    )
    connection.executemany(
        "INSERT INTO FILES (ITEM_ID, CI_TYPE, FILE_NAME) VALUES (?, ?, ?)",
        [
            (1827, 10, "Акт 639.pdf"),
            (1828, 10, "Акт 639.pdf"),
            (1900, 9, "Акт 639.pdf"),
        ],
    )
    connection.commit()
    return connection


def run_file_marked_act_search(*, limit, branch_nos):
    db = SQLiteSearchDB(make_file_marked_act_db())
    return search_equipment_acts(
        "639",
        limit=limit,
        db_id="main",
        branch_nos=branch_nos,
        get_db_fn=lambda db_id=None: db,
    )


def test_numeric_search_finds_file_marked_exact_act_before_newer_partial_match():
    exact_only = run_file_marked_act_search(limit=1, branch_nos=[1])

    assert exact_only["total"] == 1
    assert exact_only["acts"][0]["doc_no"] == 1827
    assert exact_only["acts"][0]["doc_number"] == "639"
    assert [item["inv_no"] for item in exact_only["acts"][0]["items"]] == ["INV-639"]

    wider = run_file_marked_act_search(limit=10, branch_nos=[1])

    assert [act["doc_no"] for act in wider["acts"]] == [1827, 1830]
    assert [act["doc_number"] for act in wider["acts"]] == ["639", "Акт 1639"]


def test_numeric_file_marked_search_denies_empty_branch_scope():
    result = run_file_marked_act_search(limit=10, branch_nos=[])

    assert result["total"] == 0
    assert result["acts"] == []
