# A14 attachment integrity differential review

Scope: uncommitted diff in `WEB-itinvent/backend/services/kb_service.py`, `WEB-itinvent/backend/ai_chat/retrieval.py`, and `tests/test_kb_service_cache.py`. This is a focused self-review, not independent human review.

## Security-relevant changes

1. New KB attachments now store a SHA-256 digest of the exact uploaded bytes.
2. `get_attachment` fails closed when:
   - digest metadata is missing or malformed;
   - size metadata is missing/non-integer or does not match the file;
   - file digest does not match metadata.
3. Successful resolution exposes `integrity_verified=True` after validation.
4. Retrieval index content hash now includes attachment digest metadata, so digest metadata changes participate in authoritative revalidation/index staleness detection.
5. Regression tests cover valid digest resolution, binary tampering, missing digest, and size mismatch.

## Findings

No critical/high fail-open found in this diff.

Positive controls preserved:

- path traversal/arbitrary file read protections remain unchanged;
- article lookup and ACL checks still occur before attachment resolution;
- anonymous/template delivery behavior remains fail-closed through existing callers;
- no new dependency, service, database, or infrastructure was introduced;
- no write operation was added to the READ path.

Residual risks and limits:

1. The digest is stored in the same authoritative KB metadata document as the attachment row. It detects file-only substitution or stale metadata/file mismatch; it does not protect against an attacker who can already modify both authoritative KB metadata and files.
2. Validation is not an atomic filesystem snapshot. A local attacker racing file replacement between digest validation and caller read/extraction is outside the proven guarantee. The trusted boundary remains the server filesystem plus local filesystem permissions.
3. Existing pre-contract attachments without `sha256` now fail closed. This is intentional secure behavior, but production adoption requires an owner-approved inventory/backfill/remediation runbook before merge/enablement.
4. Digest validation adds bounded file-read CPU/I/O cost before extraction or delivery. Attachments are capped at 64 MB; no production performance measurement exists yet.
5. Tests use an in-memory/local temporary service and do not prove behavior under concurrent filesystem mutation.

## Blast radius

Direct callers of `kb_service.get_attachment` include KB attachment extraction during indexing, KB tools, template candidate revalidation, and automatic template file delivery. All callers already treat `None` as unavailable/fail-closed. No caller depends on `integrity_verified` being absent.

## Verification

- `tests/test_kb_service_cache.py`: 7 passed.
- Expanded focused gate with PostgreSQL tests: 157 passed.

Conclusion: suitable as prototype security hardening, not production GO. Production adoption still requires legacy attachment inventory/backfill, filesystem permission review, and independent human review.
