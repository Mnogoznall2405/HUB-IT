"""
Persistent reminders for uploading signed transfer acts.
"""
from __future__ import annotations

import json
import logging
import sqlite3
import uuid
from datetime import datetime, timezone
from pathlib import Path
from threading import RLock
from typing import Any, Optional
from urllib.parse import urlencode

from sqlalchemy import inspect, text as sql_text
from sqlalchemy.exc import SQLAlchemyError

from backend.appdb.db import get_app_database_url, get_app_engine, initialize_app_schema, is_app_database_configured
from backend.appdb.sql_compat import SqlAlchemyCompatConnection
from backend.config import config
from backend.db_schema import schema_name
from local_store import get_local_store

from backend.services.app_settings_service import app_settings_service
from backend.services.hub_service import hub_service, inventory_upload_summary
from backend.services.transfer_service import get_act_record

logger = logging.getLogger(__name__)


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _normalize_text(value: Any, default: str = "") -> str:
    text = str(value or "").strip()
    return text or default


def _normalize_name(value: Any) -> str:
    return _normalize_text(value).lower()


def _normalize_inv_nos(values: Any) -> list[str]:
    result: list[str] = []
    for raw in values or []:
        token = _normalize_text(raw)
        if token and token not in result:
            result.append(token)
    return result


def _normalized_inv_signature(values: Any) -> tuple[str, ...]:
    return tuple(sorted(_normalize_inv_nos(values), key=lambda item: item.lower()))


_REMINDER_REQUIRED_COLUMNS = {
    "equipment_transfer_act_reminders": {
        "reminder_id",
        "task_id",
        "db_id",
        "assignee_user_id",
        "controller_user_id",
        "created_by_user_id",
        "new_employee_no",
        "new_employee_name",
        "status",
        "created_at",
        "updated_at",
        "completed_at",
    },
    "equipment_transfer_act_reminder_groups": {
        "id",
        "reminder_id",
        "generated_act_id",
        "old_employee_name",
        "inv_nos_json",
        "equipment_count",
        "matched_doc_no",
        "matched_doc_number",
        "completed_at",
    },
}


_REMINDER_REQUIRED_INDEXES = {
    "equipment_transfer_act_reminders": {
        "idx_equipment_transfer_act_reminders_task_id",
        "idx_equipment_transfer_act_reminders_assignee_status",
        "idx_equipment_transfer_act_reminders_db_status",
    },
    "equipment_transfer_act_reminder_groups": {
        "idx_equipment_transfer_act_reminder_groups_reminder",
    },
}


class TransferActReminderSchemaConfigurationError(RuntimeError):
    """Raised when production transfer reminder schema is not migration-ready."""


class TransferActReminderService:
    _REMINDERS_TABLE = "equipment_transfer_act_reminders"
    _GROUPS_TABLE = "equipment_transfer_act_reminder_groups"
    _TASKS_TABLE = "hub_tasks"

    def __init__(self, *, database_url: str | None = None) -> None:
        self.inventory_engine = None
        explicit_database_url = str(database_url or "").strip() or None
        self._database_url = get_app_database_url(explicit_database_url) if (explicit_database_url or is_app_database_configured()) else None
        self._use_app_db = bool(self._database_url)
        self.store = None if self._use_app_db else get_local_store()
        self.db_path = None if self.store is None else Path(self.store.db_path)
        self.data_dir = (
            (Path(__file__).resolve().parents[3] / "data")
            if self.store is None
            else Path(self.store.data_dir)
        )
        self._app_schema = schema_name("app", self._database_url)
        self._lock = RLock()
        if self._use_app_db and self._database_url:
            initialize_app_schema(self._database_url)
        self._ensure_schema()

    def _connect(self) -> sqlite3.Connection:
        if self._use_app_db and self._database_url:
            return SqlAlchemyCompatConnection(
                get_app_engine(self._database_url),
                table_names={*self._reminder_table_names(), self._TASKS_TABLE},
                schema=self._app_schema,
            )
        conn = sqlite3.connect(str(self.db_path), timeout=30, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        return conn

    def _reminder_table_names(self) -> set[str]:
        return {
            self._REMINDERS_TABLE,
            self._GROUPS_TABLE,
        }

    def _is_production_postgres_app_db(self, engine=None) -> bool:
        if not (self._use_app_db and self._database_url and config.app.is_production):
            return False
        resolved_engine = engine or get_app_engine(self._database_url)
        return str(resolved_engine.dialect.name).lower() == "postgresql"

    def _verify_production_schema(self, engine) -> None:
        try:
            inspector = inspect(engine)
            schema = self._app_schema
            missing_tables = sorted(
                table_name
                for table_name in self._reminder_table_names()
                if not inspector.has_table(table_name, schema=schema)
            )
            missing_columns: list[str] = []
            missing_indexes: list[str] = []
            for table_name, required_columns in _REMINDER_REQUIRED_COLUMNS.items():
                if table_name in missing_tables:
                    continue
                existing_columns = {
                    _normalize_text(column.get("name")).lower()
                    for column in inspector.get_columns(table_name, schema=schema)
                }
                for column_name in sorted(required_columns):
                    if column_name.lower() not in existing_columns:
                        missing_columns.append(f"{table_name}.{column_name}")
            for table_name, required_indexes in _REMINDER_REQUIRED_INDEXES.items():
                if table_name in missing_tables:
                    continue
                existing_indexes = {
                    _normalize_text(index.get("name")).lower()
                    for index in inspector.get_indexes(table_name, schema=schema)
                }
                for index_name in sorted(required_indexes):
                    if index_name.lower() not in existing_indexes:
                        missing_indexes.append(f"{table_name}.{index_name}")
        except TransferActReminderSchemaConfigurationError:
            raise
        except Exception as exc:
            raise TransferActReminderSchemaConfigurationError(
                "Production transfer act reminder schema could not be inspected; "
                "verify APP_DATABASE_URL and backend Alembic migrations."
            ) from exc

        if missing_tables or missing_columns or missing_indexes:
            details: list[str] = []
            if missing_tables:
                details.append("missing tables: " + ", ".join(missing_tables))
            if missing_columns:
                details.append("missing columns: " + ", ".join(missing_columns))
            if missing_indexes:
                details.append("missing indexes: " + ", ".join(missing_indexes))
            raise TransferActReminderSchemaConfigurationError(
                "Production transfer act reminder schema is incomplete; "
                "run backend Alembic migrations before startup. "
                + "; ".join(details)
            )

    def _ensure_schema(self) -> None:
        if self._use_app_db and self._database_url:
            engine = get_app_engine(self._database_url)
            if self._is_production_postgres_app_db(engine):
                self._verify_production_schema(engine)
                return

        with self._lock, self._connect() as conn:
            conn.executescript(
                f"""
                CREATE TABLE IF NOT EXISTS {self._REMINDERS_TABLE} (
                    reminder_id TEXT PRIMARY KEY,
                    task_id TEXT NOT NULL,
                    db_id TEXT NULL,
                    assignee_user_id INTEGER NOT NULL,
                    controller_user_id INTEGER NOT NULL,
                    created_by_user_id INTEGER NOT NULL,
                    new_employee_no TEXT NULL,
                    new_employee_name TEXT NOT NULL DEFAULT '',
                    status TEXT NOT NULL DEFAULT 'open',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    completed_at TEXT NULL
                );
                CREATE TABLE IF NOT EXISTS {self._GROUPS_TABLE} (
                    id TEXT PRIMARY KEY,
                    reminder_id TEXT NOT NULL,
                    generated_act_id TEXT NULL,
                    old_employee_name TEXT NOT NULL DEFAULT '',
                    inv_nos_json TEXT NOT NULL DEFAULT '[]',
                    equipment_count INTEGER NOT NULL DEFAULT 0,
                    matched_doc_no INTEGER NULL,
                    matched_doc_number TEXT NULL,
                    completed_at TEXT NULL
                );
                CREATE UNIQUE INDEX IF NOT EXISTS idx_{self._REMINDERS_TABLE}_task_id
                    ON {self._REMINDERS_TABLE}(task_id);
                CREATE INDEX IF NOT EXISTS idx_{self._REMINDERS_TABLE}_assignee_status
                    ON {self._REMINDERS_TABLE}(assignee_user_id, status, updated_at DESC);
                CREATE INDEX IF NOT EXISTS idx_{self._REMINDERS_TABLE}_db_status
                    ON {self._REMINDERS_TABLE}(db_id, status, updated_at DESC);
                CREATE INDEX IF NOT EXISTS idx_{self._GROUPS_TABLE}_reminder
                    ON {self._GROUPS_TABLE}(reminder_id);
                """
            )
            conn.commit()

    @staticmethod
    def _json_dump(value: Any) -> str:
        return json.dumps(value, ensure_ascii=False)

    @staticmethod
    def _json_load_list(value: Any) -> list[Any]:
        if isinstance(value, list):
            return value
        text = _normalize_text(value)
        if not text:
            return []
        try:
            loaded = json.loads(text)
        except Exception:
            return []
        return loaded if isinstance(loaded, list) else []

    @staticmethod
    def _actor_dict(user: Any) -> dict[str, Any]:
        return {
            "id": int(getattr(user, "id", 0) or 0),
            "username": _normalize_text(getattr(user, "username", "")),
            "full_name": _normalize_text(getattr(user, "full_name", "")) or _normalize_text(getattr(user, "username", "")),
            "role": _normalize_text(getattr(user, "role", "")),
        }

    @staticmethod
    def _serialize_group_row(row: sqlite3.Row | dict[str, Any]) -> dict[str, Any]:
        item = dict(row)
        inv_nos = _normalize_inv_nos(TransferActReminderService._json_load_list(item.get("inv_nos_json")))
        return {
            "id": _normalize_text(item.get("id")),
            "generated_act_id": _normalize_text(item.get("generated_act_id")) or None,
            "old_employee_name": _normalize_text(item.get("old_employee_name")),
            "inv_nos": inv_nos,
            "equipment_count": int(item.get("equipment_count") or len(inv_nos) or 0),
            "matched_doc_no": int(item.get("matched_doc_no")) if item.get("matched_doc_no") not in (None, "") else None,
            "matched_doc_number": _normalize_text(item.get("matched_doc_number")) or None,
            "completed_at": _normalize_text(item.get("completed_at")) or None,
        }

    def _build_upload_url(self, *, reminder_id: str, task_id: str, db_id: Optional[str]) -> str:
        params = {
            "upload_act": "1",
            "reminder_id": reminder_id,
            "source_task_id": task_id,
        }
        if _normalize_text(db_id):
            params["db_id"] = _normalize_text(db_id)
        return f"/database?{urlencode(params)}"

    def _build_task_description(
        self,
        *,
        new_employee_name: str,
        transferred_items: list[dict[str, Any]],
        groups: list[dict[str, Any]],
    ) -> str:
        total_items = len(transferred_items)
        lines = [
            "Нужно загрузить подписанный акт перемещения.",
            "",
            f"Новый сотрудник: {new_employee_name or '-'}",
            f"Перенесено карточек: {total_items}",
            f"Ожидается актов: {len(groups)}",
            "",
            "Ожидаемые акты по бывшим владельцам:",
        ]
        for group in groups:
            lines.append(
                f"- {group['old_employee_name'] or 'Без владельца'}: {int(group['equipment_count'])} шт. "
                f"(INV: {', '.join(group['inv_nos'])})"
            )
        lines.extend(
            [
                "",
                "Сформированные черновики актов прикреплены во вкладке «Файлы» задачи.",
                "Задача закроется автоматически после загрузки и записи всех подписанных актов.",
            ]
        )
        return "\n".join(lines)

    @staticmethod
    def _mime_for_generated_act(*, file_type: str, file_name: str) -> str:
        normalized_type = _normalize_text(file_type).lower()
        if normalized_type == "pdf" or file_name.lower().endswith(".pdf"):
            return "application/pdf"
        if normalized_type == "docx" or file_name.lower().endswith(".docx"):
            return "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        return "application/octet-stream"

    def _attach_generated_acts_to_task(
        self,
        *,
        task_id: str,
        reminder_groups: list[dict[str, Any]],
        actor: dict[str, Any],
    ) -> int:
        normalized_task_id = _normalize_text(task_id)
        if not normalized_task_id:
            return 0

        attached_count = 0
        for group in reminder_groups:
            act_id = _normalize_text(group.get("generated_act_id"))
            if not act_id:
                continue
            record = get_act_record(act_id)
            if not record:
                logger.warning("Generated act %s not found for task %s attachment", act_id, normalized_task_id)
                continue
            file_path = Path(_normalize_text(record.get("file_path")))
            if not file_path.is_file():
                logger.warning("Generated act file missing for %s: %s", act_id, file_path)
                continue
            old_employee = _normalize_text(group.get("old_employee_name")) or "Без владельца"
            file_name = _normalize_text(record.get("file_name")) or f"Акт_{old_employee}{file_path.suffix or '.pdf'}"
            file_mime = self._mime_for_generated_act(
                file_type=_normalize_text(record.get("file_type")),
                file_name=file_name,
            )
            try:
                hub_service.add_task_attachment_from_path(
                    task_id=normalized_task_id,
                    source_path=file_path,
                    file_name=file_name,
                    file_mime=file_mime,
                    scope="transfer_act_generated",
                    uploaded_by_user_id=int(actor.get("id") or 0),
                    uploaded_by_username=_normalize_text(actor.get("username"), "system"),
                )
                attached_count += 1
            except Exception:
                logger.exception("Failed to attach generated act %s to task %s", act_id, normalized_task_id)
        return attached_count

    def create_transfer_reminder(
        self,
        *,
        db_id: Optional[str],
        transferred_items: list[dict[str, Any]],
        acts: list[dict[str, Any]],
        new_employee_no: Optional[Any],
        new_employee_name: str,
        actor_user: Any,
        expected_controller_id: int | None = None,
    ) -> dict[str, Any]:
        if not acts:
            return {
                "created": False,
                "warning": None,
                "task_id": None,
                "reminder_id": None,
                "controller_username": None,
                "controller_fallback_used": False,
            }

        actor = self._actor_dict(actor_user)
        assignee_user_id = int(actor.get("id") or 0)
        if assignee_user_id <= 0:
            return {
                "created": False,
                "warning": "Не удалось определить исполнителя reminder-задачи.",
                "task_id": None,
                "reminder_id": None,
                "controller_username": None,
                "controller_fallback_used": False,
            }

        controller_resolution = app_settings_service.resolve_transfer_act_reminder_controller()
        resolved_controller = controller_resolution.get("resolved_controller") or {}
        controller_user_id = int(resolved_controller.get("id") or 0)
        if expected_controller_id is not None and controller_user_id != expected_controller_id:
            return {"created": False, "warning": "Контролёр изменился. Задача о загрузке акта не создана."}
        if controller_user_id <= 0:
            return {
                "created": False,
                "warning": controller_resolution.get("warning") or "Не найден контролер для reminder-задачи.",
                "task_id": None,
                "reminder_id": None,
                "controller_username": None,
                "controller_fallback_used": bool(controller_resolution.get("fallback_used")),
            }

        act_map = {
            _normalize_name(act.get("old_employee")): act
            for act in acts
        }
        grouped: dict[str, list[dict[str, Any]]] = {}
        for item in transferred_items:
            key = _normalize_name(item.get("old_employee_name") or "Без владельца")
            grouped.setdefault(key, []).append(item)

        reminder_groups: list[dict[str, Any]] = []
        for key, items in grouped.items():
            act = act_map.get(key)
            if not act:
                continue
            inv_nos = _normalize_inv_nos(item.get("inv_no") for item in items)
            reminder_groups.append(
                {
                    "generated_act_id": _normalize_text(act.get("act_id")) or None,
                    "old_employee_name": _normalize_text(act.get("old_employee")) or _normalize_text(items[0].get("old_employee_name")),
                    "inv_nos": inv_nos,
                    "equipment_count": len(inv_nos) or len(items),
                }
            )

        if not reminder_groups:
            return {
                "created": False,
                "warning": "Акты были сформированы, но не удалось построить напоминание по группам.",
                "task_id": None,
                "reminder_id": None,
                "controller_username": _normalize_text(resolved_controller.get("username")) or None,
                "controller_fallback_used": bool(controller_resolution.get("fallback_used")),
            }

        task_title = "Загрузить подписанный акт перемещения"
        task_description = self._build_task_description(
            new_employee_name=_normalize_text(new_employee_name),
            transferred_items=transferred_items,
            groups=reminder_groups,
        )

        warning = _normalize_text(controller_resolution.get("warning")) or None
        try:
            reminder_project = hub_service.ensure_transfer_act_reminder_task_project()
            task = hub_service.create_task(
                title=task_title,
                description=task_description,
                assignee_user_id=assignee_user_id,
                controller_user_id=controller_user_id,
                due_at=None,
                project_id=_normalize_text(reminder_project.get("id")) or None,
                priority="normal",
                actor=actor,
                initial_status="in_progress",
            )
        except Exception as exc:
            logger.exception("Failed to create hub reminder task for transfer acts")
            return {
                "created": False,
                "warning": f"Напоминание не создано: {exc}",
                "task_id": None,
                "reminder_id": None,
                "controller_username": _normalize_text(resolved_controller.get("username")) or None,
                "controller_fallback_used": bool(controller_resolution.get("fallback_used")),
            }

        reminder_id = str(uuid.uuid4())
        now_iso = _utc_now_iso()
        with self._lock, self._connect() as conn:
            conn.execute(
                f"""
                INSERT INTO {self._REMINDERS_TABLE}
                (reminder_id, task_id, db_id, assignee_user_id, controller_user_id, created_by_user_id,
                 new_employee_no, new_employee_name, status, created_at, updated_at, completed_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, NULL)
                """,
                (
                    reminder_id,
                    _normalize_text(task.get("id")),
                    _normalize_text(db_id) or None,
                    assignee_user_id,
                    controller_user_id,
                    assignee_user_id,
                    _normalize_text(new_employee_no) or None,
                    _normalize_text(new_employee_name),
                    now_iso,
                    now_iso,
                ),
            )
            for group in reminder_groups:
                conn.execute(
                    f"""
                    INSERT INTO {self._GROUPS_TABLE}
                    (id, reminder_id, generated_act_id, old_employee_name, inv_nos_json, equipment_count, matched_doc_no, matched_doc_number, completed_at)
                    VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL)
                    """,
                    (
                        str(uuid.uuid4()),
                        reminder_id,
                        group.get("generated_act_id"),
                        group.get("old_employee_name"),
                        self._json_dump(group.get("inv_nos") or []),
                        int(group.get("equipment_count") or 0),
                    ),
                )
            conn.commit()

        task_id_value = _normalize_text(task.get("id"))
        attached_acts_count = self._attach_generated_acts_to_task(
            task_id=task_id_value,
            reminder_groups=reminder_groups,
            actor=actor,
        )
        if attached_acts_count < len(reminder_groups):
            attach_warning = (
                f"Прикреплено актов к задаче: {attached_acts_count} из {len(reminder_groups)}."
            )
            warning = f"{warning} {attach_warning}".strip() if warning else attach_warning

        return {
            "created": True,
            "warning": warning,
            "task_id": task_id_value or None,
            "reminder_id": reminder_id,
            "attached_acts_count": attached_acts_count,
            "controller_username": _normalize_text(resolved_controller.get("username")) or None,
            "controller_fallback_used": bool(controller_resolution.get("fallback_used")),
        }

    def _get_reminder_row(self, conn: sqlite3.Connection, *, reminder_id: Optional[str] = None, task_id: Optional[str] = None) -> Optional[sqlite3.Row]:
        normalized_reminder_id = _normalize_text(reminder_id)
        normalized_task_id = _normalize_text(task_id)
        if normalized_reminder_id:
            return conn.execute(
                f"SELECT * FROM {self._REMINDERS_TABLE} WHERE reminder_id = ?",
                (normalized_reminder_id,),
            ).fetchone()
        if normalized_task_id:
            return conn.execute(
                f"SELECT * FROM {self._REMINDERS_TABLE} WHERE task_id = ?",
                (normalized_task_id,),
            ).fetchone()
        return None

    def _list_group_rows(self, conn: sqlite3.Connection, reminder_id: str) -> list[sqlite3.Row]:
        return conn.execute(
            f"""
            SELECT *
            FROM {self._GROUPS_TABLE}
            WHERE reminder_id = ?
            ORDER BY COALESCE(completed_at, ''), old_employee_name, id
            """,
            (_normalize_text(reminder_id),),
        ).fetchall()

    def get_reminder(self, *, reminder_id: Optional[str] = None, task_id: Optional[str] = None) -> Optional[dict[str, Any]]:
        with self._lock, self._connect() as conn:
            row = self._get_reminder_row(conn, reminder_id=reminder_id, task_id=task_id)
            if row is None:
                return None
            item = dict(row)
            groups = [self._serialize_group_row(group_row) for group_row in self._list_group_rows(conn, _normalize_text(item.get("reminder_id")))]
        pending_groups = [group for group in groups if not group.get("completed_at")]
        completed_groups = [group for group in groups if group.get("completed_at")]
        reminder_id_value = _normalize_text(item.get("reminder_id"))
        task_id_value = _normalize_text(item.get("task_id"))
        db_id = _normalize_text(item.get("db_id")) or None
        return {
            "reminder_id": reminder_id_value,
            "task_id": task_id_value,
            "db_id": db_id,
            "assignee_user_id": int(item.get("assignee_user_id") or 0),
            "controller_user_id": int(item.get("controller_user_id") or 0),
            "created_by_user_id": int(item.get("created_by_user_id") or 0),
            "new_employee_no": _normalize_text(item.get("new_employee_no")) or None,
            "new_employee_name": _normalize_text(item.get("new_employee_name")),
            "status": _normalize_text(item.get("status"), "open"),
            "created_at": _normalize_text(item.get("created_at")) or None,
            "updated_at": _normalize_text(item.get("updated_at")) or None,
            "completed_at": _normalize_text(item.get("completed_at")) or None,
            "pending_groups_total": len(pending_groups),
            "completed_groups_total": len(completed_groups),
            "pending_groups": pending_groups,
            "completed_groups": completed_groups,
            "upload_url": self._build_upload_url(reminder_id=reminder_id_value, task_id=task_id_value, db_id=db_id),
        }

    def list_open_reminders(
        self,
        *,
        db_id: Optional[str] = None,
        assignee_user_id: Optional[int] = None,
        limit: int = 50,
    ) -> list[dict[str, Any]]:
        """Read-only: open reminders (signed act not uploaded yet), oldest first, with pending groups."""
        safe_limit = max(1, min(int(limit or 50), 200))
        if self.inventory_engine is not None:
            with self.inventory_engine.begin() as conn:
                conn.execute(sql_text("SET TRANSACTION READ ONLY"))
                rows = conn.execute(sql_text("""
                    SELECT details FROM pilot_ops.reminders
                    WHERE details->>'status'='pending'
                      AND db_id=coalesce(:db,db_id) AND actor=coalesce(:actor,actor)
                    ORDER BY CAST(details->>'created_at' AS timestamptz), id LIMIT :n
                """), dict(db=_normalize_text(db_id) or None, actor=assignee_user_id or None, n=safe_limit))
                return [{key: row.get(key) for key in ("reminder_id", "task_id", "db_id", "assignee_user_id",
                         "new_employee_name", "created_at", "pending_groups")} for row in rows.scalars()]
        where = ["status = 'open'"]
        params: list[Any] = []
        if _normalize_text(db_id):
            where.append("db_id = ?")
            params.append(_normalize_text(db_id))
        if assignee_user_id:
            where.append("assignee_user_id = ?")
            params.append(int(assignee_user_id))
        with self._lock, self._connect() as conn:
            rows = conn.execute(
                f"""
                SELECT *
                FROM {self._REMINDERS_TABLE}
                WHERE {' AND '.join(where)}
                ORDER BY created_at ASC
                LIMIT {safe_limit}
                """,
                tuple(params),
            ).fetchall()
            result: list[dict[str, Any]] = []
            for row in rows:
                item = dict(row)
                groups = [
                    self._serialize_group_row(group_row)
                    for group_row in self._list_group_rows(conn, _normalize_text(item.get("reminder_id")))
                ]
                result.append(
                    {
                        "reminder_id": _normalize_text(item.get("reminder_id")),
                        "task_id": _normalize_text(item.get("task_id")),
                        "db_id": _normalize_text(item.get("db_id")) or None,
                        "assignee_user_id": int(item.get("assignee_user_id") or 0),
                        "new_employee_name": _normalize_text(item.get("new_employee_name")),
                        "created_at": _normalize_text(item.get("created_at")) or None,
                        "pending_groups": [group for group in groups if not group.get("completed_at")],
                    }
                )
        return result

    def _inventory_reminders(self, items, *, user=None, detail=False) -> dict[str, dict]:
        # A visible HUB task alone does not grant inventory access.
        by_task = {_normalize_text(item.get("id")): item for item in items if item.get("id")}
        result = self._verified_inventory_reminders(by_task, user=user, detail=detail)
        # Hide only the system-generated URL for this exact task, even during
        # an inventory outage. These are response copies, never persisted text.
        for item in items:
            key = _normalize_text(item.get("id"))
            if not key or key in result:
                continue
            for field in ("description", "description_preview"):
                summary = inventory_upload_summary(item, field)
                if summary:
                    item[field] = summary
        return result

    def _verified_inventory_reminders(self, by_task, *, user, detail):
        engine = self.inventory_engine
        if engine is None or not by_task or user is None:
            return {}
        from backend.services.equipment_pg_tasks import visible_uploads

        actor = user.id
        authorized = [
            key for key, item in by_task.items() if actor and item.get("created_by_user_id") == actor
            and item.get("assignee_user_id") == actor
        ]
        try:
            with engine.begin() as conn:
                conn.execute(sql_text("SET TRANSACTION READ ONLY"))
                rows = conn.execute(sql_text("""
                    SELECT r.id, r.task_id, r.db_id,
                           CASE WHEN e.state='done' THEN r.details END AS details
                    FROM pilot_ops.reminders r
                    LEFT JOIN pilot_ops.task_events e ON e.db_id=r.db_id AND e.actor=r.actor
                        AND e.task_id=r.task_id AND e.action='create' AND r.actor=:actor
                        AND r.task_id=ANY(CAST(:allowed AS text[]))
                    WHERE r.task_id=ANY(CAST(:ids AS text[]))
                """), {"ids": list(by_task), "actor": actor, "allowed": authorized}).mappings().all()
        except SQLAlchemyError as exc:
            logger.warning("Cannot load transfer task links: %s", type(exc).__name__)
            return {}
        candidates = []
        for row in rows:
            info = row["details"]
            if info:
                candidates.append(dict(**row, branches=info["branches"],
                                       equipment=info["pending_groups"] + info["completed_groups"]))
        result = {}
        for row in visible_uploads(candidates, user):
            info = row["details"]
            result[row["task_id"]] = {
                "reminder_id": row["id"], "db_id": row["db_id"],
                "pending_groups_total": info["pending_groups_total"],
                "completed_groups_total": info["completed_groups_total"],
                "pending_groups": info["pending_groups"] if detail else [],
                "upload_url": self._build_upload_url(
                    reminder_id=row["id"], task_id=row["task_id"], db_id=row["db_id"]),
            }
        return result

    def enrich_task(self, task: dict[str, Any], *, user=None) -> dict[str, Any]:
        item = dict(task or {})
        task_id = _normalize_text(item.get("id"))
        reminder = self._inventory_reminders([item], user=user, detail=True).get(task_id)
        if self.inventory_engine is None:
            reminder = self.get_reminder(task_id=task_id)
        if not reminder:
            item["integration_kind"] = None
            item["integration_payload"] = None
            return item
        item["integration_kind"] = "transfer_act_upload"
        item["integration_payload"] = {
            "reminder_id": reminder["reminder_id"],
            "pending_groups_total": reminder["pending_groups_total"],
            "completed_groups_total": reminder["completed_groups_total"],
            "pending_groups": reminder["pending_groups"],
            "upload_url": reminder["upload_url"],
            "db_id": reminder["db_id"],
        }
        return item

    def enrich_tasks(self, tasks: list[dict[str, Any]], *, user=None) -> list[dict[str, Any]]:
        normalized_tasks = [dict(t) for t in (tasks or [])]
        if not normalized_tasks:
            return []
        if len(normalized_tasks) == 1:
            return [self.enrich_task(normalized_tasks[0], user=user)]
        return self._enrich_tasks_batch(normalized_tasks, user=user)

    def _enrich_tasks_batch(self, tasks: list[dict[str, Any]], *, user=None) -> list[dict[str, Any]]:
        task_ids = [_normalize_text(task.get("id")) for task in tasks if _normalize_text(task.get("id"))]
        if not task_ids:
            return [dict(task) for task in tasks]
        if self.inventory_engine is not None:
            inventory = self._inventory_reminders(tasks, user=user)
            return [dict(task, integration_kind="transfer_act_upload" if task.get("id") in inventory else None,
                         integration_payload=inventory.get(task.get("id"))) for task in tasks]
        placeholders = ", ".join(["?"] * len(task_ids))
        with self._lock, self._connect() as conn:
            reminder_rows = conn.execute(
                f"""
                SELECT *
                FROM {self._REMINDERS_TABLE}
                WHERE task_id IN ({placeholders})
                """,
                tuple(task_ids),
            ).fetchall()
            reminders_by_task = {
                _normalize_text(row["task_id"]): dict(row)
                for row in reminder_rows
            }
            reminder_ids = [
                _normalize_text(row["reminder_id"])
                for row in reminder_rows
                if _normalize_text(row.get("reminder_id"))
            ]
            pending_counts: dict[str, int] = {}
            completed_counts: dict[str, int] = {}
            if reminder_ids:
                group_placeholders = ", ".join(["?"] * len(reminder_ids))
                group_rows = conn.execute(
                    f"""
                    SELECT reminder_id,
                           SUM(CASE WHEN completed_at IS NULL OR completed_at = '' THEN 1 ELSE 0 END) AS pending_total,
                           SUM(CASE WHEN completed_at IS NOT NULL AND completed_at <> '' THEN 1 ELSE 0 END) AS completed_total
                    FROM {self._GROUPS_TABLE}
                    WHERE reminder_id IN ({group_placeholders})
                    GROUP BY reminder_id
                    """,
                    tuple(reminder_ids),
                ).fetchall()
                for row in group_rows:
                    reminder_id = _normalize_text(row["reminder_id"])
                    pending_counts[reminder_id] = int(row["pending_total"] or 0)
                    completed_counts[reminder_id] = int(row["completed_total"] or 0)

        inventory = self._inventory_reminders(tasks, user=user)
        enriched: list[dict[str, Any]] = []
        for task in tasks:
            item = dict(task or {})
            task_id = _normalize_text(item.get("id"))
            if task_id in inventory:
                item.update(integration_kind="transfer_act_upload", integration_payload=inventory[task_id])
                enriched.append(item)
                continue
            reminder = reminders_by_task.get(task_id)
            if not reminder:
                item["integration_kind"] = None
                item["integration_payload"] = None
                enriched.append(item)
                continue
            reminder_id_value = _normalize_text(reminder.get("reminder_id"))
            task_id_value = _normalize_text(reminder.get("task_id"))
            db_id = _normalize_text(reminder.get("db_id")) or None
            item["integration_kind"] = "transfer_act_upload"
            item["integration_payload"] = {
                "reminder_id": reminder_id_value,
                "pending_groups_total": pending_counts.get(reminder_id_value, 0),
                "completed_groups_total": completed_counts.get(reminder_id_value, 0),
                "pending_groups": [],
                "upload_url": self._build_upload_url(reminder_id=reminder_id_value, task_id=task_id_value, db_id=db_id),
                "db_id": db_id,
            }
            enriched.append(item)
        return enriched

    def _find_matching_groups(
        self,
        *,
        conn: sqlite3.Connection,
        candidates: list[sqlite3.Row],
        from_employee: str,
        to_employee: str,
        linked_inv_nos: list[str],
    ) -> list[tuple[sqlite3.Row, list[sqlite3.Row]]]:
        # Matching only by INV_NO signature — employee names are too fragile
        # (case sensitivity, typos, AI parsing errors).
        # One uploaded PDF may contain several generated acts, so accept the
        # exact union of one or more disjoint pending groups. Extra or missing
        # inventory numbers still fail closed.
        matches: list[tuple[sqlite3.Row, list[sqlite3.Row]]] = []
        inv_signature = _normalized_inv_signature(linked_inv_nos)
        inv_values = set(inv_signature)
        if not inv_values:
            return matches
        for reminder_row in candidates:
            reminder = dict(reminder_row)
            matched_group_rows: list[sqlite3.Row] = []
            matched_inv_values: set[str] = set()
            has_overlap = False
            for group_row in self._list_group_rows(conn, _normalize_text(reminder.get("reminder_id"))):
                group = self._serialize_group_row(group_row)
                if group.get("completed_at"):
                    continue
                group_inv_values = set(_normalized_inv_signature(group.get("inv_nos")))
                if not group_inv_values or not group_inv_values.issubset(inv_values):
                    continue
                if matched_inv_values.intersection(group_inv_values):
                    has_overlap = True
                    break
                matched_group_rows.append(group_row)
                matched_inv_values.update(group_inv_values)
            if not has_overlap and matched_group_rows and matched_inv_values == inv_values:
                matches.append((reminder_row, matched_group_rows))
        return matches

    def reconcile_task_completion_mismatches(self, *, limit: int = 100) -> dict[str, int]:
        """Retry automatic Hub-task closure after a prior partial failure."""
        safe_limit = max(1, min(int(limit or 100), 1000))
        with self._lock, self._connect() as conn:
            rows = conn.execute(
                f"""
                SELECT r.*
                FROM {self._REMINDERS_TABLE} r
                INNER JOIN {self._TASKS_TABLE} t ON t.id = r.task_id
                WHERE t.status <> 'done'
                  AND (
                    r.status = 'done'
                    OR (
                      r.status = 'open'
                      AND EXISTS (
                        SELECT 1 FROM {self._GROUPS_TABLE} all_groups
                        WHERE all_groups.reminder_id = r.reminder_id
                      )
                      AND NOT EXISTS (
                        SELECT 1 FROM {self._GROUPS_TABLE} pending_groups
                        WHERE pending_groups.reminder_id = r.reminder_id
                          AND (pending_groups.completed_at IS NULL OR pending_groups.completed_at = '')
                      )
                    )
                  )
                ORDER BY r.updated_at
                LIMIT ?
                """,
                (safe_limit,),
            ).fetchall()

        closed = 0
        failed = 0
        actor = {
            "id": 0,
            "username": "hub-it",
            "full_name": "HUB-IT",
            "role": "system",
        }
        for row in rows:
            reminder = dict(row)
            try:
                task = hub_service.complete_task_direct(
                    task_id=_normalize_text(reminder.get("task_id")),
                    actor=actor,
                    comment="Подписанные акты загружены, задача закрыта автоматически.",
                )
                if _normalize_text((task or {}).get("status")).lower() != "done":
                    failed += 1
                    continue
                if _normalize_text(reminder.get("status")).lower() != "done":
                    now_iso = _utc_now_iso()
                    with self._lock, self._connect() as conn:
                        conn.execute(
                            f"""
                            UPDATE {self._REMINDERS_TABLE}
                            SET status = 'done', updated_at = ?, completed_at = ?
                            WHERE reminder_id = ?
                            """,
                            (now_iso, now_iso, _normalize_text(reminder.get("reminder_id"))),
                        )
                        conn.commit()
                closed += 1
            except Exception:
                failed += 1
                logger.exception(
                    "Failed to reconcile transfer act reminder task completion reminder_id=%s task_id=%s",
                    _normalize_text(reminder.get("reminder_id")),
                    _normalize_text(reminder.get("task_id")),
                )
        return {"checked": len(rows), "closed": closed, "failed": failed}

    def complete_for_uploaded_act(
        self,
        *,
        reminder_id: Optional[str],
        source_task_id: Optional[str],
        db_id: Optional[str],
        current_user: Any,
        from_employee: str,
        to_employee: str,
        linked_inv_nos: list[str],
        doc_no: int,
        doc_number: str,
    ) -> dict[str, Any]:
        actor = self._actor_dict(current_user)
        user_id = int(actor.get("id") or 0)
        with self._lock, self._connect() as conn:
            candidates: list[sqlite3.Row] = []
            explicit_row = self._get_reminder_row(conn, reminder_id=reminder_id, task_id=source_task_id)
            if explicit_row is not None:
                candidates = [explicit_row]
            else:
                candidates = conn.execute(
                    f"""
                    SELECT *
                    FROM {self._REMINDERS_TABLE}
                    WHERE status = 'open'
                      AND assignee_user_id = ?
                      AND COALESCE(db_id, '') = COALESCE(?, '')
                    ORDER BY updated_at DESC
                    """,
                    (user_id, _normalize_text(db_id) or None),
                ).fetchall()

            if not candidates:
                return {
                    "reminder_status": "none",
                    "reminder_task_id": None,
                    "reminder_id": None,
                    "reminder_pending_groups": 0,
                    "warning": None,
                }

            matches = self._find_matching_groups(
                conn=conn,
                candidates=candidates,
                from_employee=from_employee,
                to_employee=to_employee,
                linked_inv_nos=linked_inv_nos,
            )
            if not matches:
                return {
                    "reminder_status": "none",
                    "reminder_task_id": _normalize_text(explicit_row["task_id"]) if explicit_row is not None else None,
                    "reminder_id": _normalize_text(explicit_row["reminder_id"]) if explicit_row is not None else None,
                    "reminder_pending_groups": 0,
                    "warning": "Не удалось автоматически сопоставить загруженный акт с reminder-задачей.",
                }
            if len(matches) > 1:
                first_reminder = dict(matches[0][0])
                return {
                    "reminder_status": "ambiguous",
                    "reminder_task_id": _normalize_text(first_reminder.get("task_id")) or None,
                    "reminder_id": _normalize_text(first_reminder.get("reminder_id")) or None,
                    "reminder_pending_groups": 0,
                    "warning": "Найдено несколько подходящих reminder-задач. Задача не закрыта автоматически.",
                }

            reminder_row, group_rows = matches[0]
            reminder = dict(reminder_row)
            now_iso = _utc_now_iso()
            for group_row in group_rows:
                group = dict(group_row)
                conn.execute(
                    f"""
                    UPDATE {self._GROUPS_TABLE}
                    SET matched_doc_no = ?, matched_doc_number = ?, completed_at = ?
                    WHERE id = ?
                    """,
                    (int(doc_no), _normalize_text(doc_number), now_iso, _normalize_text(group.get("id"))),
                )
            conn.execute(
                f"UPDATE {self._REMINDERS_TABLE} SET updated_at = ? WHERE reminder_id = ?",
                (now_iso, _normalize_text(reminder.get("reminder_id"))),
            )

            refreshed_groups = [self._serialize_group_row(row) for row in self._list_group_rows(conn, _normalize_text(reminder.get("reminder_id")))]
            pending_groups_total = sum(1 for row in refreshed_groups if not row.get("completed_at"))
            status_value = "matched_partial"
            warning = None

            if pending_groups_total == 0:
                conn.execute(
                    f"""
                    UPDATE {self._REMINDERS_TABLE}
                    SET status = 'done', updated_at = ?, completed_at = ?
                    WHERE reminder_id = ?
                    """,
                    (now_iso, now_iso, _normalize_text(reminder.get("reminder_id"))),
                )
                status_value = "completed"
            conn.commit()

        if status_value == "completed":
            comment = "Подписанные акты загружены, задача закрыта автоматически."
            try:
                hub_service.complete_task_direct(
                    task_id=_normalize_text(reminder.get("task_id")),
                    actor=actor,
                    comment=comment,
                )
            except Exception as exc:
                logger.exception("Failed to auto-complete transfer act reminder task")
                warning = f"Reminder обновлен, но задачу не удалось закрыть автоматически: {exc}"

        return {
            "reminder_status": status_value,
            "reminder_task_id": _normalize_text(reminder.get("task_id")) or None,
            "reminder_id": _normalize_text(reminder.get("reminder_id")) or None,
            "reminder_pending_groups": int(pending_groups_total),
            "warning": warning,
        }


transfer_act_reminder_service = TransferActReminderService()
