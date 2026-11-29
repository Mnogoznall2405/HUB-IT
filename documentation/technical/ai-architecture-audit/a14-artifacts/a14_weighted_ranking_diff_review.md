# A14 weighted normalized ranking — focused differential review

Date: 2026-11-29
Scope: uncommitted A14 ranking-semantics diff relative to pushed head `516abab1` at review time.
Reviewer: automated focused differential review in the implementation session; this is not a substitute for an independent human reviewer.

## Verdict

**APPROVED WITH LIMITATIONS for continued prototype work. Not production GO.**

No critical or high-confidence ACL/security regression was found in the reviewed diff. The change alters ranking order and index vector weighting only; it does not remove ACL predicates, authoritative revalidation, exact content-hash checks, metadata visibility checks, template auto-delivery checks, or the default-off feature flag.

## Risk classification and blast radius

Risk level: **MEDIUM** — retrieval ordering and migration-owned generated-vector semantics affect user-visible answers, but the security boundary is unchanged and the runtime remains behind default-off `AI_KB_PG_HYBRID_FTS_ENABLED=0`.

Affected callers:

- `backend/ai_chat/service.py` — main AI run KB retrieval path;
- `backend/ai_chat/tools/kb.py` — explicit KB tool retrieval;
- `backend/chat/service.py` — metrics only.

Template retrieval remains delegated to the Python scoring contract and is not affected by PostgreSQL ranker selection.

## Changed security-relevant behavior reviewed

1. `strict` and `bounded_or` now call `ts_rank(search_vector, query, 2)` instead of unnormalized `ts_rank(search_vector, query)`.
2. `search_vector` is now generated as weighted title/body vector:
   `setweight(to_tsvector('russian', title), 'A') || setweight(to_tsvector('russian', content), 'D')`.
3. `score_unit` labels were updated to `postgres_ts_rank_weighted_len2_v1`.
4. Migration repeat validation was updated for the weighted generated expression.
5. The migration no longer contains a dead `DROP INDEX IF EXISTS` for `ix_app_ai_kb_chunks_fts_russian`; the pre-existing simple FTS index is not touched.
6. PostgreSQL tests now recreate only the generated test column in the dedicated `*test*` schema and add behavior checks for concise-title and controlled-length title ranking.
7. Ranking-quality evidence artifact was added; benchmark, concurrency, migration registry, and A14 documentation were refreshed.

## ACL/security invariant check

Reviewed current code paths and tests. The following remain intact:

- anonymous retrieval returns no rows before SQL execution;
- SQL ACL remains a pre-LIMIT prefilter in PostgreSQL retrieval statements;
- returned articles are revalidated through authoritative KB state as the current user;
- indexed document hash must exactly match authoritative current content/metadata hash;
- chunks are joined to their own document by `document_id`, preventing hash inheritance across orphan rows with the same article id;
- metadata visibility is checked again before payload construction;
- SQL/query construction continues to use bound parameters for user query text and tokens;
- exact-identifier regex construction continues to use `re.escape` and fixed boundary classes;
- template auto-delivery remains on the separate integer confidence contract and is not exposed to raw `ts_rank` units;
- PostgreSQL retrieval errors fall back to the Python scorer rather than bypassing ACL;
- runtime remains default-off behind `AI_KB_PG_HYBRID_FTS_ENABLED`.

No removed security validation was found in the diff. Git history for the touched implementation files was inspected (`551151b4`, `89e2709a`, `2c89bd0d`, `d7411e33`, `cd5af8b4`, `530a2463`, `ed222b27`, `c2d45aaa`); the current diff does not revert those hardening commits.

## Ranking-quality evidence reviewed

Predeclared adversarial probe `a14_ranking_quality_probe.py` result:

- plain unweighted `ts_rank`: **1/4** cases passed;
- unweighted `ts_rank` with length normalization 1 or 2: **3/4**;
- weighted `ts_rank(..., 2)`: **4/4** and selected;
- weighted `ts_rank_cd` remained expensive in the broad-query cost profile and failed the controlled-length title case.

Important limitation: the selected ranker's equal-length title margin is small (**0.01315789 vs 0.01292555**). The probe is a crafted rejection test, not representative quality acceptance. A production enablement decision still requires an independent representative corpus with frozen expected ordering/relevance labels.

## Findings

### Medium residual — representative ranking acceptance is still missing

The four-case probe rejects clearly bad contracts, but it is tiny and adversarial rather than representative. The selected weighted normalized ranker is therefore a prototype contract, not a proven production ranking policy.

Status: **accepted prototype limitation**, documented in `A14_KB_FTS_RETRIEVAL.md`; must remain release-gated.

### Medium residual — migration availability cost remains unmeasured

The stored generated column rewrites/populates existing rows and both indexes use plain `CREATE INDEX`. Even though this diff does not newly introduce that migration shape, changing the generated expression does not close the lock/space/write-amplification gate.

Status: **existing release gate**, documented in the migration registry and A14 documentation.

### Low residual — preexisting-column expression validation is fragment-based

The migration intentionally fails rather than silently reusing an incompatible preexisting `search_vector`, but validation uses ordered-agnostic fragments rather than exact semantic comparison. This is acceptable for a conflict guard because the normal path creates the migration-owned column itself, yet it is not a proof that every handcrafted lookalike expression is equivalent.

Status: **accepted low residual** for prototype; production runbook should require a clean migration-owned column or manual DBA resolution.

### Low residual — PostgreSQL tests use a persistent dedicated test schema

The test fixture drops/recreates only `search_vector` inside a schema whose name must contain `test`; the schema is already disposable because existing tests truncate its rows. This is consistent with the established test contract, but it must never be pointed at a shared/non-disposable schema.

Status: **accepted test-infrastructure limitation**; no production path affected.

## Verification evidence available at review time

- Focused tests: **77 passed** (`test_ai_kb_retrieval.py`, `test_ai_kb_retrieval_pg.py`, `test_ai_new_tools.py`).
- Expanded tests including KB cache/address-book consumers: **154 passed**.
- Migration rehearsal on isolated local PostgreSQL: fresh/repeat `scope=all`, `scope=app`, `scope=chat`, `0186 -> 0187 -> downgrade -> re-upgrade`: **PASS**, `a14migbcd9fd7933`, 14.2s.
- Fixed synthetic quality benchmark: PostgreSQL Hit@1/Hit@3 **1.0**, false positives **0**, avg **20.434 ms**; Python fallback Hit@1/Hit@3 **0.75**, false positives **0**, avg **29.484 ms**.
- Same-shape concurrency/memory probe at 5,000 articles / 35,000 chunks: throughput **5.228/18.726/45.224 ops/s** at concurrency 1/4/8; p95 **499.684/504.412/521.323 ms**; cold authoritative warm lookup **570.455 ms**; RSS delta **31.316 MiB**.
- Compile checks and `git diff --check`: PASS.

## Coverage limits

This review did not use production data, production migration, a production-like PostgreSQL contour, multi-worker contention, or paid/provider calls. It did not independently re-run every historical A11/A14 gate. It is focused on the current weighted normalized ranking diff and its direct callers.
