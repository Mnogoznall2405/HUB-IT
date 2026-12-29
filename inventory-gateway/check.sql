-- One snapshot for key ownership, both sides of the MAC binding and the durable hint.
-- Zero rows denies the socket. A row with NULL authorizes it without a refresh.
WITH owners AS MATERIALIZED (
    SELECT lower(agent_id) AS name
    FROM app.agent_api_keys
    WHERE inv_key_sha256 = @digest
    LIMIT 2
), host AS MATERIALIZED (
    SELECT hostname, payload_json::jsonb AS doc
    FROM app.inventory_hosts
    WHERE mac_address = @mac AND hidden_at IS NULL
      AND ((SELECT count(*) FROM owners) = 1 AND (SELECT min(name) FROM owners) = @host
           OR @configured AND NOT EXISTS (SELECT FROM owners))
), control AS (
    SELECT payload_json::jsonb -> 'refresh' AS request
    FROM app.json_documents
    WHERE file_name = 'inventory-control-' || @mac || '.json'
)
SELECT CASE WHEN request ->> 'hostname' = @host
                 AND jsonb_typeof(request -> 'id') = 'string'
                 AND request ->> 'id' ~ '^[a-f0-9]{32}$'
                 AND coalesce(request -> 'completed_at', 'null'::jsonb) IN ('null'::jsonb, '0'::jsonb, 'false'::jsonb)
                 AND CASE WHEN request ->> 'expires_at' ~ '^[0-9]{1,12}$'
                          THEN (request ->> 'expires_at')::bigint > extract(epoch FROM statement_timestamp())
                          ELSE false END
            THEN request ->> 'id' END AS pending
FROM host
JOIN app.json_documents AS owner
  ON owner.file_name = 'inventory-identity-' || @uid || '.json'
 AND owner.payload_json::jsonb = jsonb_build_object('mac', @mac::text)
LEFT JOIN control ON true
WHERE lower(coalesce(host.hostname, doc ->> 'hostname')) = @host
  AND upper(translate(coalesce(nullif(doc ->> 'mac_address', ''), @mac), ':-.', '')) = @mac
  AND doc -> 'inventory_identity' -> 'id' = to_jsonb(@uid::text)
  AND doc -> 'inventory_identity' -> 'hardware_hash' = to_jsonb(@hardware::text);
