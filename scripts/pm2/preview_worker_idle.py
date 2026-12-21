"""Read-only guard for the four queues served by start_preview_worker.py."""
import logging
import sys
from pathlib import Path

import sqlalchemy as sa

APP_BUSY = """SELECT EXISTS (SELECT 1 FROM app.my_file_previews WHERE status = 'processing')
    OR EXISTS (SELECT 1 FROM app.hub_task_attachment_previews WHERE status = 'processing')
    OR EXISTS (SELECT 1 FROM app.document_preview_jobs WHERE status = 'processing')"""
CHAT_BUSY = "SELECT EXISTS (SELECT 1 FROM chat.chat_attachment_previews WHERE status = 'processing')"
LEGACY_BUSY = "SELECT EXISTS (SELECT 1 FROM public.chat_attachment_previews WHERE status = 'processing')"


def busy(url: str, *, chat: bool) -> bool:
    if sa.engine.make_url(url).get_backend_name() != 'postgresql':
        raise ValueError('Expected PostgreSQL')
    engine = sa.create_engine(url, connect_args={'application_name': 'preview-idle-check', 'connect_timeout': 5, 'options': '-c default_transaction_read_only=on -c statement_timeout=5000'})
    try:
        with engine.connect() as conn:
            if conn.exec_driver_sql('SHOW transaction_read_only').scalar_one() != 'on':
                raise RuntimeError('Expected a read-only session')
            query = APP_BUSY
            if chat:
                # Mirror backend.chat.db._should_use_legacy_public_chat_schema.
                standard = conn.exec_driver_sql("SELECT to_regclass('chat.chat_conversations') IS NOT NULL").scalar_one()
                query = CHAT_BUSY if standard else LEGACY_BUSY
            return conn.execute(sa.text(query)).scalar_one()
    finally:
        engine.dispose()


def main() -> int:
    logging.disable(logging.CRITICAL)
    sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'WEB-itinvent'))
    try:
        from backend.appdb.db import get_app_database_url
        from backend.chat.db import get_chat_database_url
        if busy(get_app_database_url(), chat=False) or busy(get_chat_database_url(), chat=True):
            return 1
    except Exception:
        return 2
    print('idle')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
