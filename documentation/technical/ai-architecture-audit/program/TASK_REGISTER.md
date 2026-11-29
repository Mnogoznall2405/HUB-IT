# HUB Assistant Program — TASK REGISTER

Обновлено: 2026-11-29. Статусы: `TODO`, `IN_PROGRESS`, `BLOCKED`, `DONE`, `DEFERRED`, `NO-GO`. Каждая задача должна иметь доказательство, точный SHA/PR и следующий проверяемый шаг.

## A11 — Release Candidate closure

| ID | Приоритет | Задача | Первопричина / доказательство | Решение / файлы | Тесты и результат | PR / SHA | Статус | Следующий шаг |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A11-001 | P0 | Независимое ревью PR #105 | release candidate требовал independent review перед gate | security/migration review выполнены; P0 не найдено, найдены P1/P2 | см. `AI_A11_RELEASE_EVIDENCE.md` | PR #105, base `455c160b` | DONE | зафиксировать финальный verdict после оставшихся gate |
| A11-002 | P0 | Закрыть emergency enqueue race | runtime snapshot читался до включения emergency, locked bot не проверялся | `WEB-itinvent/backend/ai_chat/service.py` | focused suite 46 passed; regression 302 passed | PR #105 `0321938e` | DONE | включить в exact-SHA final gate |
| A11-003 | P0 | Закрыть emergency bypass через re-bind | confirm смотрел только текущего mapping bot | `WEB-itinvent/backend/ai_chat/action_cards.py`, `tests/test_ai_bot_access.py` | regression test re-bind passed | PR #105 `0321938e` | DONE | добавить PG/HTTP confirm-matrix при следующем gate |
| A11-004 | P1 | Устранить утечку `latest_run_error` | free-text runtime error мог содержать пользовательские данные | `service.py`, `tests/test_ai_manager_observability_redaction.py` | 2/2 redaction tests passed | PR #105 `0321938e` | DONE | сверить UI expectations |
| A11-005 | P1 | Выровнять task confirm permissions | draft требовал `tasks.write`, confirm исполнял с `tasks.read` | `action_cards.py` | regression 302 passed | PR #105 `0321938e` | DONE | добавить permission-recheck matrix для всех mutating actions |
| A11-006 | P1 | Исправить sticker migration structural test | test пинил устаревший head `0185` после добавления `0186` | `tests/test_chat_sticker_favorites.py` | structural test passed | PR #105 `0321938e` | DONE | контроль через alembic heads в CI/gate |
| A11-007 | P0 | Migration gate PostgreSQL | schema change `ai_bots.emergency_disabled_at` | `.codex_tmp/verify_a11_migration_gate.py` local helper; миграция `20261128_0186` | PASS повторён на exact final SHA `cae317fd` (`a11migb6ffdf79d2`, 14.2s) | PR #105 `cae317fd` | DONE | повторить только после любых новых runtime/migration изменений |
| A11-008 | P0 | PG serialization gate | one-running-per-conversation и FIFO критичны | `tests/test_ai_run_serialization_pg.py` | 23 passed повторены на exact final SHA `cae317fd` в combined 71-test gate | PR #105 `cae317fd` | DONE | повторить только после любых новых runtime изменений |
| A11-009 | P0 | Full frozen dev/holdout benchmark 205 scenarios | прежний measurement выполнен на PR #74 `93f6a770`, не на PR #105 | benchmark pack теперь интегрирован, но full run не выполнен на exact final SHA | не запущен: бюджет не подтверждён | PR #105 `2d5b37c5` | BLOCKED | подготовить смету и получить budget approval; использовать только approved isolated contour |
| A11-010 | P1 | Интегрировать benchmark harness/corpus без raw artifacts | в PR #105 отсутствовал reproducible measurement pack | `a9_real_run.py`, `bench_seed.py`, `bench_corpus_gen.py`, frozen corpus; corpus hash reconciled despite stale `a11-v12` metadata | seed-only PASS: 205 scenarios, provider_calls=0; py_compile PASS | PR #105 `2d5b37c5` | DONE | независимо проверить diff pack перед использованием как evidence |
| A11-011 | P1 | Process-level worker recovery proof | watchdog включён не по умолчанию и не задан в PM2 ecosystem | cross-process child claim + kill + real watchdog CAS + FIFO release в `tests/test_ai_run_serialization_pg.py` | 23/23 PG serialization tests passed на isolated PostgreSQL 17.6 | PR #105 `fbacbcaa` | DONE | отдельно решить production watchdog configuration |
| A11-012 | P2 | Разобрать Claude transport mock failure | test double возвращал non-stream response при `stream=True`; fallback потреблял лишние scripted responses и сдвигал очередь | `tests/test_e2e_ai_draft_reliability.py` | focused test PASS; full draft reliability file 48/48 passed | PR #105 `ff320dbc` | DONE | не считать production-дефектом; финальный exact-SHA gate повторить после всех изменений |
| A11-013 | P1 | Зафиксировать production routing flags | JEV ceilings default OFF; fast path ранее разрушал качество | `service.py`, прошлые measurements | нет финального independent holdout на candidate | owner decision required | BLOCKED | подготовить варианты решения с evidence/cost/quality |
| A11-014 | P0 | Спроектировать approved isolated contour для external-dependent benchmark coverage | static inventory on PR #105 `cae317fd`: frozen corpus 205 scenarios has only `act_18` with `expect.external_source`; zero explicit Exchange/1C scenarios; external-ish tool constants: `itinvent.*` 38/0 covered, `ad.*` 8/0, `mfu.*` 4/0, `network.*` 8/0, `office.*` 15/6 where covered rows are synthetic task/announcement/draft flows rather than real Exchange proof | design `program/A11_EXTERNAL_CONTOUR_DESIGN.md` prepared; no external systems contacted | DESIGN DONE / OWNER APPROVAL REQUIRED | owner must declare release-critical external families, approve E0 core-only boundary or isolated E1-E5 contours, then freeze corpus additions before measurement |

## A12 — Intelligent Fast Path V2

| ID | Приоритет | Задача | Доказательная база | Статус | Следующий шаг |
| --- | --- | --- | --- | --- | --- |
| A12-001 | P0 | Сформировать acceptance criteria и corpus subset для premature termination | fast-path cohort в прежнем измерении 56.5% PASS против 95.7% non-fast-path | TODO | после интеграции harness выделить deterministic local validators и paid eval plan |
| A12-002 | P0 | Переработать fast path только как sufficiency-gated optimization | прежний fast path завершал drill-down/retry/research раньше времени | TODO | architecture review перед кодом; не включать по умолчанию |
| A12-003 | P1 | Добавить regression tests на drill-down/retry/file rendering | выявленные дефекты read_29/31/32/34 и fallback renderer | TODO | сначала воспроизвести на exact candidate SHA локально |

## A13 — Agent Planning Engine

| ID | Приоритет | Задача | Доказательная база | Статус | Следующий шаг |
| --- | --- | --- | --- | --- | --- |
| A13-001 | P0 | Спроектировать planning contract без нового runtime/service | требуется сложное планирование, но не новый LangGraph runtime | TODO | подготовить ADR и интерфейс поверх существующего Python worker |
| A13-002 | P1 | Определить planner-only eval subset | COMPLEX/MULTISTEP слабые категории прежнего benchmark | TODO | использовать frozen corpus; не менять критерии после измерений |

## A14 — RAG V2 / OSS-01, OSS-03, OSS-04

| ID | Приоритет | Задача | Доказательная база | Статус | Следующий шаг |
| --- | --- | --- | --- | --- | --- |
| A14-001 | P0 | PG FTS baseline: `'simple'` vs `'russian'`, AND/OR fallback, ACL до LIMIT, pg_trgm | synthetic isolated PG baseline завершён; hybrid Russian FTS + controlled fallback стал leading hypothesis; см. `experiments/FTS_BASELINE_REPORT.md` | DONE as research baseline, не production proof | спроектировать ACL-aware implementation experiment; не merge runtime без differential evidence |
| A14-002 | P1 | Vector/hybrid pilot FastEmbed+pgvector | только если improved FTS недостаточен | DEFERRED | после implementation-grade A14 FTS evidence |
| A14-003 | P1 | Hybrid rerank bge-reranker-v2-m3 | только после reproducible retrieval baseline | DEFERRED | после A14-002 |
| A14-004 | P0 | ACL-aware PostgreSQL FTS retrieval design/prototype | prototype реализован в dependent branch `feat/a14-kb-fts-retrieval` head `afc39995`; unit/PG/migration gates passed locally; authoritative ACL/rebuild serialization remediated; 50k synthetic planner probe establishes trigram/exact index strategy; local synthetic authoritative revalidation cost reduced from ~236-239 ms to ~3.6-4.0 ms cache-warm at 5k articles; broad-query cost and prepared-statement generic-plan latency cliff locally remediated | IN_PROGRESS / REVIEW | scalar-subquery InitPlan remediation locally verified; remaining gates: independent externally anchored relevance acceptance, production-shaped migration maintenance-window sizing, production-shaped cold-read/memory boundaries, production-like distribution/concurrency evidence; не merge до A11 closure/отдельного coordination decision |
| A14-005 | P0 | Выбрать ranking semantics contract для PostgreSQL FTS | predeclared adversarial probe в `a14_ranking_quality_probe.py`: plain unweighted `ts_rank` 1/4, unweighted normalized 3/4, weighted `ts_rank(..., 2)` 4/4; controlled-length title margin small; implementation: weighted title `A`/content `D` generated vector + normalization 2; focused 77 passed, expanded 154 passed, migration rehearsal PASS `a14migbcd9fd7933`, benchmark Hit@1/Hit@3 1.0/zero false positives; SHA `e7b4ddfb` | DONE as prototype evidence | representative independent quality corpus remains release gate |
| A14-008 | P0 | Установить attachment immutability contract для KB template delivery | новые attachments получают SHA-256 digest при upload; `get_attachment` fail-closed при missing/malformed digest, size mismatch или binary digest mismatch; digest включён в authoritative index content hash; regression tests cover valid digest, tampering, missing digest и size mismatch; expanded gate **157 passed**; focused differential review не нашёл critical/high fail-open; SHA `3ff726ce` | DONE as prototype security hardening | legacy digest inventory/backfill, filesystem permission review, concurrent mutation limitation и independent human review remain release gates |
| A14-007 | P0 | Измерить migration operability для generated vector/indexes | disposable local PostgreSQL probe на 5,000 articles / 30,002 chunks: total size 24,207,360 -> 53,911,552 bytes после generated column+FTS+trigram; DDL generated column 7.688s/40.579 MB WAL, FTS index 0.234s/0.891 MB, trigram index 11.581s/5.472 MB, ANALYZE 4.012s; writer blocked 7.592/0.217/11.410s; insert latency ratio 9.957x/WAL 3.497x, update latency ratio 16.894x/WAL 3.777x; downgrade fast but DROP COLUMN не reclaim heap (44,457,984 bytes после downgrade); SHA `1ca7eff4` | DONE as local synthetic evidence | production-shaped maintenance-window sizing remains release gate |
| A14-006 | P0 | Устранить broad-query prepared-statement latency cliff | query breakdown isolated p95 tail to broad `bounded_or`; retained actual-shape prepared probe showed 21-28 ms for first custom-plan executions then 457-460 ms after generic-plan transition because parameterized complex `to_tsquery` was repeatedly evaluated while ranking 3,501 matches; scalar-subquery InitPlan remediation kept prepared shape ~20-22 ms; expanded gate 154 passed; final 35k-chunk probe throughput **27.197/81.332/107.451 ops/s**, p95 **59.684/77.194/111.033 ms** vs prior **5.228/18.726/45.224 ops/s**, p95 **499.684/504.412/521.323 ms**; SHA `0c044164` | DONE as local synthetic remediation | repeat in approved production-like contour; independent relevance annotation and production-shaped migration operability remain release gates |
| A14-009 | P0 | Проверить representative relevance/ranking quality hardened probe | v3 acceptance/case set declared in source before first execution (internally attested) and run in fresh random disposable PostgreSQL database; 45 curated synthetic articles/chunks, 51 scored positive cases, 8 negative cases, 6 diagnostics, 3 repeats/case. PostgreSQL hybrid passed acceptance: Hit@1/Hit@3 **0.9804/0.9804**, exact **4/4**, morphology **6/6**, natural **33/33**, ranking **3/3**, typo **4/5**, critical exact Hit@1 **1.0**, zero negative false positives, zero unstable scored cases, zero Python-stage rows, zero invalid PostgreSQL-stage rows, zero fallback calls, avg **7.545 ms**, p95 **32.22 ms**. Python fallback failed: Hit@1/Hit@3 **0.8039/0.8824**, critical exact Hit@1 **0.75**, typo Hit@1 **0/5**, **5** negative false positives. Artifact `a14_representative_quality_probe_v3_result_20261129T020206Z-69a562b8.json`; SHA `d10a95c5` | DONE as curated synthetic prototype evidence | externally anchored independent human relevance annotation, production-distribution validation, and owner review remain release gates |
| A14-010 | P0 | Prevent non-portable retrieval scores from entering template auto-send | `_can_auto_send_template` now fails closed unless every candidate carries exact integer `score` plus shared `template_integer_confidence_v1`; wrong/missing units, floats and bools rejected; central unit constant shared by producer/consumer; regression test added; expanded focused gate **158 passed**; focused differential review found no critical/high regression; SHA `afc39995` | DONE as prototype safety hardening | separate calibrated confidence design remains mandatory before any future non-integer/PostgreSQL template scorer may auto-send |

## INFRA — независимые инфраструктурные блокеры

| ID | Приоритет | Задача | Доказательная база | Статус | Следующий шаг |
| --- | --- | --- | --- | --- | --- |
| INFRA-001 | P0 | Voice runtime/migration DDL ownership | fresh-chain failure воспроизведён: `20260927_0002` падал с `DuplicateTable share_links` из-за current-metadata `create_all` в runtime и migration `0001`; исправление в main-based branch `fix/voice-runtime-migrations` `fa0b8625` | REMEDIATED IN BRANCH / release-gated | draft PR #108 создан; до merge owner/DBA read-only inventory `voice.alembic_version` и schema shape по окружениям |
| INFRA-002 | P1 | Root dependency/CI inputs блокируют backend CI | PR #108 backend gate failed до tests из-за Pillow constraint conflict; последующее включение backend gate выявило docs-only misclassification dependency files, production-default APP_ENV, stale migration assertion и undeclared `ldap3`; fixes в `fix/pillow-constraint` `fcd06370`, draft PR #109 | REMEDIATED IN BRANCH / CI GREEN | owner review/merge PR #109; после merge/rebase повторить PR #108 gate |

## A15–A24 — зарегистрированные тематические этапы

| ID | Этап | Приоритет | Текущий статус | Первый проверяемый шаг |
| --- | --- | --- | --- | --- |
| A15-001 | Memory V2 | P1 | TODO | inventory current memory semantics, isolation, evidence, reset/delete contracts |
| A16-001 | Tool Calling V2 | P0 после A11 | TODO | полная инвентаризация зарегистрированных tools, permission/effect audit matrix |
| A17-001 | Model Routing | P1 | TODO | cost/quality routing matrix на frozen representative subsets |
| A18-001 | Parallel Tool Execution | P1 | TODO | безопасное параллельное выполнение только read-only independent tools, PG load proof |
| A19-001 | Answer Verification | P1 | TODO | определить cheap deterministic verification и когда нужен LLM second pass |
| A20-001 | Document Intelligence | P1 | TODO | inventory current extractors/OCR, затем RapidOCR pilot OSS-05 |
| A21-001 | Streaming & UX | P2 | TODO | contract-first UX audit для Web/Desktop/Android без раскрытия sensitive traces |
| A22-001 | Observability & Cost Control | P0 для эксплуатации | TODO | дополнить собственный ai_run_profile/usage до решения о внешних сервисах |
| A23-001 | Eval Infrastructure / OSS-02 | P0 независимо от A11 | PILOT DESIGN DONE / WAITING OWNER | `program/OSS02_PROMPTFOO_PILOT_DESIGN.md`; implementation только после approval exact-version offline project-local pilot |
| A24-001 | Rust V2 Compatibility | P0 continuous | IN_PROGRESS | поддерживать contract matrix AI Runs/actions/outbox/WS; не переносить AI в Rust core |

## Постоянные задачи

| ID | Задача | Статус | Следующий шаг |
| --- | --- | --- | --- |
| OPS-001 | Обновлять program register после каждого commit/PR gate | IN_PROGRESS | обновить STATUS/BENCHMARKS после публикации PR #107 update |
| OPS-002 | Независимое ревью каждого значимого diff | IN_PROGRESS | для следующего benchmark pack провести diff review до использования как evidence |
| OPS-003 | Не переносить raw artifacts/scratch scripts в release PR | ACTIVE | переносить только curated harness/docs/tests |
