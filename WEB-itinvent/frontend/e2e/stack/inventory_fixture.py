"""Local-only ITinvent catalog for exercising the real per-item writers.

SQLite does not emulate SQL Server lock hints. Translate only the dialect;
the production code still issues the history INSERT and the equipment UPDATE.
"""
import re
import sqlite3
from contextlib import closing, contextmanager


class _Cursor(sqlite3.Cursor):
    def execute(self, sql, parameters=()):
        sql = re.sub(r" WITH \((?:(?:UPDLOCK|TABLOCKX), )?HOLDLOCK\)", "", sql)
        top = re.search(r"SELECT TOP (\d+)\s+", sql, flags=re.I)
        if top:
            sql = sql.replace(top.group(), "SELECT ") + f" LIMIT {top.group(1)}"
        sql = sql.replace("ISNULL(", "IFNULL(").replace("GETDATE()", "CURRENT_TIMESTAMP")
        sql = sql.replace("NVARCHAR(MAX)", "TEXT")
        return super().execute(sql, parameters)


class _Connection(sqlite3.Connection):
    def cursor(self):
        return super().cursor(factory=_Cursor)


class InventoryFixture:
    def __init__(self, state_dir):
        self.path = state_dir / "test-inventory.db"
        with self.get_connection() as db:
            db.executescript("""
                CREATE TABLE ITEMS (ID INTEGER PRIMARY KEY, INV_NO REAL, SERIAL_NO, HW_SERIAL_NO, PART_NO,
                    EMPL_NO, BRANCH_NO, LOC_NO, STATUS_NO, TYPE_NO, MODEL_NO, CI_TYPE, QTY, DESCR,
                    IP_ADDRESS, MAC_ADDRESS, NETBIOS_NAME, DOMAIN_NAME, CH_DATE, CH_USER);
                CREATE TABLE OWNERS (OWNER_NO, OWNER_DISPLAY_NAME, OWNER_DEPT, OWNER_EMAIL, OWNER_LOGIN);
                CREATE TABLE CI_TYPES (TYPE_NO, CI_TYPE, TYPE_NAME);
                CREATE TABLE CI_MODELS (MODEL_NO, CI_TYPE, MODEL_NAME, VENDOR_NO);
                CREATE TABLE VENDORS (VENDOR_NO, VENDOR_NAME);
                CREATE TABLE BRANCHES (BRANCH_NO, BRANCH_NAME);
                CREATE TABLE LOCATIONS (LOC_NO, BRANCH_NO, DESCR);
                CREATE TABLE STATUS (STATUS_NO, DESCR);
                CREATE TABLE CI_HISTORY (HIST_ID INTEGER PRIMARY KEY, ITEM_ID, EMPL_NO_OLD, EMPL_NO_NEW,
                    BRANCH_NO_OLD, BRANCH_NO_NEW, LOC_NO_OLD, LOC_NO_NEW, STATUS_NO_OLD, STATUS_NO_NEW,
                    SERIAL_NO_OLD, SERIAL_NO_NEW, INV_NO_OLD, INV_NO_NEW, TYPE_NO_OLD, TYPE_NO_NEW,
                    MODEL_NO_OLD, MODEL_NO_NEW, CI_TYPE_OLD, CI_TYPE_NEW, COMP_NO_OLD, COMP_NO_NEW,
                    QTY_OLD, QTY_NEW, CH_DATE, CH_USER, CH_COMMENT);
                INSERT INTO STATUS VALUES (1, 'На складе'), (3, 'В эксплуатации');
                INSERT INTO BRANCHES VALUES (1, 'Север'), (2, 'Юг');
                INSERT INTO LOCATIONS VALUES (10, 1, 'Склад'), (15, 1, 'Кабинет 214'), (20, 2, 'Кабинет 214');
                INSERT INTO CI_MODELS VALUES (42, 1, 'Тестовый ноутбук', NULL);
                INSERT INTO CI_MODELS VALUES (43, 1, 'Принтер LaserJet', NULL);
                INSERT INTO ITEMS (ID, INV_NO, SERIAL_NO, EMPL_NO, BRANCH_NO, LOC_NO, STATUS_NO, MODEL_NO, CI_TYPE, QTY, DESCR)
                    VALUES (71, 9071, 'WORK-71', 77, 1, 10, 1, 42, 1, 1, 'Первая пометка'),
                           (72, 9072, 'WORK-72', 77, 1, 10, 1, 43, 1, 1, 'Первая пометка');
                INSERT INTO CI_TYPES VALUES (7, 4, 'Картридж');
                INSERT INTO CI_MODELS VALUES (54, 4, 'Пробный TN-54', NULL);
                INSERT INTO ITEMS (ID, INV_NO, TYPE_NO, MODEL_NO, CI_TYPE, BRANCH_NO, LOC_NO, QTY)
                    VALUES (61, 9061, 7, 54, 4, 1, 10, 8), (62, 9062, 7, 54, 4, 2, 20, 0),
                           (63, 9063, 7, 54, 4, 1, 10, 5);
                INSERT INTO OWNERS VALUES (77, 'Тестовый сотрудник', NULL, NULL, 'source'),
                    (78, 'Тестовый получатель', 'ИТ', NULL, 'target'),
                    (79, 'Тестовый получатель', 'Склад', NULL, 'other');
            """)
            db.executemany("""
                INSERT INTO ITEMS (ID, INV_NO, SERIAL_NO, EMPL_NO, BRANCH_NO, LOC_NO, STATUS_NO, MODEL_NO, CI_TYPE, QTY)
                VALUES (?, ?, ?, 77, 1, 10, 1, 42, 1, 1)
            """, [(i, 8100 + i, f"LOCAL-{i}") for i in range(1, 16)])

    @contextmanager
    def get_connection(self):
        with closing(sqlite3.connect(self.path, factory=_Connection)) as db, db:
            db.create_function("CHARINDEX", 2, lambda part, text: text.find(part) + 1 if text is not None else None)
            db.create_function("LOWER", 1, lambda value: str(value).lower() if value is not None else None)
            yield db

    def execute_query(self, sql, params=()):
        if "INFORMATION_SCHEMA.COLUMNS" in sql:
            return [{"ok": 1}] if "LOCATIONS" in sql else []
        with self.get_connection() as db:
            db.row_factory = sqlite3.Row
            return [dict(row) for row in db.cursor().execute(sql, params)]
