# HUB Assistant Program — OPEN SOURCE REGISTER

Обновлено: 2026-11-29. Регистр фиксирует кандидатов из roadmap §6. Версии, CVE, совместимость и telemetry должны проверяться по upstream непосредственно перед внедрением; записи ниже — программное состояние, а не финальное security approval.

## Правила интеграции

- Не исполнять непроверенные install scripts.
- Не скачивать модели с remote code execution по умолчанию.
- Не передавать корпоративные данные наружу.
- Проверять лицензии кода и весов, транзитивные зависимости, telemetry/egress, Windows x64/Python/PostgreSQL compatibility, CPU/RAM/диск, rollback.
- Каждый компонент получает отдельный PR/benchmark/GO-NO-GO-BLOCKED-DEFERRED.
- Новые production extensions/services/network egress требуют отдельного разрешения.

## OSS-01 — PostgreSQL FTS + pg_trgm / A14

**Upstream:** PostgreSQL documentation FTS и pg_trgm.

**Статус:** BASELINE DONE; dependent implementation PROTOTYPE pushed in `feat/a14-kb-fts-retrieval` head `afc39995`. Hardened local gates, migration rehearsal, small fixed benchmark, authoritative ACL revalidation и same-shape 35k-chunk concurrency probe passed locally; broad-query ranking cost remediated through stored weighted `search_vector` + normalized `ts_rank`, and the prepared-statement generic-plan latency cliff was remediated through scalar-subquery InitPlan tsquery evaluation; template auto-send score-contract misuse is now fail-closed. Hardened representative-style probe v3 passed curated synthetic gates, but independent externally anchored relevance acceptance, production-like distribution evidence, production-shaped migration maintenance-window sizing, production-shaped cold-read/memory boundaries and legacy attachment digest backfill/adoption evidence remain mandatory; prototype не merge-ready.

**Реальная проблема:** русский поиск KB должен работать по смыслу/словоформам/опечаткам, не только точному совпадению; старая A2 задача не считается закрытой без PG-backed proof. Дополнительно текущий A11 retrieval разделён: Python fallback сканирует все chunks, а существующий PostgreSQL FTS adapter использует `'simple'` и применяет ACL после `LIMIT`.

**Подтверждённая гипотеза:** `'simple'` FTS недостаточен для русской морфологии. Лучший локальный кандидат — strict Russian FTS с контролируемым fallback: bounded OR Russian FTS и затем pg_trgm per-token coverage для опечаток/словоформ. Это не semantic retrieval и не production proof.

**Интеграционные точки:** `WEB-itinvent/backend/ai_chat/retrieval.py`, `WEB-itinvent/backend/services/kb_service.py`, retrieval/search SQL, существующие индексы/миграции PostgreSQL.

**Benchmark:** `B-007` в `BENCHMARKS.md`; report/harness/raw JSON в `experiments/`. Результат synthetic 1k rows: hybrid Hit@1/Hit@3 = 1.0/1.0, 0 false-positive cases; current substring approximation 0.8/0.9, 1 false-positive/ACL-control case. Latency — только comparative smoke evidence.

**Риски:** регрессия exact matches, неправильный index expression/operator orientation, ACL после limit, рост cost запросов, неправильная обработка дефисов/составных терминов, broad OR false positives, SQLite fallback divergence.

**Rollback:** retrieval feature flag/default-off config; не использовать новый индекс/конфигурацию; revert migration/config, если изменение войдёт в схему.

**Решение:** CONDITIONAL GO for dependent prototype only: PostgreSQL FTS + pg_trgm остаётся первым кандидатом A14 без новых сервисов. Prototype подтверждает implementability, local broad-query remediation and prepared-plan stability, но перед merge требуются independent human review of the final diff, representative independent relevance corpus, production-like EXPLAIN/concurrency/memory contour, migration operability evidence и coordination после A11. No production decision.

## OSS-02 — Promptfoo / A23

**Upstream:** `https://github.com/promptfoo/promptfoo`.

**Статус:** PILOT DESIGN DONE / NO DECISION. Design-only документ: `program/OSS02_PROMPTFOO_PILOT_DESIGN.md`. Installation/integration не выполнялись; первый допустимый шаг требует owner approval на exact-version offline project-local pilot.

**Реальная проблема:** нужна независимая eval/redteam infrastructure поверх существующего harness, не заменяющая pytest/frozen corpus.

**Проверить перед установкой:**

- точную версию/release и maintenance;
- license;
- telemetry/network egress и способы отключения;
- transitive dependencies и supply-chain risk;
- support for local/HTTP provider;
- deterministic CI mode without external calls;
- cost controls for live eval.

**Интеграционные точки:** synthetic eval corpus, existing A11 harness output, local backend/Ollama HTTP adapter.

**Запреты:** no real personal data, no external redteam with confidential data, no replacement for existing pytest/security gates.

**Решение:** NO DECISION.

## OSS-03 — FastEmbed + pgvector / A14

**Upstream:** `https://github.com/qdrant/fastembed`, `https://github.com/pgvector/pgvector`.

**Статус:** DEFERRED until OSS-01 baseline.

**Реальная проблема:** semantic recall для русского KB, если improved lexical search не достигает цели.

**Архитектурное ограничение:** pgvector — extension существующего PostgreSQL, не новая СУБД. Production extension, schema migration и indexing job требуют отдельного approval и rollback plan.

**Проверить перед внедрением:**

- exact package versions, licenses, model licenses;
- Windows x64/Python compatibility;
- PostgreSQL version compatibility and availability on target server;
- backup/restore behavior for extension/vector indexes;
- model download integrity/offline packaging;
- CPU/RAM/disk cost embeddings and index build;
- dimension/model metadata, stale/deleted chunks, idempotency;
- ACL filtering in both retrieval paths before limit;
- fallback to FTS.

**Feature flag:** `AI_KB_VECTOR_ENABLED=0` по умолчанию, если реализация будет одобрена.

**Решение:** NO DECISION / DEFERRED.

## OSS-04 — FlagEmbedding / bge-reranker-v2-m3 / A14

**Upstream:** `https://github.com/FlagOpen/FlagEmbedding`, `https://huggingface.co/BAAI/bge-reranker-v2-m3`.

**Статус:** DEFERRED until hybrid retrieval baseline exists.

**Реальная проблема:** improve ranking quality после retrieval candidate generation.

**Проверить:**

- license модели и кода;
- ONNX/CPU backend support именно для этой модели, не предполагать автоматическую поддержку FastEmbed;
- top-K/threshold;
- recall@k/MRR/nDCG, grounded answers, no-answer precision;
- latency/RAM;
- offline model distribution and version pinning.

**Решение:** NO DECISION / DEFERRED.

## OSS-05 — RapidOCR / A20

**Upstream:** `https://github.com/RapidAI/RapidOCR`.

**Статус:** PLANNED after inventory of current document extraction.

**Реальная проблема:** локальный OCR русских сканов/актов/накладных без передачи документов наружу.

**Интеграционные точки:** existing `document_extractors`, shared document conversion/runtime paths, page text detection.

**Benchmark:** цифровые PDF, сканы, акты, накладные, таблицы; CER/WER, table fidelity, wall time, CPU/RAM/GPU, failure modes. Только synthetic/authorized corpus.

**Проверить:** license, native dependencies, Windows compatibility, model packaging, offline behavior, memory bounds, cancellation/timeouts.

**Rollback:** `AI_OCR_LOCAL_ENABLED=0` или отсутствие интеграции; current extractor path сохраняется.

**Решение:** NO DECISION.

## OSS-20 — OpenCode

**Upstream:** https://github.com/anomalyco/opencode, pinned `v2.4.2` commit `fc31a485317970bcf6be7b431a9830aaef875731`; license MIT per upstream package metadata. Runtime toolchain Bun `1.4.4`; HUB integration uses additive reviewable pipe-shim patch, not a wholesale fork.

**Статус:** CONDITIONAL PILOT CANDIDATE / OC1 engineering evidence only. Local synthetic smoke in standard AppContainer with zero network capabilities passed through hash-pinned artifacts; no production activation, no real corporate data, no central LLM gateway yet.

**Интеграционные точки:** `desktop/opencode-shim`, `Hub.AgentIsolation` pipe broker/AppContainer, future feature-flagged embedded upstream SolidJS UI, C# Local MCP document worker, server MCP/LLM gateway.

**Риски:** upstream is a coding agent by default; OS sandbox rather than OpenCode permissions is mandatory; Windows/AppContainer/Bun compatibility, lifecycle/resource usage, artifact reproducibility, license/notice completeness, GUI capability hiding vs backend enforcement, SSE/attachment protocol limits and independent exact-SHA security review remain open.

**Rollback:** keep existing server assistant for Web/Android and do not ship/activate local OpenCode; remove feature flag/artifacts without changing corporate data or auth authority.

**Решение:** CONDITIONAL GO for isolated synthetic pilot only. NO production GO.

## Отложенные/не принятые кандидаты

| Компонент | Текущее решение | Причина / условие пересмотра |
| --- | --- | --- |
| LiteLLM | DEFERRED | `shared/llm` обязательная граница; multi-provider gateway потребность не доказана |
| Langfuse / Phoenix / OpenTelemetry external services | DEFERRED | сначала закрыть собственные ai_run_profile/usage; новые сервисы требуют отдельного согласования |
| Mem0 | REJECTED as replacement | не заменяет собственную memory evidence/CAS/isolation; embeddings могут быть переиспользованы независимо |
| LangGraph | REJECTED as replacement | не создавать второй runtime; пересмотр только при измеренных ограничениях собственного планировщика |
| FastMCP | DEFERRED | тонкий adapter только при реальном внешнем MCP consumer и отдельном согласовании |
| Docling | DEFERRED | пилот только если RapidOCR/current extractors не справляются со сложными layout/таблицами |
| Ragas / DeepEval / DSPy / Instructor | DEFERRED | оценивать при конкретном пробеле, не заменять существующие контракты |
| ParadeDB / NeMo Guardrails / Unstructured / GPTCache / LLMLingua / pg_textsearch | NO-GO by default | нет актуальной доказанной потребности; требуется новое evidence и согласование |

## Immediate open-source work plan

1. OSS-01 local FTS/pg_trgm baseline — first, no external dependency cost.
2. OSS-02 Promptfoo pilot design is prepared; implementation waits for owner approval of exact-version offline project-local pilot.
3. OSS-03/04 remain deferred until retrieval baseline proves need.
4. OSS-05 inventory current OCR/extractors before installing anything.
