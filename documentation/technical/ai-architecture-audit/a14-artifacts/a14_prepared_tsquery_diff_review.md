# A14 prepared tsquery remediation review

## Root cause

The broad `bounded_or` latency regression was caused by PostgreSQL prepared-statement generic plan selection, not by the trigram fallback and not by a missing FTS index.

On the retained actual-shape synthetic database, a simplified prepared broad query showed the reproducible transition:

- executions 1-5: about 21-28 ms;
- execution 6 and later: about 457-460 ms.

The post-transition generic plan kept `to_tsquery(..., $1)` as a parameterized expression in the bitmap index condition, heap recheck, and `ts_rank` call. Because the complex OR-of-ANDs tsquery was no longer treated as a one-time query constant, PostgreSQL evaluated it repeatedly while scanning/ranking 3,501 matching chunks.

Scalar subqueries force the tsquery expressions into InitPlan nodes. The same prepared shape then remained about 20-22 ms after the generic-plan transition.

## Implementation diff

`strict` and `bounded_or` now wrap `plainto_tsquery`/`to_tsquery` in SQLAlchemy scalar subqueries. The query text remains parameterized; no string interpolation, ACL change, ranking-contract change, migration, or new dependency was introduced.

## Verification

- Expanded focused gate: 154 passed.
- Fixed synthetic ranking benchmark: PostgreSQL Hit@1/Hit@3 1.0, false-positive negative control 0.
- Same-shape synthetic corpus: 5,000 articles / 35,000 chunks / 96 mixed operations per level.

| concurrency | throughput before | throughput after | p95 before | p95 after |
|---:|---:|---:|---:|---:|
| 1 | 5.228 ops/s | 27.197 ops/s | 499.684 ms | 59.684 ms |
| 4 | 18.726 ops/s | 81.332 ops/s | 504.412 ms | 77.194 ms |
| 8 | 45.224 ops/s | 107.451 ops/s | 521.323 ms | 111.033 ms |

Broad-query latency is now stable instead of jumping after the prepared-statement generic-plan transition: about 56-60 ms at concurrency 1 in the same-shape probe.

`a14_actual_shape_explain_result.json` confirms that the runtime plan uses the FTS GIN index and InitPlan scalar tsquery evaluation. ACL and authoritative revalidation remain outside the ranking contract and were not weakened.

## Remaining limitations

- Evidence is still synthetic and local, not production-shaped or production data.
- The scalar subquery is rendered twice in the compiled SQL, producing two cheap InitPlans; this is intentional simplicity in the current SQLAlchemy version because native MATERIALIZED CTE support is unavailable.
- Broad queries still rank thousands of matching chunks, so residual latency scales with corpus breadth and content distribution.
- Representative independent ranking-quality acceptance, production-like planner/concurrency evidence, migration lock/space cost, cold-cache memory behavior, and attachment immutability remain open release gates.
