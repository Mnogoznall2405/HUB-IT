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

Russian stopwords are removed from fallback coverage by asking PostgreSQL itself which raw tokens produce a non-empty Russian `tsvector`. This avoids counting words such as `что`, `если`, `как`, and `не` in the coverage denominator. Coverage is adaptive: `n-1` meaningful tokens for up to three tokens, `n-2` for longer natural-language queries, always at least one. The coverage constraint is encoded directly as a bounded Boolean `tsquery` over token combinations rather than as repeated per-token `to_tsvector` expressions. With the 12-token cap this is at most 66 combinations; PostgreSQL can use the GIN FTS index for the resulting BitmapOr/BitmapAnd shape, avoiding the multi-hundred-millisecond sequential fallback plan observed in the first implementation prototype.

Exact identifiers are constrained by boundary-aware literal matching. This intentionally prevents fuzzy or prefix cross-matching of nearby inventory numbers such as `88123`, `88124`, and `881234`; a wrong inventory number is safer as a miss than as a confident fuzzy hit.

The runtime document expression is exactly:

```sql
title || ' ' || content
```

Both columns are non-null in the schema. Removing `coalesce(...)` avoids expression-index mismatch caused by SQLAlchemy bind parameters and generic plans.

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

Retrieval payloads now expose `match_stage` and `score_unit` alongside the raw score. PostgreSQL article units are explicit (`postgres_ts_rank_cd_v1`, `postgres_word_similarity_sum_v1`, or `exact_identifier_constant_v1`); Python fallback and template scores use separate explicit units. Scores remain ordering/debug signals, not portable confidence values, and template auto-send continues to use only `template_integer_confidence_v1`.

## ACL design

ACL is encoded in SQL before `LIMIT` using the same metadata fields consumed by `can_view_kb_item`. This SQL clause is only a performance prefilter. Returned rows are additionally revalidated fail-closed against the authoritative KB service as the current user; the article must still be published and the indexed document hash must exactly match a hash recomputed from current authoritative content and ACL metadata. Retrieval joins chunks to documents by `document_id` and selects each chunk together with its document hash in the same SQL row so a concurrent atomic reindex cannot pair stale chunks with a newer document hash or inherit a hash across same-article orphan rows. Template candidates also revalidate the exact attachment through `kb_service.get_attachment(..., current_user=...)`; automatic template-file delivery repeats article/status/attachment authorization and verifies that the candidate is still the effective primary attachment immediately before reading and sending the file as the bot.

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

`20261129_0187_ai_kb_hybrid_search_indexes` adds PostgreSQL-only indexes:

- `ix_app_ai_kb_chunks_fts_russian` on `to_tsvector('russian', title || ' ' || content)`;
- `ix_app_ai_kb_chunks_trgm_lower` on `lower(title || ' ' || content) gin_trgm_ops`.

The existing simple index is left intact for rollback/compatibility. SQLite and chat-only scoped runs are no-ops. `pg_trgm` is created with `CREATE EXTENSION IF NOT EXISTS`, consistent with existing PostgreSQL migrations. If an index with the same name already exists but has an incompatible definition, the migration fails explicitly instead of silently reusing it.

Plain `CREATE INDEX` blocks writes while allowing reads. Isolated rehearsal is fast on an empty/small test table, but production timing, lock waits, table/index size, free space, and maintenance-window requirements are not yet measured. Production migration remains forbidden without a separate owner-approved runbook.

## Verification performed locally

Latest focused gates on this branch:

- `tests/test_ai_kb_retrieval.py`: **32 passed**;
- `tests/test_ai_kb_retrieval_pg.py`: **9 passed** on isolated PostgreSQL, covering Russian morphology, a typo case that cannot match FTS and therefore reaches trigram fallback, natural-language stopword coverage, exact inventory identifiers, ACL-before-LIMIT, private owner visibility, department/manager visibility, fail-closed authoritative revalidation after ACL revocation, and advisory-lock exclusion/release;
- combined focused gate `tests/test_ai_kb_retrieval.py tests/test_ai_kb_retrieval_pg.py tests/test_ai_new_tools.py`: **75 passed**; after authoritative-cache remediation, the expanded gate `tests/test_kb_service_cache.py tests/test_address_book_service.py tests/test_ai_kb_retrieval.py tests/test_ai_kb_retrieval_pg.py tests/test_ai_new_tools.py`: **151 passed**;
- migration rehearsal on isolated PostgreSQL against the final migration content: fresh/repeat `scope=all`, `scope=app`, `scope=chat`, plus `0186 -> 0187 -> downgrade 0186 -> re-upgrade`: **PASS** (`a14mig3a6d3fda53`, elapsed 14.5s);
- `EXPLAIN` on isolated PostgreSQL with `enable_seqscan=off` showed bitmap index scans using both test-created expression indexes for the exact runtime document shapes. This is index-capability evidence on a tiny table, not production sizing evidence;
- fixed synthetic implementation benchmark `a14-artifacts/a14_retrieval_bench.py`, 1007 rows, 9 predeclared cases, 9 repeats/case: PostgreSQL hybrid **Hit@1/Hit@3 1.0**, zero false-positive negative control, avg **20.108 ms** with the benchmark's in-memory authoritative-state stub; Python fallback **Hit@1/Hit@3 0.75**, zero false-positive negative control, avg **28.493 ms**. This does **not** measure the production-shaped cost of `kb_service.get_articles_by_ids`, which rereads the KB collection. Runtime plans in `a14_retrieval_bench_result.json` used the FTS GIN index without sequential scan for strict FTS (**0.781 ms**) and bounded Boolean coverage (**1.852 ms**). The first pilot corpus was rejected because filler rows for «Сетевой диск» also contained the target word «Подключение», making the typo case ambiguous; the corpus was corrected before accepting the final result. This remains small synthetic evidence, not production sizing.
- larger synthetic planner probe `a14-artifacts/a14_planner_probe.py`, 50,000 chunk rows on isolated PostgreSQL: exact identifier regex used the trigram GIN through PostgreSQL's regex trigram extraction without sequential scan (**1.091 ms**); rare typo `%>` fallback also used the trigram GIN without sequential scan (**1.793 ms**). A redundant LIKE prefilter was measured and rejected (**1.540 ms**, no benefit). Therefore the planner strategy is to keep the existing expression GIN index and indexable regex/`%>` shapes, not to force `enable_seqscan` or add schema/index complexity. Small-table sequential scans are planner-rational and are not by themselves defects.
- authoritative KB revalidation benchmark `a14-artifacts/a14_authoritative_revalidation_bench.py`, synthetic articles only on local isolated PostgreSQL, 30 repeats after 5 warmups: before remediation, `get_articles_by_ids` reread/deserialized the full collection regardless of batch size (5,000 articles: batch 1/5/10 avg **239.223/236.884/236.341 ms**, p95 **328.217/329.316/326.322 ms**). After version-aware reuse, cache-warm batch 1/5/10 averaged **3.598/3.663/4.004 ms** (p95 **3.826/3.944/4.689 ms**), while single-shot cold lookups remained full-collection reads (**297.682/143.772/207.332 ms** in this run). Raw artifacts: `a14_authoritative_revalidation_bench_before_cache.json` and `a14_authoritative_revalidation_bench_result.json`. This is local synthetic evidence only, not production proof.
- concurrency/memory probe `a14-artifacts/a14_concurrency_memory_probe.py`, synthetic 5,000 articles producing 35,000 chunks on isolated local PostgreSQL, 96 mixed operations per level: index sync **21.91s**, FTS index build **7.79s**, trigram index build **11.88s**, cold first authoritative warm lookup **545.304 ms**, RSS delta after cache warm **31.152 MiB**. End-to-end adapter latency was not production-acceptable for the common broad-query mix: concurrency 1/4/8 throughput **0.362/1.343/1.913 ops/s**, p95 **5849.222/5772.134/7991.296 ms**. This is a negative performance result and blocks production enablement until the broad-query/ACL ordering and ranking cost are remediated. Raw artifact: `a14_concurrency_memory_probe_result.json`.

## Remaining limits and non-goals

- This is not semantic/vector retrieval. Synonym/paraphrase recall remains limited.
- The staged pipeline stops at the first stage with hits; it does not merge strict and fallback result sets.
- Authoritative revalidation is fail-closed and now uses version-aware reuse when the store provides a strong document marker. Probe failure bypasses cache; identical rewrites invalidate through row count plus monotonic row id; caller-visible rows are detached. Cold reads still cost a full collection load after each write, parsed-cache memory per worker is not yet measured, and production-distribution latency/concurrency evidence is still required before enablement.
- `%>` candidate generation and coverage now use the same database `pg_trgm.word_similarity_threshold` GUC, avoiding the previous hard-coded divergence; production GUC evidence is still required before enablement.
- The 50,000-row planner probe uses a uniform synthetic corpus, not production data. The newer mixed-distribution concurrency probe exposed a production-blocking broad-query cost profile: common natural-language queries fall through to `bounded_or` and cost multiple seconds at 35,000 chunks. Before enablement, the broad-query/ACL/ranking design must be remediated and `EXPLAIN (ANALYZE, BUFFERS)` repeated in an approved production-like contour with realistic content distribution, table size, cache state, and concurrency.
- No production deployment, production migration, production data, or paid provider calls were used.

These are prototype gates, not production GO evidence.
