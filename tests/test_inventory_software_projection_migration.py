"""Migration 20261128_0187 backfills the software projection safely.

Unit-level on purpose: Alembic upgrade/downgrade cannot be exercised through an HTTP boundary.
The assertions pin the production-relevant properties: existing payload semantics are copied,
rerunning the migration is idempotent, and downgrade removes only the projection objects.
"""
from __future__ import annotations

import json
import runpy
from pathlib import Path

import sqlalchemy as sa
from alembic.migration import MigrationContext
from alembic.operations import Operations

REVISION = (
    Path(__file__).resolve().parents[1]
    / "WEB-itinvent" / "backend" / "alembic" / "versions" / "20261128_0187_inventory_software_projection.py"
)


def _run(connection, step: str = "upgrade") -> None:
    namespace = runpy.run_path(str(REVISION))
    function = namespace[step]
    function.__globals__["op"] = Operations(MigrationContext.configure(connection))
    function()


def test_backfill_preserves_item_and_empty_inventory_semantics_and_is_idempotent():
    engine = sa.create_engine("sqlite://")
    with engine.begin() as connection:
        connection.execute(sa.text("CREATE TABLE inventory_hosts (mac_address VARCHAR(64) PRIMARY KEY, payload_json TEXT NOT NULL)"))
        payload = {
            "software_inventory": {
                "collected_at": 1710000000,
                "items": [
                    {"display_name": "7-Zip", "display_version": "23.01", "publisher": "Igor Pavlov"},
                    {"display_name": "100%_Tool", "display_version": "1.0"},
                    {"version": "ignored-without-name"},
                ],
            }
        }
        empty_payload = {"software_inventory": {"collected_at": 1710000100, "items": []}}
        connection.execute(
            sa.text("INSERT INTO inventory_hosts (mac_address, payload_json) VALUES (:mac, :payload)"),
            [
                {"mac": "AA", "payload": json.dumps(payload)},
                {"mac": "BB", "payload": json.dumps(empty_payload)},
            ],
        )

        _run(connection)
        rows = connection.execute(
            sa.text("SELECT mac_address, display_name, display_name_key FROM inventory_software_items ORDER BY id")
        ).all()
        assert [(row[0], row[1], row[2]) for row in rows] == [
            ("AA", "7-Zip", "7-zip"),
            ("AA", "100%_Tool", "100%_tool"),
        ]
        hosts = dict(
            connection.execute(sa.text("SELECT mac_address, software_item_count FROM inventory_hosts")).all()
        )
        assert hosts == {"AA": 3, "BB": 0}
        assert connection.execute(
            sa.text("SELECT COUNT(*) FROM inventory_hosts WHERE LENGTH(software_fingerprint) = 64")
        ).scalar() == 2
        assert connection.execute(
            sa.text("SELECT software_collected_at_json FROM inventory_hosts WHERE mac_address = 'BB'")
        ).scalar() == "1710000100"

        _run(connection)
        assert connection.execute(sa.text("SELECT COUNT(*) FROM inventory_software_items")).scalar() == 2

        _run(connection, "downgrade")
        assert not sa.inspect(connection).has_table("inventory_software_items")
        assert "software_indexed_at" not in {
            item["name"] for item in sa.inspect(connection).get_columns("inventory_hosts")
        }
