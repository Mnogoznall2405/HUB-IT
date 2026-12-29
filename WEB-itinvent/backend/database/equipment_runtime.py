"""Bind one verified inventory engine for the entire API lifespan."""
import asyncio
from contextlib import asynccontextmanager
import os

from sqlalchemy import create_engine, text
from sqlalchemy.engine import make_url

from backend.database.equipment_pg_context import equipment_backend


_api_engine = None


def runtime_reader(db_id, scope=None):
    """For server-owned jobs or a catalog already authorized by the caller."""
    from backend.database.equipment_pg_context import current
    from backend.database.equipment_pg_reads import PostgresEquipmentReads
    from backend.services.database_catalog import get_all_db_configs

    active = current()
    if active:
        pg = active[0]
        if db_id and db_id != pg.db_id:
            raise PermissionError("Catalog outside request scope")
        if pg.scope is not None:
            scope = pg.scope if scope is None else pg.scope.intersection(scope)
        return PostgresEquipmentReads(pg.engine, pg.db_id, scope)
    if equipment_backend() == "sqlserver":
        return None
    if not db_id:
        from backend.config import config
        db_id = config.database.database
    if not _api_engine or db_id not in {row["id"] for row in get_all_db_configs()}:
        raise RuntimeError("Каталог оборудования недоступен")
    return PostgresEquipmentReads(_api_engine, db_id, scope)


def host_query(db_id, query, **params):
    from backend.database.equipment_pg_context import bind

    pg = runtime_reader(db_id)
    if not pg:
        return query(db_id=db_id, **params)
    with bind(pg):
        return query(db_id=pg.db_id, **params)


def _open_engine(writable, *, application_name="hubit-equipment"):
    from backend.services.database_catalog import get_all_db_configs

    url = make_url(os.environ["HUBIT_EQUIPMENT_DATABASE_URL"])
    if (url.drivername not in {"postgresql", "postgresql+psycopg"}
            or not url.database or not url.username or not url.host):
        raise ValueError("invalid inventory configuration")
    catalogs = {row["id"] for row in get_all_db_configs()}
    role = "hubit_inventory_write" if writable else "hubit_inventory_read"
    options = f"-c role={role} -c lock_timeout=5s -c statement_timeout=60s"
    if not writable:
        options += " -c default_transaction_read_only=on"
    engine = create_engine(
        url.set(drivername="postgresql+psycopg"), hide_parameters=True, pool_pre_ping=True,
        pool_size=5, max_overflow=5, pool_timeout=10,
        connect_args={"options": options, "connect_timeout": 6, "application_name": application_name},
    )
    try:
        with engine.connect() as conn:
            state = conn.execute(text("""
                SELECT current_user, current_setting('transaction_read_only'),
                    EXISTS (SELECT FROM pg_roles WHERE rolname IN (session_user, current_user)
                        AND (rolsuper OR rolcreaterole OR rolcreatedb OR rolbypassrls OR rolreplication)),
                    EXISTS (SELECT FROM pg_namespace WHERE nspname IN ('legacy_source','snapshot_read')
                        AND (has_schema_privilege(session_user,oid,'USAGE')
                          OR has_schema_privilege(current_user,oid,'USAGE'))),
                    has_schema_privilege('pilot_import','CREATE'),
                    has_table_privilege('pilot_import.items','UPDATE')
            """)).one()
            if tuple(state) != (role, "off" if writable else "on", False, False, False, writable):
                raise ValueError("invalid inventory privileges")
            actual = set(conn.scalars(text("SELECT DISTINCT db_id FROM pilot_import.items")))
            if not catalogs or not catalogs.issubset(actual):
                raise ValueError("missing inventory catalogs")
            if writable and not conn.scalar(text("""
                SELECT NOT pg_is_in_recovery()
                    AND has_table_privilege('pilot_ops.operations','INSERT')
                    AND has_table_privilege('pilot_import.ci_history','INSERT')
                    AND has_table_privilege('pilot_import.items','INSERT')
            """)):
                raise ValueError("inventory not writable")
        return engine
    except BaseException:
        engine.dispose()
        raise


@asynccontextmanager
async def equipment_lifespan(app):
    global _api_engine
    mode = equipment_backend()
    if mode == "sqlserver":
        yield
        return
    writable = mode == "postgresql"
    try:
        engine = await asyncio.to_thread(_open_engine, writable)
    except Exception:
        # Never log connection parameters, including malformed driver URLs.
        raise RuntimeError("Не удалось проверить подключение и права базы оборудования") from None
    app.state.equipment_read_engine = engine
    _api_engine = engine
    if writable:
        from backend.services.hub_service import hub_service
        from backend.services.transfer_act_reminder_service import transfer_act_reminder_service
        from backend.services.transfer_service import send_binary_file_email

        app.state.equipment_write_engine = engine
        app.state.equipment_mail_sender = send_binary_file_email
        from backend.services.equipment_photo_upload_service import _root

        app.state.equipment_tasks = hub_service
        app.state.equipment_chunk_root = _root().resolve()
        transfer_act_reminder_service.inventory_engine = engine
    try:
        yield
    finally:
        if writable:
            del app.state.equipment_write_engine
            del app.state.equipment_mail_sender
            del app.state.equipment_tasks
            del app.state.equipment_chunk_root
            if transfer_act_reminder_service.inventory_engine is engine:
                transfer_act_reminder_service.inventory_engine = None
        if _api_engine is engine:
            _api_engine = None
        del app.state.equipment_read_engine
        await asyncio.to_thread(engine.dispose)
