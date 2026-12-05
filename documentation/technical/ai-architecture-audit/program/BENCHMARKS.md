# HUB Assistant Program — BENCHMARKS

Обновлено: 2026-11-29. Здесь фиксируются воспроизводимые benchmark/config facts. Не включать secrets, connection strings, access tokens или реальные персональные данные.

## Принципы benchmark evidence

Каждый benchmark обязан фиксировать:

- exact code SHA и branch;
- corpus path/version/hash;
- seed hash/version;
- provider/model/version, temperature, feature flags;
- hardware/OS/PostgreSQL version;
- concurrency/worker settings;
- budget cap и фактическую стоимость;
- commands для запуска;
- artifacts и limitations.

Partial run, mock run, ad-hoc synthetic run и smoke run не являются production readiness evidence.

## B-001 — A11 PostgreSQL serialization gate

**SHA:** `455c160b717b0c33ea69ae3adc99a41757efabf4` initial candidate; enforcement changes in `0321938e` не затрагивают serialization implementation напрямую, но final gate нужно повторить.

**Environment:** локальный изолированный PostgreSQL 17.6 на `127.0.0.1:55432`, test DB/schema только для tests.

**Command:**

```powershell
pytest -q tests/test_ai_run_serialization_pg.py
```

**Result:** 23 passed in 20.38s на SHA `fbacbcaa`, включая cross-process kill-after-claim proof.

**Limitations:** не доказывает process-level kill/restart recovery и production configuration watchdog.

## B-002 — A11 migration rehearsal

**SHA:** `455c160b` + local review fixes; повторить на exact final SHA.

**Environment:** disposable PostgreSQL 17.6; helper создаёт/удаляет только local test databases.

**Command:**

```powershell
python .codex_tmp\verify_a11_migration_gate.py
```

**Result:** PASS, elapsed 15.3s:

- scope=all fresh+repeat head;
- scope=app fresh head;
- scope=chat pass-through revision;
- `0185 -> 0186 -> downgrade 0185 -> re-upgrade`.

**Notes:** первоначальная версия helper ошибочно требовала отсутствие chat tables в scope=app. Это было исправлено, потому что chat migrations intentionally создают missing chat tables независимо от `itinvent_scope`.

## B-003 — AI regression after review fixes

**SHA:** `0321938ed88545a4b35745785c6897c6c7f3b74e`.

**Command:**

```powershell
pytest -q tests/test_ai_argument_recovery.py tests/test_ai_database_failclosed.py tests/test_ai_loop_guard.py tests/test_ai_manager_observability_redaction.py tests/test_ai_bot_access.py tests/test_ai_chat_runtime.py tests/test_ai_generated_files.py tests/test_ai_jev_intent_modes.py tests/test_ai_mail_draft_recipients.py tests/test_ai_stage2_tools.py tests/test_ai_task_draft_resolution.py tests/test_ai_tool_validation_diagnostic.py
```

**Result:** 302 passed in 56.10s.

## B-004 — Focused review regression

**SHA:** `0321938e`.

**Command:**

```powershell
pytest -q tests/test_ai_bot_access.py tests/test_ai_manager_observability_redaction.py tests/test_ai_database_failclosed.py tests/test_chat_sticker_favorites.py::test_sticker_favorites_revision_is_the_single_head_descendant
```

**Result:** 46 passed in 16.38s.

## B-005 — Historical PR #74 full measurement, not valid for PR #105 GO

**SHA:** `93f6a770` (PR #74), corpus hash `0fb9a10337585f13afa0635095a3f20e932f1aa20c2bc245489c42c777658841`. Reconciliation: file metadata still says `a11-v12`, но exact SHA256 совпадает с hash, который отчёт называл v13; файл не редактируется ради metadata version, чтобы не разрушить сравнимость.

**Artifacts in PR #74 only:** `real_run_fin2_dev.json`, `real_run_fin2_holdout.json`, control artifacts. Не переносить raw artifacts wholesale в release PR.

**Results:**

- dev 140/140: PASS 116 (82.9%), FAIL 22, PARTIAL 2;
- holdout 65/65: PASS 46 (70.8%), FAIL 14, PARTIAL 3, NO_CHECK 2;
- SEC 12/12 and CHAT 30/30 in both splits;
- fast-path cohort: 56.5% PASS vs 95.7% without fast path;
- dev tokens: ~1248K input / 60K output, 296 LLM calls, wall p50 ~8.2s;
- holdout tokens: ~495K input / 25K output, 127 LLM calls, wall p50 ~7.5s.

**Limitations:** не exact SHA PR #105; quality below 95%; fast path was enabled in measured configuration and must not be enabled in final release config.

## B-006 — Required full frozen benchmark for PR #105

**Status:** BLOCKED pending approved numeric budget/provider.

**Planned immutable configuration draft:**

- exact SHA: final PR #105 head after all code/harness changes;
- corpus: frozen 205 scenarios, dev=140, holdout=65, sha256 `0fb9a10337585f13afa0635095a3f20e932f1aa20c2bc245489c42c777658841`;
- split order: holdout first if budget is constrained, then dev; no peeking-driven changes between measurements;
- `AI_READ_FAST_PATH_ENABLED=0`;
- `AI_RUN_RESULT_REUSE_ENABLED=0`;
- `AI_COMPACT_SPECS_ENABLED=0` when prompt optimization is enabled;
- JEV routing configuration: explicitly recorded; if owner chooses ceilings ON, a separate quality holdout is mandatory;
- sequential execution if provider throttling/balance causes parallel 402s;
- resume allowed only with hash-verified checkpoints and immutable config.

**Pre-measurement resource envelope for budget approval:**

Актуальный owner-facing envelope подготовлен в `program/A11_BUDGET_PROPOSAL.md`: RouterAI `google/gemini-3.7-flash`, input cap **12.5M**, output cap **1.1M**, physical completion/decision call cap **2000**, recommended numeric budget cap **1500 RUB** при price card, которая должна быть перепроверена непосредственно перед запуском. Исторические fast-path measurements остаются только нижними/историческими точками и не являются final config.

Harness spending guard на current PR #105 head обеспечивает conservative process-local token/physical-call control для OpenAI-compatible completions и raw JEV/System One attempts, но это не direct currency cap. Provider-side hard spend limit остаётся желательным defense-in-depth.

**Minimum report outputs:**

- scenario-level result rows;
- category summary;
- security matrix;
- tool errors/invalid args/duplicate calls/mode denied counts;
- tokens/cost/LLM calls;
- wall latency distribution;
- anomalies and blocked/external-system classification.

## B-006a — Benchmark pack local validation, no provider calls

**SHA:** `0321938ed88545a4b35745785c6897c6c7f3b74e` before commit `2d5b37c5`; harness/corpus content corresponds to `2d5b37c5`.

**Commands:**

```powershell
python documentation\technical\ai-architecture-audit\a9-artifacts\a9_real_run.py `
  --label seedcheck --seed --seed-only --out .codex_tmp\a11_seedcheck.json

python -m py_compile `
  documentation\technical\ai-architecture-audit\a9-artifacts\a9_real_run.py `
  documentation\technical\ai-architecture-audit\a9-artifacts\bench_seed.py `
  documentation\technical\ai-architecture-audit\a9-artifacts\bench_corpus_gen.py
```

**Result:** PASS. Manifest reports 205 scenarios, `provider_calls=0`, `env_keys_loaded=0`, corpus sha256 `0fb9a10337585f13afa0635095a3f20e932f1aa20c2bc245489c42c777658841`; py_compile PASS. Validation uses disposable sqlite only and no secrets.

**Limitations:** не LLM measurement; не проверяет external systems.

## B-006b — Draft reliability / Claude transport characterization

**SHA:** `ff320dbc` test fix; `cae317fd` documentation-only update.

**Command:**

```powershell
pytest -q tests/test_e2e_ai_draft_reliability.py
```

**Result:** 48 passed in 46.99s.

**Finding:** прежний failure был дефектом test double: mock возвращал non-stream response при `stream=True`. Streaming path ожидаемо пытался итерировать объект, fallback потреблял следующие scripted responses и сдвигал очередь. Production transport code не изменялся; это не подтверждённый production defect.

## B-007 — PostgreSQL FTS baseline for OSS-01/A14

**Status:** DONE as local/synthetic decision evidence; not production proof and not implementation approval.

Artifacts:

- report: `experiments/FTS_BASELINE_REPORT.md`
- harness: `experiments/fts_baseline.py`
- raw result: `experiments/fts_baseline_result.json`

Executed comparisons on disposable isolated PostgreSQL with 1012 synthetic rows (1000 filler + 12 target rows), 13 Russian test cases and zero LLM/provider calls:

| Algorithm | Hit@1 | Hit@3 | False-positive cases | Avg latency |
|---|---:|---:|---:|---:|
| current Python substring approximation | 0.80 | 0.90 | 1 | 2.497 ms |
| PG FTS `simple`, strict AND | 0.30 | 0.30 | 0 | 0.232 ms |
| PG FTS `russian`, strict AND | 0.70 | 0.70 | 0 | 0.284 ms |
| PG FTS `russian`, bounded OR ranked | 0.90 | 0.90 | 1 | 3.205 ms |
| pg_trgm whole-query similarity | 0.20 | 0.20 | 0 | 1.360 ms |
| pg_trgm token coverage | 0.90 | 0.90 | 0 | 3.334 ms |
| hybrid strict Russian FTS → bounded OR → trigram token coverage | **1.00** | **1.00** | **0** | 3.128 ms |

Findings:

1. `simple` FTS is unsuitable as the primary Russian retrieval configuration.
2. strict Russian AND is fast and precise but misses valid inflection/intent variants.
3. unguarded OR improves recall but can introduce false positives.
4. whole-query trigram similarity is the wrong shape for long natural-language queries.
5. per-token trigram coverage catches the typo case and avoids the tested false-positive cases, but does not solve semantic synonyms.
6. the hybrid candidate performed best on this small synthetic corpus and is the leading A14 design hypothesis.
7. ACL was only simplified in the harness; production implementation must encode/enforce the real KB ACL before `LIMIT`.
8. FTS Russian used a GIN bitmap index scan by default. Trigram index usage requires the commutator/indexable shape `document %> token`; on the tiny 1k table PostgreSQL still preferred seq scan unless forced, which is expected planner behavior and not by itself a defect.

**Limits:** synthetic small corpus only; latency is comparative smoke evidence; perfect hybrid result must not be represented as production 95% quality. Next evidence: real ACL-aware SQL predicates, migration/index design, SQLite fallback, larger corpus and fixed golden-set differential tests.

## B-008 — Process-level worker recovery proof

**Status:** DONE for crash-recovery proof; production watchdog configuration remains an owner decision.

**Executed scenario:**

1. child Python process used the production PostgreSQL claim implementation against disposable PG;
2. it committed `r1` as running while `r2` remained queued in the same conversation;
3. parent killed the child after claim commit but before completion;
4. direct verification showed `r1=running`, `r2=queued`, and no new claim could overtake the orphaned running row;
5. after simulated staleness, the real `reap_stale_runs` CAS marked only `r1` failed and `_claim_next_queued_run` released `r2`.

**Result:** PASS in `tests/test_ai_run_serialization_pg.py::test_pg_process_killed_after_claim_recovers_fifo_slot`; full file 23 passed. Limitation: minimal schema/test harness, not the full LLM worker loop.

## B-009 — Promptfoo pilot / OSS-02

**Status:** TODO design before implementation.

**Planned evidence:** version/license/telemetry review, local provider adapter, synthetic-only prompts, deterministic CI subset, separate nightly/live budgeted config. Promptfoo does not replace pytest or the frozen A11 corpus.

## B-010 — A14 retrieval prototype correctness/migration gate

**Status:** LOCAL PROTOTYPE GATE PASSED; not production proof.

Branch: `feat/a14-kb-fts-retrieval` head `e098c207`, dependent on A11 `cae317fd`.

Executed local/non-paid checks:

1. Expanded focused gate `tests/test_kb_service_cache.py tests/test_address_book_service.py tests/test_ai_kb_retrieval.py tests/test_ai_kb_retrieval_pg.py tests/test_ai_new_tools.py` — **151 passed**.
2. Migration rehearsal against final migration content on isolated PostgreSQL — **PASS** for fresh/repeat `scope=all`, `scope=app`, `scope=chat`, and `0186 -> 0187 -> downgrade 0186 -> re-upgrade` (`a14mig3c62b5035e`, 14.1s).
3. Fixed synthetic implementation benchmark, 1007 rows, 9 predeclared cases, 9 repeats/case — PostgreSQL hybrid **Hit@1/Hit@3 1.0**, zero false-positive negative control, avg **20.108 ms**; Python fallback **Hit@1/Hit@3 0.75**, avg **28.493 ms**.
4. Runtime plans in `a14_retrieval_bench_result.json` used FTS GIN without sequential scan for strict FTS (**0.781 ms**) and bounded Boolean coverage (**1.852 ms**). Trigram `%>` still chose sequential scan on the tiny table (**50.03 ms**), while forced no-seqscan proof used the trigram GIN in **0.523 ms**; exact identifiers also sequential scanned (**15.646 ms**).
5. Earlier broad AI suite — **1056 passed, 2 failed**; both failures are the previously documented sandbox packaging issue (`shared.llm.json_stream`) already present outside the retrieval diff.

**Limits:** small synthetic corpus only; authoritative ACL revalidation is remediated and locally costed, but production-distribution IO/latency/concurrency/memory evidence is still missing. These results only support continued prototype review, not merge/GO.

## B-012 — A14 authoritative KB revalidation cost

**Status:** LOCAL SYNTHETIC COST REMEDIATION EVIDENCE; not production proof.

Branch: `feat/a14-kb-fts-retrieval` head `e098c207`. Artifacts: `a14-artifacts/a14_authoritative_revalidation_bench.py`, `a14_authoritative_revalidation_bench_before_cache.json`, `a14_authoritative_revalidation_bench_result.json`, `a14_authoritative_cache_review.md`.

Method: unique disposable local PostgreSQL database, synthetic KB articles only, 100/1000/5000 article counts, batch sizes 1/5/10, 30 repeats after 5 warmups. No production data, concurrency, or paid calls.

Results at 5,000 articles:

1. Before remediation, batch 1/5/10 averaged **239.223/236.884/236.341 ms** because every lookup reread/deserialized the full KB list; batch size made no meaningful difference.
2. After version-aware reuse, cache-warm batch 1/5/10 averaged **3.598/3.663/4.004 ms** (p95 **3.826/3.944/4.689 ms**).
3. Single-shot cold lookups still performed full collection reads (**297.682/143.772/207.332 ms** in this run). Cold-read and per-worker parsed-cache memory cost remain open production-enablement evidence.
4. Version probes averaged **2.679 ms** at 5,000 rows locally; PostgreSQL/SQLite markers now include row count and monotonic max row id so identical delete+insert rewrites invalidate even within timestamp resolution.

Focused differential review of the cache diff found no critical/high fail-open: probe failure bypasses cache, service writes invalidate in-process cache, cross-process writes invalidate through the probe, and caller-visible rows are detached.

**Limits:** synthetic uniform articles, local isolated PostgreSQL, warm DB cache, no concurrency, no memory profile, no production data. This does not close production GO.

## B-011 — A14 trigram/exact identifier planner probe

**Status:** LOCAL SYNTHETIC PLANNER EVIDENCE; not production proof.

Branch: `feat/a14-kb-fts-retrieval` head `89e2709a`. Artifact: `a14-artifacts/a14_planner_probe.py` and `a14_planner_probe_result.json`.

Method: unique disposable local PostgreSQL schema, 50,000 synthetic chunk rows plus matching document rows, predeclared exact identifier and rare typo probes, `EXPLAIN (ANALYZE, BUFFERS)`. No production data or paid calls.

Results:

1. Exact identifier boundary regex used the trigram GIN through PostgreSQL regex trigram extraction: bitmap index scan, no sequential scan, **1.091 ms**.
2. Rare typo `%>` fallback used the trigram GIN: bitmap index scan, no sequential scan, **1.793 ms**.
3. A redundant LIKE containment prefilter was measured and rejected: **1.540 ms**, no benefit over the already indexable regex.
4. Strict/bounded small-table sequential-scan evidence from B-010 is therefore not a planner defect. The strategy is to retain the exact-expression trigram GIN and the current indexable regex/`%>` shapes; do not force `enable_seqscan`, add redundant predicates, or add schema/index complexity without production-distribution evidence.

**Limits:** uniform synthetic content distribution, one schema, warm local cache, no concurrency, no production data. Before enablement, repeat `EXPLAIN (ANALYZE, BUFFERS)` in an owner-approved production-like contour with realistic content distribution, table/index size, cache state, concurrency, and the production `pg_trgm.word_similarity_threshold` GUC.


## B-013 — A14 stored-vector broad-query remediation

Branch: `feat/a14-kb-fts-retrieval` head `516abab1`. Same-shape synthetic local PostgreSQL probe, 5,000 articles / 35,000 chunks, 96 mixed operations per level. Before: throughput 0.362/1.343/1.913 ops/s and p95 5849/5772/7991 ms at concurrency 1/4/8. After stored generated `search_vector` + plain `ts_rank`: throughput **5.172/18.554/51.438 ops/s**, p95 **504.522/515.820/528.472 ms**. Cost decomposition showed the original recomputed-vector `ts_rank_cd` shape averaged 1939 ms on 1,500 adversarially matched chunks versus 11.675 ms for stored vector + `ts_rank`. Quality gate on the fixed small corpus stayed Hit@1/Hit@3 1.0 with zero false positives. Limits: synthetic skewed corpus, no production data, ranking semantics intentionally changed and require representative quality acceptance; residual p95 tail is dominated by trigram/exact fallback paths; migration lock/space/write amplification remain unmeasured.

## B-014 — A14 weighted normalized ranking contract and same-shape performance recheck

**Status:** LOCAL SYNTHETIC PROTOTYPE EVIDENCE; not production quality acceptance or production GO.

Branch: `feat/a14-kb-fts-retrieval` head `e7b4ddfb`, dependent on A11 `cae317fd`. Artifacts in the implementation branch: `a14_ranking_quality_probe.py`, `a14_ranking_quality_probe_result.json`, `a14_retrieval_bench_result.json`, `a14_concurrency_memory_probe_result.json`, `a14_weighted_ranking_diff_review.md`.

Ranking probe method: four predeclared adversarial ordering cases in a tiny disposable local PostgreSQL schema. Cases isolate title weighting at controlled length, concise-title matching versus body repetition, proximity versus scattered frequency, and broad coverage versus partial repetition. Results: plain unweighted `ts_rank` passed **1/4**; unweighted `ts_rank` with length normalization passed **3/4** but lost the controlled-length title/topic case; weighted `ts_rank(..., 2)` passed **4/4** and was selected. The selected implementation is weighted generated `search_vector` (title `A`, content `D`) plus PostgreSQL default `{D,C,B,A}` rank weights `{0.1,0.2,0.4,1.0}` and normalization flag `2`. Equal-length title margin is small (**0.01315789 vs 0.01292555**), so this is a rejection of clearly bad contracts, not representative production quality proof.

Verification at final head:

1. Focused retrieval gate — **77 passed**; expanded gate with KB cache/address-book consumers — **154 passed**.
2. Migration rehearsal against final weighted-vector content — **PASS** for fresh/repeat `scope=all`, `scope=app`, `scope=chat`, and `0186 -> 0187 -> downgrade 0186 -> re-upgrade` (`a14migbcd9fd7933`, 14.2s).
3. Fixed small synthetic benchmark, 1007 rows / 9 cases / 9 repeats — PostgreSQL Hit@1/Hit@3 **1.0**, zero false-positive negative control, avg **20.434 ms**; Python fallback Hit@1/Hit@3 **0.75**, zero false-positive negative control, avg **29.484 ms**.
4. Same-shape concurrency/memory probe, 5,000 articles / 35,000 chunks / 96 mixed operations per level — throughput **5.228/18.726/45.224 ops/s** at concurrency 1/4/8; p95 **499.684/504.412/521.323 ms**; cold first authoritative warm lookup **570.455 ms**; RSS delta after cache warm **31.316 MiB**. Versus the original broken shape this is roughly 14x/14x/24x throughput; versus the prior stored-vector experiment the difference is within single-run noise and is not claimed as a further optimization.
5. Focused differential review of the ranking diff found no critical/high ACL/security regression, but documented representative-quality and migration operability residuals.

**Limits:** crafted tiny ranking corpus and skewed synthetic performance corpus only; no production data, no production migration, no production-like cache/lock/write-amplification measurement, no multi-worker contention, no representative independent relevance corpus, no paid/provider calls. A14 remains prototype/review, not production GO.

## B-015 — A14 prepared-statement tsquery remediation

**Status:** LOCAL SYNTHETIC PROTOTYPE EVIDENCE; not production quality acceptance or production GO.

Branch: `feat/a14-kb-fts-retrieval` head `0c044164`, dependent on A11 `cae317fd`. Artifacts in the implementation branch: `a14_concurrency_query_breakdown_result.json`, `a14_actual_shape_explain_result.json`, `a14_concurrency_memory_probe_result.json`, `a14_retrieval_bench_result.json`, `a14_prepared_tsquery_diff_review.md`.

Root-cause evidence: query-level breakdown first isolated the residual p95 tail to broad `bounded_or`, not trigram. A retained actual-shape synthetic database then showed a prepared-statement transition: the first five custom-plan executions of a simplified broad query took about **21-28 ms**, while execution six and later took **457-460 ms**. The generic plan kept parameterized complex `to_tsquery(..., $1)` in the index condition/recheck/rank expressions and repeatedly evaluated it while ranking **3,501** matching chunks. Scalar subqueries forced InitPlan evaluation; the same prepared shape remained about **20-22 ms** after the generic-plan transition.

Verification after implementation:

1. Expanded focused gate — **154 passed**.
2. Fixed small synthetic benchmark — PostgreSQL Hit@1/Hit@3 **1.0**, zero false-positive negative control, avg **19.979 ms**; Python fallback Hit@1/Hit@3 **0.75**, zero false-positive negative control, avg **30.6 ms**.
3. Same-shape concurrency/memory probe, 5,000 articles / 35,000 chunks / 96 mixed operations per level — throughput **27.197/81.332/107.451 ops/s** at concurrency 1/4/8; p95 **59.684/77.194/111.033 ms**; cold first authoritative warm lookup **572.196 ms**; RSS delta after cache warm **29.426 MiB**. Immediately preceding weighted-rank prototype evidence was throughput **5.228/18.726/45.224 ops/s** and p95 **499.684/504.412/521.323 ms**.
4. Runtime actual-shape `EXPLAIN` uses the FTS GIN index and scalar InitPlan tsquery evaluation; no ACL/ranking-contract semantics were intentionally changed.
5. Focused differential review found no critical/high fail-open in the small diff. ACL, authoritative revalidation, exact hash checks, parameterized query construction, template contract, feature flag, and rollback path were not weakened.

**Limits:** synthetic skewed corpus, single local PostgreSQL instance, threaded single-process probe, no production data, no production migration, no production-like cache/lock/write-amplification measurement, no multi-worker contention, no representative independent relevance corpus, no paid/provider calls. Broad queries still rank thousands of matching chunks; production-distribution evidence remains required. A14 remains prototype/review, not production GO.

## B-016 — A14 migration operability probe

**Status:** LOCAL SYNTHETIC PROTOTYPE EVIDENCE; not production migration approval or production GO.

Branch: `feat/a14-kb-fts-retrieval` head `1ca7eff4`, dependent on A11 `cae317fd`. Artifacts: `a14_migration_operability_probe.py`, `a14_migration_operability_probe_result.json`.

Method: disposable local PostgreSQL schema, 5,000 synthetic articles / 30,002 actual-shaped chunks, direct measurement of the same generated-column/index DDL shape as migration `0187`; WAL bytes use `pg_current_wal_insert_lsn` deltas and may include small background noise.

Results: baseline chunk-table total **24,207,360 bytes**; after generated column **42,663,936**, after FTS index **44,343,296**, after trigram index **53,911,552**. DDL: generated column **7.688s / 40.579 MB WAL**, FTS index **0.234s / 0.891 MB**, trigram index **11.581s / 5.472 MB**, `ANALYZE` **4.012s**. Single-writer lock probes blocked writers for approximately **7.592s**, **0.217s**, and **11.410s** during those three DDL operations. Write maintenance after final shape: insert batch latency ratio **9.957x** / WAL ratio **3.497x**; update batch latency ratio **16.894x** / WAL ratio **3.777x** (local means: insert 10 docs/60 chunks **6.104 -> 60.776 ms**, update 350 rows **15.155 -> 256.022 ms**). Downgrade drops were fast, but `DROP COLUMN` did not reclaim rewritten heap storage; total after downgrade remained **44,457,984 bytes**.

**Limits:** synthetic repetitive corpus, one local PostgreSQL instance, single-writer lock probes, no production distribution/content, no production storage/cache/backup/replication contour, no owner-approved maintenance-window sizing. Evidence confirms online-naive migration risk rather than clearing it. A14 remains prototype/review, not production GO.

## B-017 — A14 representative-style quality probe v3

**Status:** CURATED SYNTHETIC PROTOTYPE EVIDENCE; not independent human relevance annotation, production quality acceptance, or production GO.

Branch: `feat/a14-kb-fts-retrieval` head `d10a95c5`, dependent on A11 `cae317fd`. Artifacts in the implementation branch: `a14_representative_quality_probe_v3.py`, `a14_representative_quality_probe_v3_result_20261129T020206Z-69a562b8.json`.

Method: v3 preserves the v2 corpus/case set but hardens the harness after independent methodological review: fresh random disposable PostgreSQL database, random schema, immutable per-run artifact, startup script hash and module hashes, effective configuration, PostgreSQL backend-stage attribution, fallback-call counting, repeat-order stability checks, group-specific gates, exact-identifier negative controls, and diagnostics excluded from scored acceptance. Corpus scale: 45 curated synthetic articles / 45 chunks; 65 cases total — 51 scored positive, 8 negative, 6 diagnostic — repeated 3 times. Local PostgreSQL 17.6, `pg_trgm.word_similarity_threshold` 0.6. Manual fixture DDL is not migration evidence.

Results: PostgreSQL hybrid passed predeclared acceptance with Hit@1/Hit@3 **0.9804/0.9804**, critical exact Hit@1 **1.0**, zero negative false positives, zero unstable scored cases, zero Python-stage rows, zero invalid PostgreSQL-stage rows, zero fallback calls, avg latency **7.545 ms**, p50 **4.119 ms**, p95 **32.22 ms**. Group Hit@1/Hit@3: exact **4/4**, morphology **6/6**, natural **33/33**, ranking **3/3**, typo **4/5** (**0.8/0.8**). The missed scored typo is `bitloker`; local trigram similarity is below the 0.6 threshold, so candidate generation returned no rows. Diagnostics stayed outside acceptance: paraphrase reference Hit@1/Hit@3 **0.75/0.75**, ambiguous typo reference Hit@1/Hit@3 **1.0/1.0** under acceptable-set semantics. Python fallback comparison failed: Hit@1/Hit@3 **0.8039/0.8824**, critical exact Hit@1 **0.75**, typo Hit@1 **0/5**, and **5** negative false positives.

**Limits:** predeclaration is internally attested rather than externally anchored; corpus is same-agent/adaptive curated synthetic data; articles are small and single-chunk in this run; authoritative KB lookups are stubbed, and measured rows still pass through Python authoritative-state/metadata filtering; latency is warm, repeated, local single-instance evidence. This does not establish production relevance, production distribution/capacity, migration safety, or production GO.


## B-018 — OC1 OpenCode shim smoke baseline

**Status:** LOCAL SYNTHETIC WINDOWS EVIDENCE; not production capacity evidence.

Branch/SHA: `feat/oc1-windows-isolation` `dc8eb578` for test evidence, `0f73b067` for final LF-built artifact manifest. OpenCode upstream `v2.4.2` commit `fc31a485317970bcf6be7b431a9830aaef875731`; Bun `1.4.4`; pipe protocol `2`.

Artifacts: `desktop/opencode-shim/artifact-manifest.json`; runtime `artifacts/opencode/runtime` ignored by git. Canonical LF-built `pipe-shim.js` SHA256 `39F16BC71112C0D022C9C917C94C1083170EE7600CA39FB6455DC19E852B347B`, size **18,981,940 bytes**. Earlier CRLF-influenced build differed only because embedded upstream documentation text retained CRLF; clean `core.autocrlf=false` clone is now canonical.

Commands/checks: `dotnet test desktop/Hub.Desktop.Tests/Hub.Desktop.Tests.csproj -c Release --filter FullyQualifiedName~OpenCodePipeBrokerProcessTests` with `HUB_RUN_OPENCODE_SHIM_TESTS=1` — **3/3 passed**; `dotnet test desktop/Hub.Desktop.sln -c Release` — **2272/2272 passed** in about 40s; upstream server `bun run typecheck` — **1,560 files, no type errors**. Clean bootstrap with `bun install --frozen-lockfile --ignore-scripts` installed 1,571 packages, blocked 3 postinstalls, built and hash-validated the runtime.

Observed smoke resource evidence from earlier real Bun/OpenCode run: max observed working set about **209.5 MB**, max cumulative CPU counter about **10.8s**. Two stale manual prototype `test-boot` Bun processes were later found at about **210.5 MB** and **180.6 MB** working set and were terminated as leaked prototype processes; they are evidence that lifecycle leak testing must be strict, not evidence of a confirmed production broker leak.

**Limits:** synthetic mock LLM/API only; no real corporate data, no central LLM gateway, no GUI load, no repeated long-running session corpus, no production-shaped concurrency, no independent exact-head security verdict yet.
