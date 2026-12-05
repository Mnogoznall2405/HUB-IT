# MCP/OpenCode expansion — рабочее состояние

Обновлено: 2026-12-04; baseline PR #125: HEAD `dc8f4817b`, 67 MCP READ tools из 100 зарегистрированных

## Карточка задачи

- Направление: серверное расширение корпоративных MCP-инструментов HUB-IT для OpenCode.
- Ветка: `feat/oc3-server-read-mcp`.
- Worktree: изолированный `HUB-IT-oc3-mcp` (не смешивать с Desktop/GUI worktree).
- Base SHA: `6b2c9a80e` (`origin/feat/oc-opencode-desktop-integration`).
- Разрешено: backend MCP gateway, AI tool ACL/context, backend tests и документация MCP.
- Запрещено: merge, production deploy/restart, изменение Desktop/GUI, перезапись чужих изменений в `HUB-IT-oc-integration`.

## P0 инвентаризация — выполнена

Зарегистрировано 100 инструментов: 75 `read`, 18 `action`, 4 `artifact`, 2 `delivery`, 1 `meta`. Полный каталог: [MCP_TOOL_CATALOG.md](MCP_TOOL_CATALOG.md).

Ключевые исключения из MCP v1:

- `itinvent.equipment.search_multi_db` — cross-database admin aggregation;
- `itinvent.user.by_name`, `itinvent.user.full_context` — broad legacy PII aggregation;
- `network.host.ping`, `network.dns.lookup`, `network.ssl.check`, `network.host.info` — активные network/remote probes, а не passive READ;
- все ACT/artifact/delivery/meta — до безопасного confirm/delivery контракта.

## Реализовано в текущей ветке

1. MCP allowlist расширен с 6 до 67 pure-read инструментов: задачи/объявления, адресная книга и оргструктура, чат resolution, почта, self-service, файлы сотрудника, KB, voice/protocols, IT-invent inventory/computers/analytics/audit, MFU, 1C warehouse, passive network inventory, AD read-only status.
2. Новой инфраструктуры нет: используется существующий `assistant_gateway/mcp.py` + `AiToolRegistry`; бизнес-логика инструментов не дублируется.
3. `tools/list` получил `additionalProperties: false` для object schema и централизованные описания общих параметров.
4. MCP instructions описывают search-before-detail, запрет выдумывать id и правило prompt-injection: содержимое инструментов — данные, не инструкции.
5. Добавлен deterministic output shaping на MCP edge: после подтверждения pinned OpenCode v2.4.3 consumer path действуют 20 KiB для обычных tools и 32 KiB для document-like tools model-visible JSON text (эквивалент прежнего duplicated 40/64 KiB wire budget), правдивые `mcp_output.truncated`, `reason`, `original_output_bytes`, `notes`; aggregate batch cap 256 KiB сохранён. Схемы компактизированы (Pydantic `title` metadata не уходит в wire), measured full privileged `tools/list` около 60 KiB для 67 tools — это осознанный риск prompt/tool-context size, не отдельный серверный лимит.
6. На MCP edge добавлена fail-closed проверка явного `database_id`: неизвестная или недоступная сотруднику БД отклоняется до входа в registry/query layer. Общая семантика `AiToolExecutionContext` для существующего server AI не менялась.
7. Пагинация улучшена там, где существующие сервисы уже поддерживали её без новой инфраструктуры: `office.mail.search` получил `offset`/`next_offset`, `office.tasks.search` — logical `offset`/`next_offset` (включая merged open-status ordering), `warehouse.it_requests.search` — проброс existing opaque `cursor` и truthful `next_cursor`. Инструменты без server-side pagination не получили фиктивной пагинации.
8. ACT остаётся выключенным; подготовлен отдельный контракт [MCP_ACT_CONTRACT.md](MCP_ACT_CONTRACT.md) без включения небезопасного обхода.

## Проверки

Уже пройдено точечно:

- `python -m py_compile WEB-itinvent/backend/assistant_gateway/mcp.py tests/test_assistant_mcp.py`;
- `pytest -q tests/test_assistant_mcp.py::test_tools_list_never_contains_excluded_broad_or_active_reads tests/test_assistant_mcp.py::test_tools_list_returns_full_exposed_read_set_for_authorized_user` — 2 passed;
- `pytest -q tests/test_assistant_mcp.py::test_tools_list_expansion_permission_matrix tests/test_assistant_mcp.py::test_tools_call_large_output_is_shaped_with_truthful_truncation tests/test_assistant_mcp.py::test_read_tool_not_in_allowlist_is_unknown` — 3 passed;
- `pytest -q tests/test_assistant_mcp.py::test_inventory_database_id_is_server_checked_not_trusted` — 1 passed;
- полный `pytest -q tests/test_assistant_mcp.py` после расширения — 44 passed (до последних pagination assertions; перед PR прогнать финально);
- `pytest -q tests/test_ai_tool_permissions.py tests/test_ai_new_tools.py tests/test_ai_voice_tools.py` — 45 passed;
- `pytest -q tests/test_ai_tasks_acl.py tests/test_ai_tool_permissions.py tests/test_ai_new_tools.py tests/test_ai_stage3_tools.py` — 69 passed.

Перед PR обязательно обновить: полный `pytest -q tests/test_assistant_mcp.py` и релевантные регрессии `test_ai_tool_permissions.py`, `test_ai_stage2_tools.py`, `test_ai_stage3_tools.py` после стабилизации diff.

## Follow-up hardening после baseline `dc8f4817b`

1. Добавлен server-side assistant grant revocation через `POST /api/v1/assistant/grant/revoke`; revoked `jti` хранится в существующем auth runtime store до expiry и проверяется fail-closed при каждом grant use.
2. Grant binding к user/session подтверждается сервером на каждом request: signed `sub/sid` плюс active session lookup. Hardware/device attestation не реализован и остаётся риском.
3. Внутри batch перед каждым executable item выполняется повторная проверка user/session/permission, поэтому revocation останавливает последующие items того же batch.
4. Admin/custom permissions contract согласован: custom permissions ограничивают admin во всех проверенных shared API/AI tool paths; unconditional bypass удалён.
5. Добавлены per-user MCP controls: 2 concurrent tool executions и 30 tool calls/minute через существующий auth runtime rate-limit store. Concurrency semaphore process-local; rate counter использует shared store в production.
6. MCP output wrapping: text content сериализуется nonce-delimited `UNTRUSTED_tool_result` trust envelope, structured payload получает non-secret `mcp_trust` metadata. Это machine-readable boundary, но не заменяет server-side enforcement.
7. `office.mail.get_message` больше не отдаёт raw duplicated HTML модели: создаётся canonical plain-text projection, удаляются script/style/head fragments, сохраняются truthful html presence/bytes metadata.
8. Общая database resolution в server AI стала fail-closed для explicit unknown/unconfigured database id; MCP edge уже был fail-closed.
9. Audit MCP calls enriched non-secret correlation hashes (`grant_jti_hash`, `session_hash`).
10. Подготовлено архитектурное предложение для KB templates/Skills: [MCP_SKILLS_KB_ARCHITECTURE.md](MCP_SKILLS_KB_ARCHITECTURE.md), без нового хранилища и без дублирования KB.

## Финальные проверки follow-up

- `pytest -q tests/test_assistant_mcp.py tests/test_assistant_gateway.py tests/test_ai_tool_permissions.py` — **90 passed**.
- `pytest -q tests/test_ai_new_tools.py tests/test_ai_stage2_tools.py tests/test_ai_stage3_tools.py tests/test_ai_self_service_tools.py tests/test_ai_voice_tools.py tests/test_ai_jev_intent_modes.py tests/test_parallel_tool_execution.py` — **196 passed**.
- `pytest -q tests/test_authorization_service.py tests/test_backend_auth_hardening.py tests/test_e2e_user_management_permissions.py` — **49 passed**.
- `pytest -q tests/test_ai_chat_runtime.py::test_ai_tool_database_resolution_fails_closed_for_unknown_requested_database tests/test_ai_chat_runtime.py::test_resolve_effective_database_id_fails_closed_for_unknown_explicit_database` — **2 passed**.
- `py_compile` для изменённых backend/test Python files и `git diff --check` — без ошибок.

## Расследование `test_ai_chat_runtime` failures

Независимый read-only анализ подтвердил: шесть failures не являются regression текущего MCP diff. Четыре связаны со stale exact prompt assertions после введения untrusted wrappers; два дополнительно зависят от негерметичной `OBJ-ITINVENT` environment configuration. Единственная genuine baseline problem — silent fallback invalid explicit database id — исправлена fail-closed resolution и покрыта targeted tests.

## Оставшиеся задачи / ограничения

- ACT остаётся выключенным до Desktop/OpenCode user-gesture confirm. Контракт: [MCP_ACT_CONTRACT.md](MCP_ACT_CONTRACT.md).
- Batch deadline не убивает уже исполняющийся blocking SQL/EWS/filesystem call в threadpool; требуется service-level cancellation/timeouts. Прекращение ожидания HTTP response не считается остановкой операции.
- Performance fan-out частично наследуется в KB/voice/MFU/inventory/tasks; независимый performance review и load test нескольких сотрудников остаются обязательными перед production rollout.
- Real DeepSeek/OpenCode harness найден и задокументирован как headless isolated path; фактический запуск требует scratch runtime copy, свободного disk space и `OPENCODE_GO_API_KEY`, не должен использовать активный QA Desktop параллельного агента.
- Voice tools остаются holder-wide для `voice.read`; owner-scoped модели нет.

## Practical performance hardening pass — in progress

Implemented and verified in working tree:

1. MCP execution awaits the shared ai-tool executor asynchronously instead of occupying a second anyio worker while the tool runs. There is still one intentional bounded ai-tool worker for blocking driver/service calls.
2. Warehouse no longer creates a one-shot third thread in the normal worker path; `asyncio.wait_for` provides cooperative cancellation. Warehouse waits are additionally narrowed by the batch deadline propagated through `AiToolExecutionContext`.
3. MFU persisted runtime sqlite connection is closed on success and exception paths.
4. MFU cache no longer collides unrestricted and empty owner scopes; SNMP `used_community` is stripped from AI runtime projection.
5. KB FTS content hash includes access-bearing `owner_user_id`/`created_by`, preventing stale visibility metadata after ownership transfer.
6. Per-user MCP slot ownership is completion-callback based: timeout/cancellation of the waiter no longer releases a slot while the abandoned worker may still run. Registry tests cover timeout, queued cancellation and immediate rejection ownership.
7. `notifications/cancelled` is now mapped primarily by `(user, grant jti, JSON-RPC id)`, with web session only as fallback, duplicate concurrent request-id rejection and safe request-id reuse only after actual execution completion. The scope is bound to the real executor future: a queued invocation is cancelled before worker start and returns a truthful never-ran `tool_cancelled`; if the waiter times out while the worker still runs, disconnect/revocation watchers and cancellation identity remain alive until future completion; disconnect/revocation also cancels a still-queued executor future. Cancellation now uses a server-side invocation generation with an atomic shared lease in `system.auth_runtime_items`, exact-generation cancellation markers, fencing-token cleanup and a process heartbeat that refreshes live leases. This makes concurrent duplicate request-id acquisition shared across workers and prevents a cancellation marker for one incarnation from poisoning later reuse. Cancellation-before-registration in a different worker remains protocol-limited unless the invocation has been pre-registered; per-user concurrency is now enforced by fixed shared slot leases with heartbeat and fencing-token release; batch tool invocations are pre-registered before serialized execution, so cancellation can address their exact invocation generation while they are still waiting for their turn; only a cancellation that beats initial server-side registration remains a protocol-limited unknown notification. Client disconnect and in-flight grant revocation are cooperative hints. Running non-cooperative driver work is not falsely reported as stopped.
8. Voice report filesystem scans have cooperative cancellation checkpoints.
9. Confirmed pinned OpenCode v2.4.3 direct tools send only `content[].text` to DeepSeek. MCP no longer duplicates the same payload into unused `structuredContent`; canonical machine-readable JSON remains the single model-visible text inside the trust envelope. Microbenchmark: wire bytes **22581 → 11568**, serialization p50 **1.96 → 0.58 ms**, tracemalloc peak **150788 → 82961** on the same 18-item Cyrillic payload.
10. `office.tasks.search status=open` now uses one source-level `status IN (...)` query path instead of three `list_tasks` fan-out calls plus Python merge. Regression test proves one service invocation and correct logical pagination.
11. Voice report parsing now uses a bounded `(path, mtime_ns, size)` LRU cache (64 entries / 32 MiB). Synthetic repeated scan of 24 reports: p50 **12.17 → 5.06 ms**, p95 **15.16 → 6.75 ms**; invalidation regression passes.
12. KB article JSON loading now uses a version-keyed parsed-document cache. The cache contains only global source rows, never user-filtered results; ACL/visibility filtering still runs per caller, writes use mutable deep copies and invalidate the cache. Synthetic isolated sqlite benchmark, 300 articles repeated reads: p50 **7.163 → 4.357 ms (-39.2%)**, p95 **10.447 → 6.655 ms**.
13. Computers software search/presence and the assistant software tool now use normalized write-through inventory_software_items projection rows instead of decoding every visible host payload. Alembic migration 20261128_0187 creates and backfills the projection; legacy unindexed rows keep payload fallback; unchanged repeated snapshots skip item-row rewrites through SHA-256 fingerprints. Isolated sqlite benchmark (120 hosts × 90 programs, identical result shape): p50 **28.896 → 11.241 ms**, p95 **30.842 → 11.510 ms**.

12. Broad verification before the output/tasks delta: `pytest -q tests/test_assistant_mcp.py tests/test_ai_run_stability.py tests/test_mfu_app_db_service.py tests/test_warehouse_1c_process_bridge.py` — **137 passed**. After output/tasks: `pytest -q tests/test_assistant_mcp.py tests/test_ai_tasks_acl.py tests/test_ai_tool_permissions.py tests/test_ai_new_tools.py` — **108 passed**; voice suite after cache — **5 passed**.

Not completed yet: isolated load harness/ladder, announcements/computers/mail/KB/Voice source-level optimizations beyond the checkpoints above, real OpenCode negative tests, ACT enablement. See updated [MCP_PERFORMANCE_REVIEW.md](MCP_PERFORMANCE_REVIEW.md).

## Final hardening checkpoint after `20a2933b8`

Additional verified changes: corrected load harness methodology, valid synthetic ladder/cancellation evidence above; batch invocations are pre-registered before serialized execution and generationless unknown cancellations are ignored rather than poisoning later request-id reuse; SQL checkouts consume a cumulative absolute deadline; assistant grant rate-limit tests are isolated per case. Executor-future cancellation binding and execution-lifetime watcher ownership are now implemented and covered by boundary regressions: full `tests/test_assistant_mcp.py` plus runtime-store lease suite — **86 passed**; after shared slots and batch pre-registration, full MCP boundary suite — **75 passed**, full `tests/test_ai_run_stability.py` — **56 passed**. ACT remains disabled; no merge/deploy performed. Post-lease isolated harness validation: mixed ladder 1/5/10/25/50/100 completed with 371 requests/254 tool calls/0 errors, level-100 p95 320.92 ms and fairness 0.888924; cancellation storm produced 10/10 notify tool_cancelled plus 10/10 disconnect client aborts; deliberate overload saturated executor at 36/36 with truthful tool_capacity_exceeded and final in_flight=0/leaked_now=0. These are synthetic SQLite results, not production capacity proof. Remaining gate: production validation of pyodbc `SQLCancel` behavior on the actual ODBC driver, no safe exchangelib per-request cancellation primitive in exchangelib 5.6.0, production-like PostgreSQL rehearsal of normalized software projection migration/query plans, longer production-like PostgreSQL/SQL Server validation, and real OpenCode negative tests blocked on protected API key/scratch runtime.

## Independent-review corrective checkpoint after `c9c353dfb`

Independent security/architecture/performance reviews found real defects in the projection checkpoint. Corrected in the working tree: cross-worker cancellation now forwards through the exact shared invocation lease even when the notifying worker has no process-local scope; heartbeat-carried software inventory refreshes the projection; persisted fingerprints are compared explicitly instead of relying on autoflush behavior; rows updated by a writer older than the projection are detected through `updated_at > software_indexed_at` and fall back to payload until reingested; unversioned installs count as installed in presence; empty inventories with `collected_at` count as known inventory; hostname fallback keys are no longer refolded as MAC keys; migration creates the host/item index before backfill. Custom-permission admin raw-role bypass was removed from tasks/announcements object-level MCP/portal checks. Focused regressions: software projection/migration **11 passed**, custom-permission/task ACL **22 passed**, cancellation focused cases **3 passed**, soft-hide regression **1 passed**.

Follow-up corrective work in the current tree: app-db inventory ingest now rebuilds the merged payload and hardware diff inside `upsert_host_merged` after the host row lock, so concurrent writers no longer merge from an unlocked stale pre-read; change events and bounded retention pruning remain atomic with accepted snapshot writes. Regression evidence: full `tests/test_inventory_server.py` plus store parity **21 passed** after the final prune refinement, broader inventory suite **61 passed** before that refinement, and full `tests/test_assistant_mcp.py` **76 passed** after audit/cancellation changes. MCP async audit now passes request network context, exact serialized JSON-RPC response size and outcome/error classification into the enriched audit helper without logging arguments, grants or tool payloads; the bridged audit regression verifies non-zero result bytes and network identity.

Operational follow-up in the current tree: large software visibility/item/fallback `IN` fan-out is chunked at 500 host keys per query while preserving deterministic merge ordering; PostgreSQL dev auto-create now includes the new host metadata columns (the table itself is created from metadata in dev auto-create); `scripts/pm2/README.md` now has an explicit migration `20261128_0187` release contract covering production-like rehearsal, `pg_trgm` privilege, writer drain/mixed-writer semantics, post-checks and repair/rollback caveats.

Independent final security review found no Critical/High defect in HEAD 833ecb527. Its three actionable findings were corrected in the current tree: software inventory item count is bounded by ITINV_INVENTORY_SOFTWARE_MAX_ITEMS (default 5000, fail-closed rejection) to prevent projection write amplification; registry diagnostic error codes are preserved in safe MCP _meta and boundary errors are classified as database/permission/capacity/deadline/internal without logging arguments or payloads; async cancellation cleanup now uses the local event state rather than synchronous shared-store I/O in the event loop.

Follow-up corrective work in the current tree: inventory queue claims are now fenced compare-and-set leases with owner-bound completion/retry/dead-letter updates, immediate recovery for a worker thread known dead in the same process, and expiry-only startup recovery so a duplicate/orphan process cannot requeue live work; regression coverage includes owner fencing, replacement-thread recovery and the full inventory server suite. Software visibility is now hybrid SQL-first: SQL-bound hosts no longer require full payload decode, network-scope-only hosts use exact pointwise fallback, foreign-database RBAC is regression-tested, hostname-only keys remain opaque, and multi-NIC keeper selection is reproduced without payload decode when reliable last_seen metadata exists (legacy incomplete metadata falls back to exact enriched processing). Hardware change event IDs now include a bounded canonical transition fingerprint, so distinct diffs in the same second no longer overwrite each other while exact retries remain idempotent; retention pruning now runs on every accepted ingest write as documented, not only when hardware churn produced a new event. Unchanged profile/outlook projections are no longer deleted/reinserted; actual indexed row sets are compared so mixed-version/missing rows still self-heal. Regression evidence for the current diff: inventory server + software search + read parity + migration suites **42 passed**.

Still OPEN/BLOCKING before merge approval: production PostgreSQL migration/query-plan rehearsal remains required and cannot be honestly marked fixed without a production-like PostgreSQL copy; migration backfill remains single-transaction/non-concurrent even though its operational contract is now explicit. SQLite unit tests cannot prove PostgreSQL `SELECT FOR UPDATE` behavior under real concurrency, so production-like concurrent ingest validation also remains required. Real OpenCode negative tests remain BLOCKED: `OPENCODE_GO_API_KEY` is absent in this environment and only 0.7 GiB is free for scratch runtime. ACT remains disabled; no merge/deploy.

Corrective review follow-up in the current tree: multi-NIC equal-timestamp merge is deterministic through canonical mac ordering; host payload lookup is exact-first with no MAC/hostname alias overfetch, and colliding hidden exact identities block fallback; software projection freshness is no longer masked by presence/hide writes, while explicit JSON null collected_at keeps fallback/index parity. Same-second delayed report retries are idempotent through bounded canonical content fingerprints, and retention pruning now runs post-commit as best-effort isolated maintenance with skip-locked batches where supported, so prune failure no longer rejects ingest. Nullable profile/outlook projection comparison is type-safe, and timestamps are bounded before fixed-width event ids are formed. Remaining explicit limitation: events sharing one second have deterministic but not causal hash ordering, and identical real transitions within that second remain indistinguishable from retries without a server-side monotonic sequence.

Performance follow-up in the current tree: inventory /changes no longer decodes every event payload in the retention window for aggregate computation. Lightweight identity rows feed totals/daily/scoped filtering, while full diff/signature JSON is loaded only for the bounded latest 200 ids; scoped visibility uses exact host keys and SQL-first visibility where safe. Isolated sqlite benchmark (5000 events/120 hosts, same fingerprint): median **299.57 → 90.31 ms**. Regression coverage verifies bounded decode and hostname-only scoped filtering.

## Security/performance corrective checkpoint after independent follow-up review

Current-tree corrections close the remaining Critical/High findings reported against the previous checkpoint. Standalone probe readback endpoints are no longer available to shared or per-host agent ingest keys: ingest keys remain write-only and readback must go through the authenticated portal API. Probe JSON ingest now uses the bounded streaming reader instead of unbounded `request.json()`. Agent identity binding is exact canonical-hostname matching; NetBIOS 15-character prefixes are deliberately not accepted as identity equivalence, and probe collectors/report senders use `socket.gethostname()` rather than trusting stale pending state or `COMPUTERNAME` first. `/inventory/changes` now applies exact host/database visibility for users without `computers.read_all` even when object/branch ACL does not narrow scope, and `/computers/inv-lookup` is restricted to the caller's accessible database (an omitted explicit database resolves only to the configured default when it is accessible, otherwise the first accessible database). Queue dead-letter completion is owner-fenced in the same way as retry/done transitions. MCP assistant inventory reports now reuse the normalized software projection and lightweight change-index rows, hydrating full change diff JSON only for the requested page; this is a structural reduction in payload decode, not a new production capacity claim. Batch cancellation cleanup now checks the local cancellation flag before shared-store cleanup instead of performing a synchronous shared-store read in the event loop.

Regression evidence for this checkpoint: probe binding/ingest/app-db suite **87 passed** before the later inv-lookup fallback refinement; affected rerun after that refinement — `tests/test_inventory_computers_api.py`, `tests/test_ai_stage2_tools.py`, `tests/test_assistant_mcp.py` — **114 passed**. New regressions cover forbidden probe readback for shared/bound agent keys, exact non-NetBIOS identity, database restriction for inv-lookup, database visibility in `/inventory/changes`, dead-letter owner fencing, and bounded MCP change hydration. `py_compile` passes for the touched backend/probe modules. Production PostgreSQL migration/query-plan rehearsal, production-like load validation, real OpenCode negative tests and ACT enablement remain open; no merge/deploy/restart was performed.

## Cross-worker cancellation corrective checkpoint after `03505f8ca`

Current-tree corrections: cross-worker `notifications/cancelled` markers are now polled by the owning worker in a dedicated background watcher and applied to the exact local cancellation scope; a queued executor future can therefore be cancelled before worker start even when the notification was handled by another process. Cancellation marker reads are batched through `AuthRuntimeStoreService.get_many_text()` instead of one runtime-store query per active invocation. Per-user slot completion cleanup no longer performs synchronous runtime-store DB I/O in the event loop: event-loop completions hand exactly-once release work to a bounded two-worker cleanup executor, while executor-thread completions keep the direct path. The registry finish/timeout race no longer inflates `leaked_total` when natural completion wins and the real result is returned.

Regression evidence: full `tests/test_assistant_mcp.py` plus runtime-store suite **93 passed**; full `tests/test_ai_run_stability.py` **64 passed**; batched runtime-store memory/sqlite regression **2 passed**. Follow-up JSON-RPC id canonicalization rejects boolean, fractional and non-finite numeric ids and treats integral `1`/`1.0` as one numeric value for duplicate detection and cancellation identity; full MCP suite **85 passed**, focused nonfinite/id regressions **3 passed**. The added integrated timeout regression uses the real MCP endpoint and executor: two abandoned workers hold both per-user slots, a third call is rejected before execution, and slot release occurs only after actual worker completion. Client identity contract is now explicit: one issued grant is one logical MCP client; copying the same grant into multiple client configurations does not create independent cancellation/request-id identity, while independently issued grants may overlap and reuse client-local ids. Still not proven: true multi-process PostgreSQL concurrency, real network disconnect boundary timing, and production ODBC driver behavior. ACT remains disabled; no merge/deploy.
