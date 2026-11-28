# A14 authoritative KB cache differential security review

Scope: A14 diff adding version-aware reuse for `KnowledgeBaseService.get_articles_by_ids` / `get_article`, strengthening JSON document version probes, and adding focused cache regression tests.

Risk classification: **HIGH** because the cache is in the authoritative ACL/content freshness path for KB retrieval and template delivery.

## Baseline and blast radius

Affected production-shaped paths:

- AI retrieval authoritative revalidation through `kb_service.get_articles_by_ids`;
- template/article authorization through `kb_service.get_article`;
- SQLite development fallback and PostgreSQL application JSON storage version probes;
- the pre-existing address-book cache, because it consumes the same opaque version marker API.

No public API contract changes were made. Version markers remain opaque strings.

## Security analysis

Positive invariants in the diff:

- cache use is limited to read-only article lookup paths;
- write paths continue to use uncached `_load_articles()` and `_save_articles()` invalidates the in-process cache;
- cross-process invalidation uses a store-level document probe on every lookup;
- probe exceptions bypass the cache instead of falling back to a TTL;
- PostgreSQL and SQLite list markers include row count and monotonic max row id, so an identical delete+insert rewrite changes the marker even within timestamp resolution;
- cached articles are deep-copied before normalization/return, so caller mutation cannot poison shared cached content;
- SQLite probe errors now propagate instead of being indistinguishable from an absent document. The KB layer treats those errors as probe failure and bypasses cache; the address-book layer retains its existing explicit TTL fallback.

Race assessment: a probe/load race can mislabel a newly loaded snapshot with an older probe value for at most that cache entry. The next lookup probes again and mismatches after the write commits, so this does not create a stable stale-security state. Serving the old version when a write commits after the probe is linearizable with the probe time and is equivalent to the pre-existing direct-read race.

## Findings

No critical/high fail-open finding was identified in the reviewed diff.

Residual non-authorizing risks:

1. **Cold reads remain O(KB size).** The first lookup after every KB write still rereads/deserializes the full collection. This is a latency/availability tradeoff, not a correctness failure.
2. **Persistent memory cost is unmeasured.** Versioned reuse intentionally retains one parsed copy of the KB per worker process. This follows the existing address-book pattern, but production worker memory must be measured before enablement.
3. **Probe cost remains per lookup.** At 5,000 synthetic rows the probe averaged about 2.7 ms locally. This is acceptable relative to the prior 230+ ms full reread but still needs production-distribution evidence.

## Verification evidence

- `tests/test_kb_service_cache.py`: **4 passed**, covering warm reuse, external version invalidation, probe-failure bypass, caller-mutation isolation, and SQLite identical-rewrite version change.
- Combined focused regression: **151 passed** across KB cache, address book, A14 retrieval, PostgreSQL retrieval, and AI tool tests.
- Local isolated PostgreSQL synthetic benchmark: batch revalidation at 5,000 articles improved from about 236-239 ms average to about 3.6-4.0 ms cache-warm; single-shot cold reads remained about 144-298 ms depending on batch/cache state.

Coverage limits: synthetic local PostgreSQL only; no production data, production concurrency, memory profiling, or production deployment evidence.
