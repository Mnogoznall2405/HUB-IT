"""Write-through software inventory projection for fleet software search.

Revision ID: 20261128_0187
Revises: 20261128_0186
Create Date: 2026-11-28 00:00:00.000000

``/computers/software/search`` and the assistant software tool previously read
and decoded every visible inventory ``payload_json`` document on every query.
The normalized item table keeps the same item-level semantics while letting SQL
prefilter names and letting host metadata distinguish "no inventory data" from
"inventory exists but the program is absent".

The migration backfills existing payloads in bounded host batches. It is meant
for the explicit release migration window: writers can update the same host
payloads concurrently, so the normal release ordering (stop writers, migrate,
start the new backend) remains required.
"""
from __future__ import annotations

from datetime import datetime, timezone
import hashlib
import json
import os

from alembic import op
import sqlalchemy as sa


revision = "20261128_0187"
down_revision = "20261128_0186"
branch_labels = None
depends_on = None

HOSTS_TABLE = "inventory_hosts"
ITEMS_TABLE = "inventory_software_items"
BATCH_SIZE = 250


def _scope() -> str:
    cfg = getattr(op.get_context(), "config", None)
    attrs = getattr(cfg, "attributes", None) or {}
    return str(attrs.get("itinvent_scope", "all") or "all").strip().lower()


def _schema() -> str | None:
    if op.get_bind().dialect.name != "postgresql":
        return None
    return str(os.environ.get("ITINVENT_MIGRATION_APP_SCHEMA", "") or "").strip() or "app"


def _qualified(table: str, schema: str | None) -> str:
    return f"{schema}.{table}" if schema else table


def _has_table(schema: str | None, table: str) -> bool:
    return sa.inspect(op.get_bind()).has_table(table, schema=schema)


def _columns(schema: str | None, table: str) -> set[str]:
    if not _has_table(schema, table):
        return set()
    return {str(item.get("name") or "") for item in sa.inspect(op.get_bind()).get_columns(table, schema=schema)}


def _index_names(schema: str | None, table: str) -> set[str]:
    if not _has_table(schema, table):
        return set()
    return {str(item.get("name") or "") for item in sa.inspect(op.get_bind()).get_indexes(table, schema=schema)}


def _normalize_text(value) -> str:
    return str(value or "").replace("\x00", "").strip()


def _json_scalar(value) -> str | None:
    if value is None:
        return None
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _software_rows(payload: dict) -> tuple[list[dict], str | None, int]:
    software = payload.get("software_inventory") if isinstance(payload.get("software_inventory"), dict) else {}
    raw_items = [item for item in list(software.get("items") or []) if isinstance(item, dict)]
    collected_at_json = (
        json.dumps(software.get("collected_at"), ensure_ascii=False, separators=(",", ":"))
        if "collected_at" in software
        else None
    )
    rows: list[dict] = []
    for item in raw_items:
        name = _normalize_text(item.get("display_name"))
        if not name:
            continue
        key = name.lower()
        rows.append(
            {
                "display_name": name,
                "display_name_key": key,
                "display_name_hash": hashlib.sha256(key.encode("utf-8")).hexdigest(),
                "display_version": _normalize_text(item.get("display_version")) or None,
                "publisher": _normalize_text(item.get("publisher")) or None,
                "install_date": _normalize_text(item.get("install_date")) or None,
            }
        )
    return rows, collected_at_json, len(raw_items)


def _fingerprint_rows(rows: list[dict]) -> str:
    canonical = sorted(
        (
            _normalize_text(row.get("display_name")),
            _normalize_text(row.get("display_name_key")),
            _normalize_text(row.get("display_version")),
            _normalize_text(row.get("publisher")),
            _normalize_text(row.get("install_date")),
        )
        for row in rows
    )
    encoded = json.dumps(canonical, ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


def _create_items_table(schema: str | None) -> None:
    if _has_table(schema, ITEMS_TABLE):
        return
    op.create_table(
        ITEMS_TABLE,
        sa.Column("id", sa.Integer(), primary_key=True, autoincrement=True),
        sa.Column("mac_address", sa.String(64), nullable=False),
        sa.Column("display_name", sa.Text(), nullable=False),
        sa.Column("display_name_key", sa.Text(), nullable=False),
        sa.Column("display_name_hash", sa.String(64), nullable=False),
        sa.Column("display_version", sa.Text(), nullable=True),
        sa.Column("publisher", sa.Text(), nullable=True),
        sa.Column("install_date", sa.Text(), nullable=True),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        schema=schema,
    )


def _create_indexes(schema: str | None) -> None:
    existing = {name.lower() for name in _index_names(schema, ITEMS_TABLE)}
    indexes = (
        ("ix_app_inventory_software_items_mac_name_hash", ["mac_address", "display_name_hash"]),
        ("ix_app_inventory_software_items_name_hash_mac", ["display_name_hash", "mac_address"]),
    )
    for name, columns in indexes:
        if name.lower() not in existing:
            op.create_index(name, ITEMS_TABLE, columns, schema=schema)


def _create_trgm_index(schema: str | None) -> None:
    existing = {name.lower() for name in _index_names(schema, ITEMS_TABLE)}
    if op.get_bind().dialect.name == "postgresql" and "ix_app_inventory_software_items_name_trgm" not in existing:
        op.execute("CREATE EXTENSION IF NOT EXISTS pg_trgm")
        op.execute(
            f"CREATE INDEX ix_app_inventory_software_items_name_trgm "
            f"ON {_qualified(ITEMS_TABLE, schema)} USING gin (display_name_key gin_trgm_ops)"
        )


def _add_host_columns(schema: str | None) -> None:
    existing = _columns(schema, HOSTS_TABLE)
    additions = (
        ("software_indexed_at", sa.Column("software_indexed_at", sa.DateTime(timezone=True), nullable=True)),
        ("software_collected_at_json", sa.Column("software_collected_at_json", sa.Text(), nullable=True)),
        ("software_item_count", sa.Column("software_item_count", sa.Integer(), nullable=True)),
        ("software_fingerprint", sa.Column("software_fingerprint", sa.String(64), nullable=True)),
    )
    for name, column in additions:
        if name in existing:
            continue
        with op.batch_alter_table(HOSTS_TABLE, schema=schema) as batch:
            batch.add_column(column)


def _backfill(schema: str | None) -> None:
    bind = op.get_bind()
    hosts_table = _qualified(HOSTS_TABLE, schema)
    items_table = _qualified(ITEMS_TABLE, schema)
    now = datetime.now(timezone.utc)
    last_mac_address = ""
    while True:
        rows = bind.execute(
            sa.text(
                f"SELECT mac_address, payload_json FROM {hosts_table} "
                "WHERE software_indexed_at IS NULL AND mac_address > :last_mac "
                "ORDER BY mac_address LIMIT :limit"
            ),
            {"limit": BATCH_SIZE, "last_mac": last_mac_address},
        ).all()
        if not rows:
            return
        last_mac_address = str(rows[-1][0] or last_mac_address)
        for mac_address, payload_json in rows:
            try:
                payload = json.loads(str(payload_json or "{}"))
                if not isinstance(payload, dict):
                    payload = {}
            except Exception:
                payload = {}
            software_rows, collected_at_json, item_count = _software_rows(payload)
            software_fingerprint = _fingerprint_rows(software_rows)
            bind.execute(sa.text(f"DELETE FROM {items_table} WHERE mac_address = :mac"), {"mac": mac_address})
            if software_rows:
                bind.execute(
                    sa.text(
                        f"INSERT INTO {items_table} "
                        "(mac_address, display_name, display_name_key, display_name_hash, display_version, "
                        "publisher, install_date, updated_at) VALUES "
                        "(:mac_address, :display_name, :display_name_key, :display_name_hash, :display_version, "
                        ":publisher, :install_date, :updated_at)"
                    ),
                    [
                        {
                            **row,
                            "mac_address": mac_address,
                            "updated_at": now,
                        }
                        for row in software_rows
                    ],
                )
            bind.execute(
                sa.text(
                    f"UPDATE {hosts_table} SET software_indexed_at = :now, "
                    "software_collected_at_json = :collected_at_json, software_item_count = :item_count, "
                    "software_fingerprint = :software_fingerprint "
                    "WHERE mac_address = :mac"
                ),
                {
                    "now": now,
                    "collected_at_json": collected_at_json,
                    "item_count": item_count,
                    "software_fingerprint": software_fingerprint,
                    "mac": mac_address,
                },
            )


def upgrade() -> None:
    if _scope() == "chat":
        return
    schema = _schema()
    if not _has_table(schema, HOSTS_TABLE):
        return
    _add_host_columns(schema)
    _create_items_table(schema)
    _create_indexes(schema)
    _backfill(schema)
    # Keep the expensive trigram index out of item-row backfill maintenance.
    _create_trgm_index(schema)


def downgrade() -> None:
    if _scope() == "chat":
        return
    schema = _schema()
    if _has_table(schema, ITEMS_TABLE):
        op.drop_table(ITEMS_TABLE, schema=schema)
    existing = _columns(schema, HOSTS_TABLE)
    for name in ("software_fingerprint", "software_item_count", "software_collected_at_json", "software_indexed_at"):
        if name not in existing:
            continue
        with op.batch_alter_table(HOSTS_TABLE, schema=schema) as batch:
            batch.drop_column(name)
