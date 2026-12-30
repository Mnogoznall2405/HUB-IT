"""Read the fleet without exposing raw agent credentials or inventory documents."""
import hashlib
import time

from sqlalchemy import text


OBSERVATION = text("""
WITH agents AS MATERIALIZED (
    SELECT agent_id, lower(hostname) AS host, version, status, last_seen_at,
           outbox_depth, dead_letter_depth, ip_address AS scan_ip,
           upper(translate(coalesce(nullif(trim(last_heartbeat_json::jsonb->>'mac_address'),''),
               last_heartbeat_json::jsonb#>>'{metadata,mac_address}'),'-:','')) AS mac,
           last_heartbeat_json::jsonb#>'{metadata,pending_update}' AS pending
    FROM scan.scan_agents
), cards AS MATERIALIZED (
    SELECT lower(hostname) AS host, upper(translate(mac_address,'-:','')) AS mac,
           last_seen_at, last_full_snapshot_at, doc->'agent_runtime' AS runtime,
           doc->'inventory_identity' AS claim, doc->'ops_health' AS health,
           doc->>'ip_primary' AS ip, doc#>'{network,devices}' AS devices,
           ARRAY[doc->>'system_serial',doc#>>'{storage,0,serial_number}',
                 doc#>>'{storage,0,model}',doc#>>'{storage,0,bus_type}',
                 doc#>>'{storage,0,size_bytes}'] AS components
    FROM app.inventory_hosts
    CROSS JOIN LATERAL (
        SELECT payload_json::jsonb AS doc OFFSET 0
    ) parsed
    WHERE hidden_at IS NULL
), adapters AS MATERIALIZED (
    SELECT upper(translate(dev->>'mac_address','-:','')) AS mac, min(host) AS owner
    FROM cards CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(devices)='array' THEN devices ELSE '[]'::jsonb END) dev
    GROUP BY 1 HAVING count(*)=1
), active AS (
    SELECT agent_id, count(*) AS busy,
           count(*) FILTER (WHERE command='self_update') AS updating
    FROM scan.scan_tasks WHERE status IN ('queued','delivered','acknowledged')
    GROUP BY agent_id
), history AS MATERIALIZED (
    SELECT agent_id,id,status,dedupe_key,created_at,payload_json,result_json
    FROM scan.scan_tasks WHERE command='self_update'
      AND (:host_filter='' OR agent_id=:host_filter)
), latest AS (
    SELECT DISTINCT ON (agent_id) agent_id, id, status, dedupe_key, created_at,
           payload_json, result_json
    FROM history
    ORDER BY agent_id,created_at DESC,id DESC
), receipt AS (
    SELECT DISTINCT ON (agent_id) agent_id,id,payload_json::jsonb AS p,
           nullif(result_json,'')::jsonb AS result
    FROM history WHERE status='completed'
    ORDER BY agent_id,created_at DESC,id DESC
), failures AS (
    SELECT DISTINCT agent_id FROM history WHERE status IN ('failed','expired','cancelled','canceled')
      AND payload_json::jsonb->>'expected_version' IN ('1.4.47','1.4.51')
)
SELECT a.agent_id,a.host,a.version,a.status,a.last_seen_at,a.outbox_depth,a.dead_letter_depth,
       a.mac,a.pending,c.last_seen_at AS seen, c.last_full_snapshot_at AS full_at,
       c.mac AS inventory_mac,c.health->'pending_reboot_reasons' AS reboot_reasons,
       CASE WHEN a.mac<>c.mac THEN c.components END AS hardware_parts,
       src.id AS source_id, fail.agent_id IS NOT NULL AS failed_target,
       (src.p->>'expected_version'='1.4.26' AND src.result->>'expected_version'='1.4.26'
        AND src.result->>'current_version'='1.4.26' AND src.result->'verified'='true'::jsonb
        AND src.result->'msi_exit_code'='0'::jsonb AND src.result->>'msi_sha256'=src.p->>'msi_sha256'
        AND src.p->>'msi_sha256'='e027e713c837154e4569fccbcd4b6e600ed8ef380b743c71623f05e1fc197ba4') AS source_ok,
       CASE WHEN a.mac<>c.mac THEN
           a.scan_ip=c.ip AND c.ip<>'' AND c.claim IS NULL
           AND NOT EXISTS(SELECT 1 FROM agents b WHERE b.agent_id<>a.agent_id AND
              (b.host=a.host OR lower(b.agent_id)=a.host OR b.mac IN (a.mac,c.mac)))
           AND (SELECT count(*) FROM cards b WHERE b.host=a.host OR b.mac IN (a.mac,c.mac))=1
           AND (SELECT count(*) FROM adapters b WHERE b.owner=a.host AND b.mac IN (a.mac,c.mac))=2
           AND (SELECT count(*) FROM app.inventory_host_sql_contexts b
                WHERE lower(b.hostname)=a.host AND upper(translate(b.mac_address,'-:',''))=c.mac)=1
       ELSE false END AS dual_unique,
       c.runtime->>'agent_version' AS inventory_version,
       c.runtime#>>'{inventory_delivery,outcome}' AS delivery_outcome,
       c.claim->>'id' AS uid, c.claim->>'hardware_hash' AS hardware,
       c.runtime->>'inventory_agent_id' AS reported_uid,
       c.runtime->>'inventory_hardware_hash' AS reported_hardware,
       c.runtime->'inventory_queue_depth' AS pending_inventory,
       c.runtime->'inventory_dead_letter_depth' AS dead_inventory,
       c.runtime->'scan_outbox_depth' AS pending_scan,
       c.runtime->'scan_dead_letter_depth' AS dead_scan,
       c.health->'system_drive_free_gb' AS free_gb, c.health->'pending_reboot' AS reboot,
       k.scan_key_sha256 AS key_hash, k.inv_key_sha256 AS inventory_key_hash,
       coalesce(t.busy,0) AS busy, coalesce(t.updating,0) AS updating,
       EXISTS(SELECT 1 FROM scan.scan_jobs j WHERE j.agent_id=a.agent_id
              AND j.status IN ('queued','processing')) AS job,
       u.id AS task_id, u.created_at, u.status AS task_status, u.payload_json::jsonb AS payload,
       nullif(u.result_json,'')::jsonb AS result, u.dedupe_key,
       (SELECT count(*) FROM scan.scan_tasks x WHERE x.command='self_update'
        AND x.status IN ('queued','delivered','acknowledged')) AS total_active,
       NOT EXISTS(SELECT 1 FROM agents b WHERE b.agent_id<>a.agent_id AND
                  (b.host=a.host OR lower(b.agent_id)=a.host OR b.mac=a.mac))
       AND (SELECT count(*) FROM cards b WHERE b.host=a.host OR b.mac=a.mac)=1
       AND c.mac=a.mac AS unique_card
FROM agents a
LEFT JOIN LATERAL (SELECT * FROM cards b WHERE b.host=a.host
    AND (b.mac=a.mac OR a.version='1.4.26')
    ORDER BY (b.mac=a.mac) DESC NULLS LAST LIMIT 1) c ON true
LEFT JOIN app.agent_api_keys k ON k.agent_id=a.agent_id AND k.contested_count=0
    AND k.scan_key_enc IS NOT NULL AND k.inv_key_enc IS NOT NULL
LEFT JOIN active t ON t.agent_id=a.agent_id
LEFT JOIN latest u ON u.agent_id=a.agent_id
LEFT JOIN receipt src ON src.agent_id=a.agent_id
LEFT JOIN failures fail ON fail.agent_id=a.agent_id
WHERE (:host_filter='' OR a.agent_id=:host_filter)
ORDER BY a.agent_id
""")


DUAL_HISTORY = text("""
SELECT agent_id, id, status FROM scan.scan_tasks
WHERE command='self_update' AND dedupe_key LIKE 'fleet-%'
  AND payload_json::jsonb->>'expected_version'='1.4.51'
""")


def pilot_progress(rows, tasks, pins, now):
    """Only distinct, newly reported hosts on their original cards can open the next wave."""
    by_host = {}
    for row in rows:
        host = row["agent_id"]
        # Ambiguous reports must not promote the next wave by last-row wins.
        by_host[host] = None if host in by_host else row
    verified = set()
    failures = 0
    for task in tasks:
        host = task["agent_id"]
        row = by_host.get(host)
        if task["status"] in ("queued", "delivered", "acknowledged"):
            continue
        if (task["status"] != "completed" or not row or row.get("host") != host
                or row["task_status"] != "completed" or row["task_id"] != task["id"]
                or host not in pins or host in verified):
            failures += 1
            continue
        result = row["result"]
        if not isinstance(result, dict) or not isinstance(row["payload"], dict):
            failures += 1
            continue
        if not (row["version"] == row["inventory_version"] == "1.4.51"
                and all(type(row[k]) is int for k in ("created_at", "full_at", "seen", "last_seen_at"))
                and 0 < row["created_at"] <= row["full_at"] <= row["seen"] <= now
                and row["created_at"] <= row["last_seen_at"]
                and 0 <= now - row["seen"] <= 720 and 0 <= now - row["last_seen_at"] <= 720):
            continue
        if (row["unique_card"] and row["mac"] and row["delivery_outcome"] == "ack"
                and hashlib.sha256(row["mac"].encode()).hexdigest() == pins[host]["inventory"]
                and row["key_hash"] and row["inventory_key_hash"]
                and row["key_hash"] != row["inventory_key_hash"]
                and row["uid"] and row["uid"] == row["reported_uid"]
                and row["hardware"] and row["hardware"] == row["reported_hardware"]
                and result.get("verified") is True and type(result.get("msi_exit_code")) is int
                and result["msi_exit_code"] == 0 and result.get("previous_version") == "1.4.26"
                and result.get("current_version") == result.get("expected_version") == "1.4.51"
                and result.get("msi_sha256") == row["payload"].get("msi_sha256")
                == "f26e233377314b8c3de67aed99a7e2667b91851dd8d9eab2d661145c88001f66"):
            verified.add(host)
        else:
            failures += 1
    return dict(dual_issued=len(tasks), dual_verified=len(verified), dual_failed=failures)


def observe(store, host="", *, pins=None):
    with store._pg_engine.connect() as connection:
        connection.exec_driver_sql("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        connection.exec_driver_sql("SET LOCAL statement_timeout='8s'")
        rows = [dict(row) for row in connection.execute(OBSERVATION, {"host_filter": host}).mappings()]
        if pins and not host and rows:
            tasks = connection.execute(DUAL_HISTORY).mappings().all()
            progress = pilot_progress(rows, tasks, pins, int(time.time()))
            for row in rows:
                row.update(progress)
        return rows
