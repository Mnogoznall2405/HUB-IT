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

- **P0 cancellation/executor — FIXED for queued/wait ownership; PARTIAL for running driver operations.** Async registry execution path is shared by server AI and MCP. Queued futures are cancelled, capacity accounting is completion-callback based, and explicit caller cancellation no longer releases per-user MCP slots early. Already running SQL/EWS/file/COM operations still finish at driver/service timeout; thread killing is intentionally not implemented.
- **P0 double threadpool — FIXED for MCP wait path.** The endpoint awaits the shared registry future asynchronously; blocking tool execution remains inside the existing bounded ai-tool executor by design.
- **P0 duplicate MCP output — FIXED for pinned OpenCode v2.4.3 direct tools.** Independent consumer audit confirmed DeepSeek receives only `content[].text`; `structuredContent` was dead weight in this configuration. The server now emits one canonical compact JSON text inside the trust envelope and no structured duplicate. Same-process microbenchmark on an 18-item Cyrillic task payload: wire/result bytes **22581 → 11568 (-48.8%)**, serialization p50 **1.96 → 0.58 ms (-70.6%)**, p95 **3.58 → 0.60 ms**, tracemalloc peak **150788 → 82961 bytes (-45.0%)**. Model-visible JSON content is preserved; token reduction is not claimed because OpenCode already sent only the text copy.
- **P0 batch deadline propagation — FIXED for registry wait/context.** Batch deadline is passed as an absolute monotonic deadline into `AiToolExecutionContext` and narrows `execute_bounded_async` waiting. Voice file scans have cooperative cancellation checkpoints; warehouse coroutine waits are narrowed by the same deadline. This still does not kill an already blocked non-cooperative driver call.
- **P0 MCP cancellation — FIXED for queued/cooperative execution.** `notifications/cancelled` is mapped primarily by `(user, grant jti, JSON-RPC id)` to a cooperative cancellation event, including cancellation-before-registration tombstones, duplicate concurrent id rejection, safe id reuse after completion and shared auth-runtime propagation for multi-worker routing. Client disconnect and in-flight grant revocation are cooperative hints. A running non-cooperative SQL/EWS operation is not falsely reported as stopped.
- **Warehouse third thread — FIXED.** Normal worker path drives the coroutine in the existing ai-tool worker and `asyncio.wait_for` cooperatively cancels it. Regression: `test_warehouse_coroutine_has_bounded_wait` passes.
- **MFU connection close — FIXED.** Persisted runtime read closes sqlite connection in `finally`, including exception paths; regression test added.
- **MFU cache key collision — FIXED.** unrestricted, empty and concrete owner scopes now have distinct cache keys; regression test added.
- **MFU SNMP community exposure — FIXED for AI projection and persistence.** `used_community` is removed before runtime is returned by the AI tool and is no longer written into persisted `runtime_json`; regression tests cover both boundaries. Existing historical persisted copies, if any, require separate controlled operational cleanup and were not rewritten automatically.
- **KB owner metadata stale FTS — FIXED.** `owner_user_id` and `created_by` are part of indexed content hash, so ownership changes force reindexing.
- **Tasks open-status fan-out — FIXED.** `status=open` now executes as one source-level `status IN ('new','in_progress','review')` query path instead of three `list_tasks` invocations plus Python merge/re-pagination. Regression test proves one service invocation and correct logical offset pagination.
- **Voice report scanning/parsing — PARTIAL FIXED.** Parsed `*_report.json` documents and their lowercase search projections are cached by immutable `(path, mtime_ns, size)` file versions in a bounded process-local LRU; bounded discovery uses `os.scandir` metadata instead of repeated path probes. Synthetic corpus fingerprints matched exactly; scan p50 **484.67 → 82.25 ms (5.89×)** and repeated search p50 **678.95 → 99.78 ms (6.80×)**. This still performs a bounded directory walk because no producer-maintained manifest/index exists.
- **KB parsed-document loading — PARTIAL FIXED.** Repeated KB reads use a version-keyed cache of the shared source document with per-caller ACL filtering preserved. Stores without an atomic version probe now bypass caching rather than risk stale shared JSON visibility. Synthetic isolated sqlite benchmark, 300 articles: p50 **7.163 → 4.357 ms (-39.2%)**, p95 **10.447 → 6.655 ms**. Indexed retrieval/FTS fallback remains open.
- **Announcements auxiliary hydration — PARTIAL FIXED.** Attachments, social state, taxonomy and polls are now loaded in indexed ID batches for surviving candidates/the selected page rather than for the whole table. Exact bookmark/attachment filters are SQL pre-filters; correctness-critical ACL/audience/viewer ordering remains Python-exact. Synthetic sqlite benchmark (700 announcements, interleaved medians): default feed **101.56 → 48.04 ms (2.11×)**, MCP-like filtered feed **105.12 → 45.08 ms (2.33×)**, auxiliary rows **8938 → 1107-1276**. Deterministic fingerprints matched baseline in 14/14 scenarios. The primary announcement row scan/ACL remains O(N), so full SQL pagination is still open.
- **Universal equipment compound expansion — PARTIAL FIXED.** Independent type/place fallback terms are fetched as one rows-only UNION batch instead of separate universal searches; expansion totals are not consumed, so duplicate COUNT queries are avoided. Deterministic synthetic harness: SQL round trips **5 → 2**, COUNT queries **3 → 1**, returned inventory ids unchanged. General full-scan indexing/exact-search work remains open.
- **Computers ordinary-search N+1 — PARTIAL FIXED.** Ordinary AI computer cards reuse the already enriched page and no longer perform one inventory-host reload per card (before: up to 10 extra host reads at the AI limit; after: 0, regression-enforced). Full-host reload remains only for outlook/profile detail rows. Store-level filtering/pagination and software/changes scans remain open.
- **Mail fan-out — PARTIAL FIXED.** Notification-feed mailbox reads now use bounded concurrency, shared wall deadlines, per-mailbox deadlines and truthful partial metadata; non-cooperative EWS worker threads are abandoned rather than falsely reported as stopped. Repeated immutable sender/recipient person projections are reused within a request. Synthetic three-mailbox benchmark, 260 ms per mailbox: feed p50 **790.45 → 269.19 ms**, max concurrent mailbox I/O **1 → 3** as configured, repeated person-filter lookups **18 → 9**. Direct single-mailbox search/get operations still depend on EWS/driver timeouts and have no true driver cancellation.
- **Isolated load harness — PARTIAL FIXED.** `scripts/loadtest_assistant_mcp.py` now provides a disposable loopback-only mixed MCP/server-AI/Hub HTTP ladder. Initial synthetic sqlite ladder `1/5/10/25/50/100` completed with **738 measurement requests, 481 MCP tool calls, 0 errors**; p95 was **17.03/27.11/33.68/40.64/92.31/1763.02 ms**, throughput reached **65.20 rps**, fairness at 100 users was **0.873772**, max executor in-flight was **6**, RSS max **258.5 MB**, and recovery probes succeeded. This is a short harness sanity run, not production capacity evidence; longer production-like validation remains required.

  Additional isolated runs on the same harness:
  - cancellation storm (`both` notify/disconnect, 10 users × 2 parallel calls, cooperative 1200 ms delay): 20 cancellation targets produced 9 `tool_cancelled` and 10 client aborts, one target completed before cancellation; cancel notifications p95 **137.45 ms**, target observation p95 **309.4 ms**, final executor `in_flight=0`, `leaked_now=0`, recovery probes passed;
  - overload (`10/25/50` users × 2 parallel calls, 1200 ms cooperative delay): capacity saturated truthfully at executor `in_flight=36/36`, excess calls failed as `tool_capacity_exceeded` rather than corrupting accounting, fairness stayed **0.848944+** at 50 users, final `in_flight=0`, `leaked_now=0`, recovery probes passed. The high error rate under deliberate overload is expected backpressure evidence, not a silent failure.

Verification completed before the tasks/output pass: combined MCP/stability/MFU/warehouse selection **137 passed**. After the output/tasks changes the targeted output contract and open-status regressions pass; final broad verification is recorded in `MCP_OC3_STATUS.md` after the commit gate.
