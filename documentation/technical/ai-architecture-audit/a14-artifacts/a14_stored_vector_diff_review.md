# A14 stored-vector retrieval diff review

## Scope

Reviewed the branch-local diff touching `retrieval_interface.py`, migration `20261129_0187`, PostgreSQL retrieval tests, and synthetic benchmark/probe artifacts. This was a focused differential review, not a full repository audit.

## Findings

No critical or high-confidence security regression was found in the reviewed diff.

Residual risks:

1. **Medium operational risk — migration lock/rewrite cost.** Adding a stored generated column rewrites `app.ai_kb_chunks` and plain index creation blocks writes. This remains release-gated and must be measured/runbooked before production migration.
2. **Medium quality risk — ranking semantics changed.** `ts_rank` is not `ts_rank_cd`; the fixed synthetic benchmark preserved Hit@1/Hit@3 1.0 and zero false positives, but production-distribution ranking quality is not proven.
3. **Low/medium maintainability risk — migration-only column.** `search_vector` is intentionally absent from the portable ORM model and referenced as a PostgreSQL-only literal. A missing/outdated migration makes the hybrid query fail; the adapter catches that error and falls back to the existing Python scorer rather than weakening ACL.
4. **Residual performance risk.** The remediated broad-query p95 improved to about 0.5s at 35k synthetic chunks, but the remaining tail appears dominated by trigram/exact fallback paths and production-like concurrency is still unproven.

## Security invariants checked

- SQL ACL prefilter logic was not changed.
- Authoritative KB revalidation and exact hash comparison were not changed.
- Template retrieval/delivery paths were not changed.
- `AI_KB_PG_HYBRID_FTS_ENABLED` remains default-off.
- The generated vector is derived only from `title` and `content` already stored in the same chunk row; it does not add a new secret/data flow.
- Ranking/index changes do not bypass document-level hash validation or user visibility checks.

## Verification evidence

- Focused gate: 75 passed.
- Fixed synthetic benchmark: PostgreSQL Hit@1/Hit@3 1.0, zero false positives.
- Alembic rehearsal: fresh/repeat upgrade plus downgrade/re-upgrade passed on isolated PostgreSQL.
- Same-shape synthetic concurrency probe improved throughput from 0.362/1.343/1.913 to 5.172/18.554/51.438 ops/s at concurrency 1/4/8.

## Coverage limits

No production data, production database, multi-worker deployment, or real PostgreSQL configuration was used. This review does not make A14 production GO.
