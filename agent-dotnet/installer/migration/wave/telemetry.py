"""One read-only fleet observation. Do not export raw equipment or user identifiers."""
import hashlib
import json
import re
from contextlib import closing

from dotenv import dotenv_values
from sqlalchemy import create_engine, text
from sqlalchemy.engine import make_url
from sqlalchemy.pool import NullPool


PILOT = "TMN-IT-0009"
SOURCE_SHA = "e027e713c837154e4569fccbcd4b6e600ed8ef380b743c71623f05e1fc197ba4"
QUERY = text(r"""
WITH scans AS (
    SELECT agent_id, lower(hostname) AS name, version, last_seen_at, status,
           outbox_depth, dead_letter_depth,
           upper(translate(coalesce(nullif(trim(last_heartbeat_json::jsonb->>'mac_address'),''),
             last_heartbeat_json::jsonb#>>'{metadata,mac_address}'),'-:','')) AS mac
    FROM scan.scan_agents
), cards AS (
    SELECT lower(hostname) AS name, upper(translate(mac_address,'-:','')) AS mac,
           last_seen_at, last_full_snapshot_at, payload_json
    FROM app.inventory_hosts WHERE hidden_at IS NULL
), matched AS (
    SELECT s.agent_id, s.name, s.mac, s.version, s.last_seen_at AS scan,
           i.last_seen_at AS seen, i.last_full_snapshot_at AS full_at,
           i.payload_json::jsonb AS doc, b.id, b.db_id, b.inventory_inv_no,
           s.status='online' AND s.outbox_depth=0 AND s.dead_letter_depth=0 AND
           NOT EXISTS (SELECT 1 FROM scan.scan_tasks t WHERE t.agent_id=s.agent_id
               AND t.status IN ('queued','delivered','acknowledged')) AND
           NOT EXISTS (SELECT 1 FROM scan.scan_jobs j WHERE j.agent_id=s.agent_id
               AND j.status IN ('queued','processing')) AS idle,
           u.status='completed' AND u.result->'verified'='true'::jsonb
               AND u.result->>'current_version'=:source
               AND lower(u.result->>'msi_sha256')=:source_sha AS source_ok
    FROM scans s
    JOIN cards i ON i.name=s.name AND i.mac=s.mac
    JOIN app.inventory_host_sql_contexts b ON lower(b.hostname)=s.name
         AND upper(translate(b.mac_address,'-:',''))=s.mac
    LEFT JOIN LATERAL (
        SELECT status, result_json::jsonb AS result FROM scan.scan_tasks
        WHERE agent_id=s.agent_id AND command='self_update'
        ORDER BY created_at DESC,id DESC LIMIT 1
    ) u ON true
    WHERE s.agent_id=ANY(:names) AND s.agent_id=s.name
      AND s.mac ~ '^[0-9A-F][02468ACE][0-9A-F]{10}$' AND s.mac <> '000000000000'
      AND NOT EXISTS (SELECT 1 FROM scans z WHERE z.agent_id<>s.agent_id
                      AND (z.name=s.name OR z.mac=s.mac OR lower(z.agent_id)=s.name))
      AND (SELECT count(*) FROM cards z WHERE z.mac=s.mac OR z.name=s.name)=1
), fields AS (
    SELECT name, mac, version, scan, seen, full_at, id, db_id, inventory_inv_no,
           idle, source_ok, doc->'inventory_identity' AS claim,
           doc ? 'inventory_identity' AS enrolled, doc->'agent_runtime' AS rt,
           doc->'ops_health' AS ops, doc#>>'{os_info,caption}' AS os
    FROM matched
)
SELECT upper(name) AS host, mac, version AS scan_version, scan, seen, full_at AS full,
       id, db_id, inventory_inv_no, idle, source_ok, enrolled,
       rt->>'agent_version' AS inventory_version,
       rt#>>'{inventory_delivery,outcome}' AS delivery,
       rt#>'{inventory_delivery,last_ack_at}' AS ack,
       rt#>'{inventory_delivery,last_failure_at}' AS last_failure,
       claim->>'id' AS uid, claim->>'hardware_hash' AS hw,
       claim->>'id'=rt->>'inventory_agent_id' AND
       claim->>'hardware_hash'=rt->>'inventory_hardware_hash' AS matches_claim,
       rt#>'{sidecars,scan,alive}'='true'::jsonb AND
       rt->'inventory_queue_depth'='0'::jsonb AND rt->'inventory_dead_letter_depth'='0'::jsonb AND
       rt->'scan_outbox_depth'='0'::jsonb AND rt->'scan_dead_letter_depth'='0'::jsonb AS empty_queues,
       ops->'pending_reboot'='false'::jsonb AND ops->'low_disk'='false'::jsonb AND
       ops->'legacy_itinvent_present'='false'::jsonb AND ops->>'agent_task_name'='HUB-IT Agent' AND
       lower(ops->>'program_data_root')=:root AND jsonb_typeof(ops->'system_drive_free_gb')='number' AND
       ops->'system_drive_free_gb'>='5'::jsonb AND os ~* 'Windows (10|11)( |$)' AS machine_ok
FROM fields ORDER BY name
""")


def digest(value):
    return hashlib.sha256(value.encode("utf8")).hexdigest()


def normalize(raw, now):
    item = dict(raw)
    mac = item.pop("mac")
    binding = [item.pop(k) for k in ("id", "db_id", "inventory_inv_no")]
    item["bound"] = all(v is not None and str(v).strip() for v in binding)
    item["anchor"] = digest(mac)
    item["binding"] = digest(json.dumps([item["host"], mac, *binding], separators=(",", ":")))
    uid, hw = item.pop("uid"), item.pop("hw")
    item["identity_ok"] = bool(item.pop("matches_claim") is True
                               and re.fullmatch("[a-f0-9]{12}4[a-f0-9]{3}[89ab][a-f0-9]{15}", uid or "")
                               and re.fullmatch("[a-f0-9]{64}", hw or ""))
    item["identity"] = digest(uid + ":" + hw) if item["identity_ok"] else None
    limits = {"scan": 720, "seen": 720, "full": 3600}
    reasons = [k for k in ("idle", "empty_queues", "machine_ok") if item[k] is not True]
    reasons.extend(k for k, limit in limits.items()
                   if type(item[k]) is not int or not 0 <= now - item[k] <= limit)
    if not reasons and item["seen"] < item["full"]:
        reasons.append("inconsistent_time")
    item["healthy"] = not reasons
    item["reasons"] = reasons
    return item


def observe(hosts, env_path):
    url = make_url(dotenv_values(env_path, interpolate=False)["APP_DATABASE_URL"])
    if url.get_backend_name() != "postgresql":
        raise ValueError("PostgreSQL required")
    engine = create_engine(url, poolclass=NullPool, connect_args={"connect_timeout": 4})
    with closing(engine.connect()) as conn:
        conn.exec_driver_sql("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        conn.exec_driver_sql("SET LOCAL statement_timeout='12s'")
        if conn.exec_driver_sql("SHOW transaction_read_only").scalar() != "on":
            raise RuntimeError("Read-only transaction required")
        now = conn.execute(text("SELECT floor(extract(epoch FROM now()))::bigint")).scalar_one()
        args = dict(names=[h.lower() for h in [*hosts, PILOT]], source="1.4.26",
                    source_sha=SOURCE_SHA, root=r"c:\programdata\hub-it\agent")
        rows = [normalize(r, now) for r in conn.execute(QUERY, args).mappings()]
    pilots = [r for r in rows if r["host"] == PILOT]
    pilot_ok = False
    if len(pilots) == 1:
        p = pilots[0]
        pilot_ok = (p["healthy"] and p["bound"] and p["identity_ok"]
                    and p["scan_version"] == p["inventory_version"] == "1.4.37"
                    and p["delivery"] == "ack" and type(p["ack"]) is int
                    and 0 <= now - p["ack"] <= 1440 and p["ack"] <= p["seen"]
                    and (p["last_failure"] is None or p["last_failure"] < p["ack"]))
    return dict(observed=now, pilot_ok=pilot_ok, rows=[r for r in rows if r["host"] != PILOT])
