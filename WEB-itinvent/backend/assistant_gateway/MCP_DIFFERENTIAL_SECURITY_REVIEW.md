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

## Оставшиеся high/medium риски

1. **Prompt injection через содержимое писем/KB/transcripts остаётся архитектурным риском.** MCP instructions доходят до pinned OpenCode, но нет nonce-wrapping/normalization аналога server-side `UNTRUSTED_TOOL_RESULT`. ACT на сервере не выполняется, shell/webfetch в OpenCode запрещены, однако локальный document-editing agent может быть misled. До release стоит ввести machine-readable trust envelope/serializer и negative prompt-injection tests.
2. **Grant остаётся bearer credential без server-side per-grant revocation/device attestation.** Session revocation и permission revocation работают на следующем HTTP request, binding_id предсказуем и проверяется client-side. Требуется server-side grant registry/revocation и server-verified binding.
3. **Custom permissions для admin противоречивы:** часть слоёв делает unconditional admin bypass. Нужно выбрать контракт (admin unrestricted или custom-restricted), зафиксировать и покрыть matrix tests.
4. **Нет per-user concurrency/rate limit.** Есть global executor admission control и batch caps, но один MCP client может создать много parallel HTTP requests и конкурировать с server AI chat.
5. **Per-call revalidation фактически per HTTP batch snapshot.** Revocation во время длинного batch остановит следующий HTTP request, но не обязательно оставшиеся items текущего batch.
6. **Performance fan-out частично остаётся** в существующих read tools: KB full-index scan, voice filesystem scan, MFU/equipment broad scans, open-tasks multi-status merge. Они уже существуют в server AI, но MCP делает их доступными OpenCode; нужны batching/index/cache и отдельные performance tests.
7. **Mail detail output shaping может быть слишком агрессивным** для `body_html/body_text`; нужен специальный canonical text projection.
8. **Общая ai_chat semantics invalid database_id отличается от MCP edge:** unknown explicit id может fallback'ить к current вне MCP. MCP edge fail-closed, но общий контракт стоит исправить отдельно.
9. **Audit correlation ограничена:** нет jti hash/session hash/client ip/database id/result bytes/denial reason в `assistant_mcp_call`.

## Что проверено как удовлетворительное

- Нет пути выполнения ACT/artifact/delivery/meta через MCP v1; allowlist READ-only fail-closed.
- Permissions проверяются на `tools/list` и перед каждым `tools/call`; registry повторяет проверку.
- MCP `database_id` fail-closed; multi-db targeting через MCP отключён (`single` mode).
- Horizontal object access в проверенных mail/tasks/files/KB paths остаётся user-scoped.
- Output byte budgets enforced, включая conservative учёт duplicated structured/text representation.

## Verification limits

Это статический differential review и boundary tests, не production penetration test. Реальный OpenCode/DeepSeek end-to-end tool selection ещё требует живого isolated backend/desktop harness.
