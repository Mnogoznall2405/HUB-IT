# MCP performance review — findings and remediation queue

Независимый read-only audit 67 MCP READ tools. Главный вывод: MCP shaping ограничивает внешний ответ, но не снижает внутреннюю стоимость инструментов.

## P0

1. **Cancellation/timeout defect.** `ai_chat/tools/registry.py` держит max 12 workers/24 pending. `future.result(timeout)` возвращает ошибку, но running SQL/EWS/file/COM thread продолжает работу. Кроме того, в `finally` обе ветки проверяют `future.done()`, поэтому queued future никогда не `cancel()`'ится. Минимальный fix: `else: future.cancel()`; дальше — cooperative cancellation/deadline в tool context и service-level timeouts.
2. **Двойной threadpool.** MCP обрабатывает call в FastAPI/anyio threadpool, а registry занимает отдельный ai-tool worker. Heavy MCP call держит минимум два потока плюс внешнее соединение. Нужен async/submit API registry без второго blocking wait.
3. **MCP duplicate output.** Один и тот же payload помещается в `structuredContent` и как JSON text в `content`, почти удваивая memory/serialization/response size. Для больших payloads нужен короткий text fallback вместо полного duplicate JSON.
4. **Batch deadline/cancellation ограничены.** Batch сериализован, deadline предотвращает только запуск следующих calls; `notifications/cancelled` и disconnect не останавливают уже выполняющийся heavy read. Нужны request-id→future mapping, queued cancellation и cooperative checkpoints.

## P1 hotspots

- **Universal equipment search:** 16-column leading-wildcard `LIKE` + отдельный `COUNT`; AI tool может повторять search до 3 раз. Приоритет: точечный indexed lookup для inventory digits, прекращение повторных expansions, narrow indexed searches, убрать/кэшировать COUNT.
- **Announcements:** list читает все announcements и auxiliary aggregates целиком, фильтрует/пагинирует в Python; get также загружает глобальные состояния. Нужны SQL visibility/date/status/search filtering, SQL pagination и batch auxiliary loading только для page IDs.
- **Computers:** full visible scan до pagination + до 20 N+1 `load_host`; software/changes scans загружают все visible hosts/large software inventories. Нужны store-level filtering/pagination и проекции/индексы.
- **Mail:** read tools имеют timeout до 180 секунд; mailbox fan-out последовательный; sender/recipient person lookup может повторяться. Нужны общий wall budget, per-mailbox deadline/partial results, TTL/singleflight cache.

## P2 hotspots

- **Consumables/entity resolve/analytics:** справочники и до 10k equipment rows выгружаются и фильтруются в Python; переносить filtering/grouping в SQL и кэшировать справочники.
- **MFU:** читается вся runtime state table и JSON-parse всех rows; нормальный путь не всегда закрывает connection. Нужен `finally close`, TTL cache и selective rows/columns.
- **Voice:** worst-case scan сотни report JSON files и десятки/сотни МБ parsing на один search. Нужен incremental index по `(path,mtime,size)` или короткий mtime-aware cache.
- **KB:** fallback retrieval может читать все chunks; `kb_articles.json` перечитывается на каждый вызов. Нужен indexed retrieval и `(mtime,size)` cache.
- **Tasks:** default open-status делает до 3 paginated `list_tasks` проходов и Python merge. Нужен один SQL `status IN (...)`/`status_group=open` режим.
- **Warehouse:** one-shot `ThreadPoolExecutor` на каждый вызов добавляет третий поток; лучше прямой `asyncio.run` в worker или shared bounded executor с реальной cancellation semantics.

## Очередь исправлений

1. Исправить registry cancellation bug.
2. Убрать duplicate MCP output representation для больших payloads.
3. Ограничить MCP tool timeout общим wall budget и ввести cancellation propagation.
4. Исправить announcements SQL pagination/aggregates.
5. Оптимизировать universal equipment search/repeated expansion.
6. Убрать computers N+1 и перенести filtering ниже.
7. MFU connection close/cache, KB/Voice caching, tasks status group.
8. После исправлений измерять p50/p95, SQL count/time, worker occupancy и response size до/после в одинаковой среде.

Эти проблемы в основном pre-existing/amplified, а не введены MCP v1, но MCP делает их доступными внешнему automation client и поэтому повышает их приоритет.

## Implementation status after practical remediation pass

- **P0 cancellation/executor — PARTIAL FIXED.** Async registry execution path is now shared by server AI and MCP; queued/capacity accounting and timeout classification are covered by `test_ai_run_stability.py`. MCP no longer holds a second anyio worker while waiting for the ai-tool future. Already running SQL/EWS/file/COM operations still finish at driver/service timeout; thread killing is intentionally not implemented.
- **P0 double threadpool — FIXED for MCP wait path.** The endpoint awaits the shared registry future asynchronously; blocking tool execution remains inside the existing bounded ai-tool executor by design.
- **P0 duplicate MCP output — OPEN/BLOCKED.** Do not remove either representation until the exact pinned OpenCode consumer path is verified. Current upstream evidence indicates `structuredContent` may be what reaches the model, but this must be confirmed against the pinned runtime before changing the wire contract.
- **P0 batch cancellation — PARTIAL.** Per-item revalidation/deadline prevents starting subsequent items; true cancellation of an already running driver operation remains service-dependent.
- **Warehouse third thread — FIXED.** Normal worker path drives the coroutine in the existing ai-tool worker and `asyncio.wait_for` cooperatively cancels it. Regression: `test_warehouse_coroutine_has_bounded_wait` passes.
- **MFU connection close — FIXED.** Persisted runtime read closes sqlite connection in `finally`, including exception paths; regression test added.
- **MFU cache key collision — FIXED.** unrestricted, empty and concrete owner scopes now have distinct cache keys; regression test added.
- **MFU SNMP community exposure — FIXED for AI projection.** `used_community` is removed before runtime is returned by the AI tool; regression test added.
- **KB owner metadata stale FTS — FIXED.** `owner_user_id` and `created_by` are part of indexed content hash, so ownership changes force reindexing.
- **KB/Voice/tasks/announcements/computers/mail — OPEN.** These remain the next hotspot groups and still require source-level filtering/pagination plus before/after measurements.

Final verification for this pass: combined MCP/stability/MFU/warehouse selection **130 passed**; targeted MFU security regressions **2 passed**.
