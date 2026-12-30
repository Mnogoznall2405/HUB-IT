"""Exercise the gateway's actual authorization query on disposable PostgreSQL.

HTTP does not distinguish an authorized idle socket from a stale refresh hint.
Use the same SQL as the Npgsql listener to check both decisions atomically.
"""
import json
from pathlib import Path
import re
import time

from test_equipment_pg_reads import engine


def test_gateway_rechecks_ownership_and_refresh_eligibility(engine):
    source = Path(__file__).resolve().parents[1] / "inventory-gateway" / "check.sql"
    sql = re.sub(r"@([a-z]+)", r"%(\1)s", source.read_text(encoding="utf-8"))
    claim = dict(digest="a" * 64, uid="a" * 12 + "40008000" + "b" * 12,
                 mac="020000000001", host="pc-01", hardware="b" * 64, configured=False)
    doc = {"mac_address": "02-00-00-00-00-01",
           "inventory_identity": {"id": claim["uid"], "hardware_hash": claim["hardware"]}}
    refresh = {"hostname": claim["host"], "id": "c" * 32, "expires_at": int(time.time()) + 600}

    with engine.connect() as conn:
        # All fixture objects roll back on close, including the schema.
        execute = conn.exec_driver_sql
        execute("CREATE SCHEMA app")
        execute("CREATE TABLE app.agent_api_keys (agent_id text, inv_key_sha256 text)")
        execute("CREATE TABLE app.inventory_hosts (mac_address text, hostname text, payload_json text, hidden_at bigint)")
        execute("CREATE TABLE app.json_documents (file_name text PRIMARY KEY, payload_json text)")
        execute("INSERT INTO app.inventory_hosts VALUES (%s, %s, %s, NULL)",
                (claim["mac"], claim["host"].upper(), json.dumps(doc)))
        execute("INSERT INTO app.json_documents VALUES (%s, %s)",
                (f"inventory-identity-{claim['uid']}.json", json.dumps({"mac": claim["mac"]})))

        def check(**override):
            return execute(sql, {**claim, **override}).all()

        def request(**override):
            execute("INSERT INTO app.json_documents VALUES (%s, %s) ON CONFLICT (file_name) "
                    "DO UPDATE SET payload_json = excluded.payload_json",
                    (f"inventory-control-{claim['mac']}.json", json.dumps({"refresh": {**refresh, **override}})))

        assert check() == []
        assert check(configured=True) == [(None,)]
        execute("INSERT INTO app.agent_api_keys VALUES (%s, %s)", (claim["host"], claim["digest"]))
        request()
        assert check() == [(refresh["id"],)]
        for field in ("hardware", "uid", "digest", "host", "mac"):
            assert check(**{field: "different"}) == []
        for stale in (dict(hostname="another"), dict(expires_at=1), dict(completed_at=1), dict(id="bad")):
            request(**stale)
            assert check() == [(None,)]
        request()
        execute("UPDATE app.inventory_hosts SET hidden_at = 1")
        assert check() == []
        execute("UPDATE app.inventory_hosts SET hidden_at = NULL")
        execute("INSERT INTO app.agent_api_keys VALUES ('other', %s)", (claim["digest"],))
        assert check() == check(configured=True) == []
        execute("DELETE FROM app.agent_api_keys WHERE agent_id = %s", (claim["host"],))
        assert check(configured=True) == []
