# A14 KB FTS Retrieval Prototype

## Scope

This branch is a dependent A14 prototype on top of the A11 release-candidate SHA `cae317fd`. It changes only the AI knowledge-base retrieval path and its PostgreSQL indexes. It does not affect production until merged, explicitly enabled, and released through the normal migration/deployment process.

## Problem

Before this change:

- the Python fallback loaded all `app.ai_kb_chunks` rows and scored them in application memory;
- the existing PostgreSQL adapter used the `'simple'` FTS configuration, which is weak for Russian morphology;
- SQL `LIMIT` was applied before ACL filtering in Python, so accessible rows could be hidden behind inaccessible rows;
- the query shape did not exactly match an immutable index expression;
- fallback coverage counted Russian stopwords that can never match a `tsvector`;
- exact inventory numbers could be cross-matched by trigram fallback;
- omitting `current_user` bypassed ACL filtering in the fallback implementation;
- tags and ACL ownership metadata were not complete inputs to the index rebuild hash.

## Implemented design

`backend/ai_chat/retrieval_interface.py` implements a staged PostgreSQL retrieval pipeline:

1. strict Russian FTS with `plainto_tsquery('russian', query)`;
2. exact identifier lookup for inventory/error-code-like tokens containing at least four digits when strict FTS has no hit;
3. bounded OR Russian FTS with token coverage if strict/exact search has no hit;
4. pg_trgm per-token word-similarity fallback for typos and morphology outliers;
5. Python scanner only when PostgreSQL/FTS is unavailable, disabled, or errors.

Russian stopwords are removed from fallback coverage by asking PostgreSQL itself which raw tokens produce a non-empty Russian `tsvector`. This avoids counting words such as `что`, `если`, `как`, and `не` in the coverage denominator. Coverage is adaptive: `n-1` meaningful tokens for up to three tokens, `n-2` for longer natural-language queries, always at least one. The coverage constraint is encoded directly as a bounded Boolean `tsquery` over token combinations rather than as repeated per-token `to_tsvector` expressions. With the 12-token cap this is at most 66 combinations. Cost decomposition showed that the original cover-density ranking over a recomputed `to_tsvector` dominated broad-query latency; the implementation now uses the stored generated weighted `search_vector` column and length-normalized `ts_rank(..., 2)` for strict/bounded FTS stages. The strict/bounded tsquery expressions are scalar subqueries so PostgreSQL evaluates them as cheap InitPlans even after a prepared statement switches from custom to generic plans; direct parameterized tsquery references caused a reproducible 20 ms -> 460 ms generic-plan regression on the actual-shape synthetic corpus.

Exact identifiers are constrained by boundary-aware literal matching. This intentionally prevents fuzzy or prefix cross-matching of nearby inventory numbers such as `88123`, `88124`, and `881234`; a wrong inventory number is safer as a miss than as a confident fuzzy hit.

The stored generated vector is exactly:

```sql
search_vector tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('russian', title), 'A') ||
    setweight(to_tsvector('russian', content), 'D')
) STORED
```

Both source columns are non-null in the schema. The generated column is migration-owned PostgreSQL DDL; the portable ORM model deliberately does not expose it because SQLite remains the Python-scorer fallback. Ranking uses PostgreSQL's default `{D,C,B,A}` weights `{0.1,0.2,0.4,1.0}`, so title/topic terms count more heavily than body terms. Normalization flag `2` divides the frequency rank by document length; this is a deliberate contract change from plain frequency ranking, selected only after a predeclared adversarial ordering probe. It is still a heuristic ordering signal, not a calibrated relevance probability.

The trigram predicate uses the indexable commutator shape:

```sql
lower(title || ' ' || content) %> token
```

The implementation does not use whole-query trigram similarity; the baseline showed that shape is unsuitable for long natural-language queries.

## Rollback and feature flag

PostgreSQL hybrid retrieval is disabled by default. It is used only when:

```text
AI_KB_PG_HYBRID_FTS_ENABLED=1
```

Otherwise the existing Python scanner remains in force. This is the intended rollback path while the prototype is evaluated.

Template-document retrieval deliberately remains on the Python scoring contract. The first prototype attempt to use PostgreSQL for templates was rejected in review because raw `ts_rank_cd`/`word_similarity` scores are incompatible with the existing integer auto-send confidence contract (`12/+8`). Fuzzy template recall must not weaken the safety of file auto-delivery; a separate calibrated scoring design is required before PostgreSQL template retrieval is enabled.

Retrieval payloads now expose `match_stage` and `score_unit` alongside the raw score. PostgreSQL article units are explicit (`postgres_ts_rank_weighted_len2_v1`, `postgres_word_similarity_sum_v1`, or `exact_identifier_constant_v1`); Python fallback and template scores use separate explicit units. Scores remain ordering/debug signals, not portable confidence values. Template auto-send fails closed unless every candidate carries an exact integer `score` with the shared `template_integer_confidence_v1` unit; this prevents a future non-portable scorer from silently entering the legacy `12/+8` auto-send rule, but it does not itself calibrate PostgreSQL scores or approve PostgreSQL template retrieval.

## ACL design

ACL is encoded in SQL before `LIMIT` using the same metadata fields consumed by `can_view_kb_item`. This SQL clause is only a performance prefilter. Returned rows are additionally revalidated fail-closed against the authoritative KB service as the current user; the article must still be published and the indexed document hash must exactly match a hash recomputed from current authoritative content and ACL metadata. Retrieval joins chunks to documents by `document_id` and selects each chunk together with its document hash in the same SQL row so a concurrent atomic reindex cannot pair stale chunks with a newer document hash or inherit a hash across same-article orphan rows. Template candidates also revalidate the exact attachment through `kb_service.get_attachment(..., current_user=...)`; automatic template-file delivery repeats article/status/attachment authorization and verifies that the candidate is still the effective primary attachment immediately before reading and sending the file as the bot. KB attachments now carry SHA-256 digest metadata from upload; get_attachment fails closed on missing/malformed digest, size mismatch, or binary digest mismatch before returning a path. This detects file-only substitution but is not an atomic filesystem snapshot and does not protect an attacker who can modify both authoritative metadata and files. Legacy pre-contract attachments without digests fail closed and require owner-approved inventory/backfill before production adoption.

- global or invalid/missing scope normalized as global;
- private owner by `owner_user_id` or `created_by` username;
- department visibility through member/manager department ids;
- department-managers visibility through manager department ids;
- KB manage-all/admin bypass consistent with the existing policy.

Department membership ids are resolved once before opening the retrieval session, avoiding nested database lookups while the retrieval connection is checked out.

Rows are checked again in Python before payload construction as defense in depth. If `current_user` is omitted, retrieval returns no rows. This is intentionally fail-closed for future call-site mistakes; all known production AI call sites pass the authenticated user.

Authoritative article lookups may reuse an in-process parsed copy only when the storage layer exposes a per-document version probe. The probe is checked on every lookup; probe failure bypasses the cache, and writes through the service invalidate it immediately. PostgreSQL/SQLite list markers include row count and monotonic max row id so identical delete+insert rewrites still invalidate. Cached rows are internal only: selected articles are deep-copied before normalization and ACL evaluation. This is a freshness-preserving latency mitigation, not a relaxation of authoritative validation.

## Index content and rebuild inputs

The indexed article text now includes tags, and `_KB_INDEX_LAYOUT_VERSION` is `3`. The content hash used to decide whether a chunk set must be rebuilt now includes category, tags, ownership, creator, visibility, and department metadata in addition to content and attachment inputs. This reduces stale metadata after a sync. PostgreSQL full rebuilds are serialized across worker processes with a session-level advisory lock covering listing, extraction, and the write phase; competing syncs skip instead of queueing, and the lock connection is invalidated if unlock cannot be confirmed. Covering the whole rebuild prevents an older prepared snapshot from overwriting a newer one after waiting for a write-only lock. SQLite remains a single-process development/test fallback. Authoritative revalidation described above closes the remaining freshness-window security boundary.

## Migration

`20261129_0187_ai_kb_hybrid_search_indexes` adds PostgreSQL-only generated ranking input and indexes:

- `app.ai_kb_chunks.search_vector` as a stored generated Russian `tsvector`;
- `ix_app_ai_kb_chunks_search_vector_fts` on `search_vector`;
- `ix_app_ai_kb_chunks_trgm_lower` on `lower(title || ' ' || content) gin_trgm_ops`.

The existing simple index is left intact for rollback/compatibility. SQLite and chat-only scoped runs are no-ops. `pg_trgm` is created with `CREATE EXTENSION IF NOT EXISTS`, consistent with existing PostgreSQL migrations. If an index with the same name already exists but has an incompatible definition, the migration fails explicitly instead of silently reusing it.

Plain `CREATE INDEX` blocks writes while allowing reads. Local synthetic operability evidence is now recorded in `a14-artifacts/a14_migration_operability_probe.py` and `a14_migration_operability_probe_result.json`, but production timing, lock waits, table/index size, free space, and maintenance-window requirements still require an approved production-like contour. Production migration remains forbidden without a separate owner-approved runbook.

## Verification performed locally

Latest focused gates on this branch:

- `tests/test_ai_kb_retrieval.py`: **32 passed**;
- `tests/test_ai_kb_retrieval_pg.py`: **11 passed** on isolated PostgreSQL, covering Russian morphology, a typo case that cannot match FTS and therefore reaches trigram fallback, natural-language stopword coverage, exact inventory identifiers, ACL-before-LIMIT, private owner visibility, department/manager visibility, fail-closed authoritative revalidation after ACL revocation, advisory-lock exclusion/release, concise-title ranking, and controlled-length weighted title ranking;
- combined focused gate `tests/test_ai_kb_retrieval.py tests/test_ai_kb_retrieval_pg.py tests/test_ai_new_tools.py`: **77 passed**; expanded gate `tests/test_kb_service_cache.py tests/test_address_book_service.py tests/test_ai_kb_retrieval.py tests/test_ai_kb_retrieval_pg.py tests/test_ai_new_tools.py`: **158 passed**;
- migration rehearsal on isolated PostgreSQL against the final weighted-vector migration content: fresh/repeat `scope=all`, `scope=app`, `scope=chat`, plus `0186 -> 0187 -> downgrade 0186 -> re-upgrade`: **PASS** (`a14migbcd9fd7933`, elapsed 14.2s);
- `EXPLAIN` on isolated PostgreSQL with `enable_seqscan=off` showed bitmap index scans using both test-created expression indexes for the exact runtime document shapes. This is index-capability evidence on a tiny table, not production sizing evidence;
- fixed synthetic implementation benchmark `a14-artifacts/a14_retrieval_bench.py`, 1007 rows, 9 predeclared cases, 9 repeats/case: PostgreSQL hybrid **Hit@1/Hit@3 1.0**, zero false-positive negative control, avg **19.979 ms** with the benchmark's in-memory authoritative-state stub; Python fallback **Hit@1/Hit@3 0.75**, zero false-positive negative control, avg **30.6 ms**. This does **not** measure the production-shaped cost of `kb_service.get_articles_by_ids`, which rereads the KB collection. Runtime plans in the refreshed small-table artifact are sequential-scan planner choices for strict FTS (**0.351 ms**) and bounded Boolean coverage (**0.519 ms**); tiny-table index usage is not performance evidence. The first pilot corpus was rejected because filler rows for «Сетевой диск» also contained the target word «Подключение», making the typo case ambiguous; the corpus was corrected before accepting the final result. This remains small synthetic evidence, not production sizing.
- larger synthetic planner probe `a14-artifacts/a14_planner_probe.py`, 50,000 chunk rows on isolated PostgreSQL: exact identifier regex used the trigram GIN through PostgreSQL's regex trigram extraction without sequential scan (**1.091 ms**); rare typo `%>` fallback also used the trigram GIN without sequential scan (**1.793 ms**). A redundant LIKE prefilter was measured and rejected (**1.540 ms**, no benefit). Therefore the planner strategy is to keep the existing expression GIN index and indexable regex/`%>` shapes, not to force `enable_seqscan` or add schema/index complexity. Small-table sequential scans are planner-rational and are not by themselves defects.
- authoritative KB revalidation benchmark `a14-artifacts/a14_authoritative_revalidation_bench.py`, synthetic articles only on local isolated PostgreSQL, 30 repeats after 5 warmups: before remediation, `get_articles_by_ids` reread/deserialized the full collection regardless of batch size (5,000 articles: batch 1/5/10 avg **239.223/236.884/236.341 ms**, p95 **328.217/329.316/326.322 ms**). After version-aware reuse, cache-warm batch 1/5/10 averaged **3.598/3.663/4.004 ms** (p95 **3.826/3.944/4.689 ms**), while single-shot cold lookups remained full-collection reads. The refreshed memory-aware run shows 5,000 small synthetic articles serialize to **7,568,890 bytes**; full cold reloads cost **216.519-221.7 ms**, post-write cold reload **255.242 ms**, and process RSS increased by about **21.8-22.6 MB** after forced cold cache fills (roughly 2.9x serialized size; RSS is noisy and includes allocator/object overhead). Raw artifacts: `a14_authoritative_revalidation_bench_before_cache.json` and `a14_authoritative_revalidation_bench_result.json`. This is local synthetic evidence only, not production proof.
- concurrency/memory probe `a14-artifacts/a14_concurrency_memory_probe.py`, synthetic 5,000 articles producing 35,000 chunks on isolated local PostgreSQL, 96 mixed operations per level. Before remediation the common broad-query mix was not production-acceptable: concurrency 1/4/8 throughput **0.362/1.343/1.913 ops/s**, p95 **5849.222/5772.134/7991.296 ms**. Cost decomposition showed 100% coverage-match selectivity in the adversarial corpus and that `ts_rank_cd` plus repeated `to_tsvector` computation dominated cost; at 1,500 matched chunks the original shape averaged **1939 ms**, while stored `search_vector` + plain `ts_rank` averaged **11.675 ms**. After the final weighted normalized-rank contract but before prepared-tsquery remediation, throughput was **5.228/18.726/45.224 ops/s** and p95 **499.684/504.412/521.323 ms**. Query-level breakdown isolated the tail to broad `bounded_or`; direct trigram probes ruled out trigram as the dominant cost. A retained actual-shape database then showed a prepared-statement generic-plan transition from about **21-28 ms** to **457-460 ms** after five executions because parameterized complex `to_tsquery` expressions were repeatedly evaluated while ranking 3,501 matches. Scalar-subquery InitPlan remediation kept the prepared shape at about **20-22 ms**. Final same-shape probe after remediation: index sync **22.516s**, cold first authoritative warm lookup **572.196 ms**, RSS delta after cache warm **29.426 MiB**, concurrency 1/4/8 throughput **27.197/81.332/107.451 ops/s**, p95 **59.684/77.194/111.033 ms**. This is roughly 5.2x/4.3x/2.4x throughput versus the immediately preceding weighted-rank prototype and removes the local broad-query latency cliff; it is still synthetic single-instance evidence. Raw artifacts: `a14_concurrency_memory_probe_result.json`, `a14_concurrency_query_breakdown_result.json`, `a14_actual_shape_explain_result.json`, `a14_prepared_tsquery_diff_review.md`.
- migration operability probe `a14-artifacts/a14_migration_operability_probe.py`, disposable local PostgreSQL schema with 5,000 articles / 30,002 actual-shaped chunks: baseline chunk-table total **24,207,360 bytes**; after generated column **42,663,936 bytes**, after FTS index **44,343,296 bytes**, after trigram index **53,911,552 bytes**. DDL timings/WAL were generated column **7.688s / 40.579 MB**, FTS index **0.234s / 0.891 MB**, trigram index **11.581s / 5.472 MB**, and `ANALYZE` **4.012s**. Single-writer lock probes showed writers blocked for approximately **7.592s** during generated-column rewrite, **0.217s** during FTS index build, and **11.410s** during trigram index build. Write maintenance after the final shape cost more WAL and latency: insert batch WAL ratio **3.497x** and latency ratio **9.957x**; update batch WAL ratio **3.777x** and latency ratio **16.894x** (absolute local batch means: insert 10 docs/60 chunks **6.104 -> 60.776 ms**, update 350 rows **15.155 -> 256.022 ms**). Downgrade drops were fast, but `DROP COLUMN` does not reclaim the rewritten heap: total size after downgrade remained **44,457,984 bytes** in this probe. Raw artifact: `a14_migration_operability_probe_result.json`. These are local synthetic measurements, not production capacity proof.
- ranking-quality probe `a14-artifacts/a14_ranking_quality_probe.py`, four predeclared adversarial ordering cases on a tiny disposable schema: plain unweighted `ts_rank` passed **1/4**; unweighted length normalization passed **3/4** but still lost the controlled-length title/topic case; weighted `ts_rank(..., 2)` passed **4/4** and was selected. `ts_rank_cd` also passed the three non-title-control cases, but remained too expensive in the broad-query cost profile and did not beat body-only repetition in the controlled-length title case. The equal-length title margin for the selected ranker is small (**0.01315789 vs 0.01292555**), so this evidence only rejects clearly bad contracts; it is not representative production quality acceptance. Raw artifact: `a14_ranking_quality_probe_result.json`.
- representative-style quality probe `a14-artifacts/a14_representative_quality_probe.py`, exploratory v1 on 45 curated synthetic single-chunk articles and 45 predeclared cases: PostgreSQL Hit@1 **0.95**, Hit@3 **0.975**, critical exact Hit@1 **1.0**, zero negative false positives, avg **8.187 ms**, p95 **30.946 ms**; acceptance passed exactly at the aggregate threshold. Group reporting exposed that both typo cases missed Hit@1 (`typo` Hit@1 **0/2**, Hit@3 **1/2**). Post-run inspection showed the two one-token typo queries were genuinely ambiguous in this corpus rather than clean retrieval defects: «падключение» plausibly matches several connection articles, and «картриджь» plausibly matches replacement/order/print-quality articles. Raw artifact: `a14_representative_quality_probe_result.json`.
- iterative probe `a14-artifacts/a14_representative_quality_probe_v2.py`, predeclared before its first execution, kept ambiguous one-token typo cases and semantic paraphrase cases as diagnostics outside scored acceptance. On 51 scored positive cases, 5 negative cases, and 6 diagnostics: PostgreSQL Hit@1/Hit@3 **0.9804/0.9804**, natural Hit@1 **36/36**, morphology Hit@1 **6/6**, typo Hit@1/Hit@3 **4/5**, critical exact Hit@1 **4/4**, zero negative false positives, avg **8.2 ms**, p95 **30.338 ms**; predeclared acceptance passed. The missed scored typo was `bitloker`: `word_similarity(bitloker, bitlocker)` is **0.5833**, below the local `pg_trgm.word_similarity_threshold` **0.6**, so trigram candidate generation returned no rows. Diagnostics remained important: ambiguous one-token typos had Hit@1 **0/2** and Hit@3 **1/2**; semantic paraphrases had Hit@1 **3/4**, with «компьютер долго открывает сайты» not retrieving the slow-internet article. Python fallback comparison failed acceptance with Hit@1/Hit@3 **0.8039/0.8824**, typo Hit@1 **0/5**, critical exact Hit@1 **0.75**, and **3** negative false positives. Raw artifact: `a14_representative_quality_probe_v2_result.json`. Independent methodological review rejected v2 as representative-quality proof: acceptance was exclusion-sensitive, ambiguity labels still used arbitrary single expected answers, ranking cases were not a separate group, backend attribution/provenance were not recorded, repeats overwrote ordering evidence, and the corpus remained same-agent adaptive data. V2 is retained only as exploratory evidence motivating the stricter v3 harness, not as quality acceptance.
- hardened probe `a14-artifacts/a14_representative_quality_probe_v3.py`, using the v2 corpus/case set but with group-specific gates, repeat-order checks, backend-stage attribution, fallback-call counting, immutable per-run artifacts, provenance, and a fresh random disposable PostgreSQL database. Result artifact `a14_representative_quality_probe_v3_result_20261129T020206Z-69a562b8.json`: 51 scored positive cases, 8 negative cases, 6 diagnostics, 3 repeats per case. PostgreSQL hybrid passed predeclared acceptance with Hit@1/Hit@3 **0.9804/0.9804**, critical exact Hit@1 **1.0**, zero negative false positives, zero unstable scored cases, zero Python-stage rows, zero invalid PostgreSQL-stage rows, zero fallback calls, avg **7.545 ms**, p95 **32.22 ms**. Group Hit@1/Hit@3: exact **4/4**, morphology **6/6**, natural **33/33**, ranking **3/3**, typo **4/5** (Hit@1/Hit@3 **0.8**). The remaining scored typo miss is `bitloker`, whose local PostgreSQL trigram similarity is below the 0.6 threshold. Diagnostics stayed outside acceptance: paraphrase reference Hit@1/Hit@3 **0.75/0.75**, ambiguous typo reference Hit@1/Hit@3 **1.0/1.0** under acceptable-set semantics. Python fallback comparison remained materially weaker and failed: Hit@1/Hit@3 **0.8039/0.8824**, critical exact Hit@1 **0.75**, typo Hit@1 **0/5**, and **5** negative false positives. Post-run review accepts this only as internally attested curated synthetic prototype evidence: predeclaration is self-attested rather than externally anchored, the corpus is same-agent/adaptive, and the measured rows pass through Python authoritative-state/metadata filtering with authoritative lookups stubbed.

## Remaining limits and non-goals

- This is not semantic/vector retrieval. Synonym/paraphrase recall remains limited.
- The staged pipeline stops at the first stage with hits; it does not merge strict and fallback result sets.
- Authoritative revalidation is fail-closed and now uses version-aware reuse when the store provides a strong document marker. Probe failure bypasses cache; identical rewrites invalidate through row count plus monotonic row id; caller-visible rows are detached. Cold reads still cost a full collection load after each write, local synthetic RSS cost has been measured, but production-shaped per-worker memory boundaries and production-distribution latency/concurrency evidence are still required before enablement.
- `%>` candidate generation and coverage now use the same database `pg_trgm.word_similarity_threshold` GUC, avoiding the previous hard-coded divergence; production GUC evidence is still required before enablement.
- The 50,000-row planner probe uses a uniform synthetic corpus, not production data. The newer mixed-distribution concurrency probe exposed and then locally remediated the broad `bounded_or` ranking-cost profile through stored weighted `search_vector`, length-normalized `ts_rank`, and scalar-subquery tsquery evaluation that remains safe across prepared-statement generic plans. Broad queries still rank thousands of matching chunks and scale with content distribution. Local synthetic migration operability evidence shows writer-blocking DDL, substantial storage growth, and generated-column/index write amplification; it does not establish a safe production maintenance window. The v3 representative-style probe supplies hardened curated synthetic prototype evidence, but it is same-agent/adaptive, small, mostly single-chunk, internally rather than externally predeclared, and not independent human production relevance annotation. Before enablement, `EXPLAIN (ANALYZE, BUFFERS)` and migration/write-amplification measurements must still be repeated in an approved production-like contour with realistic content distribution, table size, cache state, concurrency, independently annotated relevance acceptance, free-space limits, and owner-approved maintenance windows.
- No production deployment, production migration, production data, or paid provider calls were used.

These are prototype gates, not production GO evidence.
