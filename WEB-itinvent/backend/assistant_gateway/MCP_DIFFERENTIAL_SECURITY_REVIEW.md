# MCP differential security/contract review — OpenCode v1

Дата: текущая ветка `feat/oc3-server-read-mcp`. Scope: uncommitted diff MCP expansion (`assistant_gateway/mcp.py`, MCP boundary tests, pagination fixes in office/warehouse, truthful metadata in KB/voice). Review основан на двух независимых read-only аудитах и последующих исправлениях; production не проверялся.

## Исправлено после аудита

- Unknown/misspelled tool arguments теперь отклоняются на MCP boundary до execution (`-32602`), включая no-args tools; `additionalProperties:false` выставляется и для пустых object schemas.
- Output shaping reconciles list counters: при физическом обрезании `count/returned_count` соответствуют фактической странице, исходные значения сохраняются как `pre_truncation_*`, `truncated=true` выставляется правдиво.
- `warehouse.it_requests.search` пробрасывает existing opaque cursor и возвращает `next_cursor`; `office.tasks.search` и `office.mail.search` получили server-backed `offset/next_offset`; contacts truncation стал truthful; KB count/page metadata и voice total/truncated стали truthful.
- Batch execution ограничен: не более 4 tool calls в batch и общий deadline 120 секунд; aggregate byte cap по-прежнему останавливает последующие executions.
- MCP-visible descriptions больше не ссылаются на недоступные ACT/attachment/buttons для ключевых chat/files/AD tools.
- `itinvent.audit.dismissed_with_equipment` исключён из MCP v1 до устранения N+1 fan-out.
- Admin IP allowlist применяется на каждом MCP HTTP request после grant authentication.
- Добавлен server-side grant revocation: `POST /api/v1/assistant/grant/revoke` заносит `jti` в существующий auth runtime store до expiry; `_load_user_for_grant` fail-closed проверяет revoked grant перед session/user/permission checks.
- Grant остаётся криптографически привязанным к `sub`/`sid` через signed claims, а серверная проверка подтверждает активность именно этой пары user+session на каждом request. Это проверяемая сервером привязка к пользователю и разрешённой сессии; hardware/device attestation отдельно не реализован.
- Внутри batch выполняется повторная server-side revalidation user/session/permission перед каждым executable item; revocation останавливает последующие items того же batch.
- Admin/custom permissions контракт согласован: при `use_custom_permissions=True` admin не получает unconditional bypass ни в shared API dependencies, ни в AI tool permission checks. Matrix и grant boundary tests фиксируют оба случая.
- Добавлены per-user MCP controls: не более 2 concurrent tool executions и 30 tool calls/minute на сотрудника через существующий `auth_runtime_store_service`/rate-limit guard. Это ограничивает способность одного пользователя занять общий executor pool.
- MCP results теперь сериализуются как nonce-delimited untrusted trust envelope (`UNTRUSTED_tool_result`) в text representation и `mcp_trust` metadata в structured payload. Это делает boundary machine-readable для клиента/модели, но не заменяет server-side enforcement.
- `office.mail.get_message` получил canonical text projection: raw `body_html` не дублируется модели, HTML script/style/head содержимое удаляется, при отсутствии text body создаётся plain-text projection и сохраняются truthful `body_html_present/body_html_bytes`.
- Общая `ai_chat` database resolution стала fail-closed для explicit unknown/unconfigured `database_id`, а не silently fallback в current/default.
- `assistant_mcp_call` audit enriched non-secret correlation hashes `grant_jti_hash/session_hash`.

## Оставшиеся high/medium риски

1. **Prompt injection не может быть устранён одним envelope.** Trust envelope теперь machine-readable, а серверный enforcement не зависит от поведения модели: ACT/artifact/delivery/meta не выполняются, object access и database targeting проверяются сервером. Однако вредоносный текст всё ещё может повлиять на качество ответа или локальный document-editing agent. Нужны real OpenCode negative tests и отдельный Desktop-side enforcement перед ACT/OfficeAgent.
2. **Grant revocation реализован, но hardware/device attestation нет.** Grant по-прежнему bearer credential внутри активной user session. Server-side revocation по `jti` есть; binding к user/session проверяется сервером; криптографической привязки к конкретному устройству/процессу нет.
3. **Cancellation частично ограничена non-cooperative drivers.** Queued execution теперь отменяется до worker start, batch items pre-register exact invocation generations, SQL Server использует best-effort pyodbc `SQLCancel` и cumulative deadlines, а waiter timeout не освобождает execution ownership преждевременно. Однако уже исполняющийся non-cooperative SQL/EWS/filesystem call нельзя гарантированно уничтожить в threadpool; exchangelib не имеет безопасного per-request cancellation, поэтому running work завершается truthfully и не объявляется остановленной раньше времени.
4. **Performance fan-out частично остаётся** в computers/software normalized projection, broad inventory scans, full SQL pagination announcements и production-scale PostgreSQL/SQL Server validation. KB candidate prefilter/FTS ACL batching, voice immutable-file caching, tasks open-status fan-out, announcements selective hydration/SQL feed prefilter, equipment expansion batching, computers ordinary-search N+1 и mail bounded fan-out уже частично устранены с before/after evidence в `MCP_PERFORMANCE_REVIEW.md`.
5. **Audit расширен частично.** Structured MCP audit теперь включает normalized client ip/network zone, result bytes, outcome/error code, latency и non-secret grant/session hashes; request arguments, grant material и tool payloads не логируются. Остаётся optional enhancement: database id и более granular denial reason без риска утечки пользовательского ввода.
6. **Rate/concurrency controls теперь используют shared state.** Counter rate-limit использует shared auth runtime store/PostgreSQL, а per-user concurrency переведена на fixed shared slot leases с heartbeat/fencing-token release. Остаётся обязательная production-like PostgreSQL validation и deployment review: crash recovery является TTL-based, а не бесконечной гарантией при полной потере runtime store.

## Что проверено как удовлетворительное

- Нет пути выполнения ACT/artifact/delivery/meta через MCP v1; allowlist READ-only fail-closed.
- Permissions проверяются на `tools/list` и перед каждым `tools/call`; registry повторяет проверку.
- MCP `database_id` fail-closed; multi-db targeting через MCP отключён (`single` mode).
- Horizontal object access в проверенных mail/tasks/files/KB paths остаётся user-scoped.
- Output byte budgets enforced, включая conservative учёт duplicated structured/text representation.

## Verification limits

Это статический differential review и boundary tests, не production penetration test. Реальный OpenCode/DeepSeek end-to-end tool selection ещё требует живого isolated backend/desktop harness.
