# A14 template score contract — focused differential review

## Scope

Reviewed the uncommitted diff touching:

- `WEB-itinvent/backend/ai_chat/retrieval.py`
- `WEB-itinvent/backend/ai_chat/service.py`
- `tests/test_ai_new_tools.py`

Security-relevant behavior: automatic KB template file delivery can have real user-visible side effects. The review focuses on whether non-portable retrieval scores can be interpreted as the legacy integer auto-send confidence contract.

## Baseline and blast radius

Before the diff, `_can_auto_send_template` accepted any candidate score as an integer-like value and applied the `12/+8` rule without checking `score_unit`. A future PostgreSQL template retriever using `postgres_ts_rank_weighted_len2_v1` or `postgres_word_similarity_sum_v1` could therefore be auto-send eligible even though those values are ordering/debug signals, not the integer template confidence contract.

The only production-code caller is the context-preparation path that stores `template_delivery_allowed`; that flag is later used before template delivery. The current retrieval implementation still emits only the Python template scorer for template candidates, so this diff does not intentionally change current valid behavior.

## Findings

No critical or high-confidence security regression found in the diff.

The diff reduces misuse risk:

- `TEMPLATE_INTEGER_CONFIDENCE_UNIT` centralizes the producer contract in `retrieval.py`.
- `_can_auto_send_template` now fails closed when any candidate has a missing/wrong `score_unit` or a non-exact-`int` score, including `float` and `bool` values.
- The `12/+8` comparison now operates only on values conforming to `template_integer_confidence_v1`.

## Verification

- New focused regression test initially failed before the fix and passes after it.
- `tests/test_ai_new_tools.py`: **35 passed**.
- Expanded focused gate with PostgreSQL enabled: `tests/test_kb_service_cache.py tests/test_address_book_service.py tests/test_ai_kb_retrieval.py tests/test_ai_kb_retrieval_pg.py tests/test_ai_new_tools.py` — **158 passed**.
- `git diff --check`: PASS.

## Limits

This is a focused diff review, not a full audit of template delivery. It does not calibrate PostgreSQL retrieval scores or approve PostgreSQL template retrieval. A future non-integer scorer still requires an explicit calibrated confidence design before it can participate in auto-send. Filesystem attachment integrity, ACL revalidation, and primary-attachment checks were reviewed in prior artifacts and were not re-audited here.
