# A11 budget guard final independent-review record

Date: 2026-11-29. Scope: PR #105 benchmark spending guard through `416ce05f`. No paid calls, production systems, external systems, or migrations were used.

## Verdict

The first approved `--jev 0` benchmark arm is materially safer; optional JEV-enabled measurement now also has physical System One budget enforcement than the initial logical-call guard, but the guard is still not a direct currency guarantee. It is a conservative process-local token/physical-call control for synchronous OpenAI-compatible completion calls. Paid execution remains blocked on owner approval and final exact-SHA review.

## Confirmed remediations

- Physical `chat.completions.create` interception covers shared-client retries, schema fallback, streaming/plain fallback, memory/planner/summarizer, and vision/text paths using that SDK method.
- Missing/zero usage is conservatively charged instead of becoming free.
- Streaming usage is reconciled after consumption; interrupted streams retain full reservation.
- JEV/System One raw HTTP attempts are included in the same guard without double-counting OpenAI SDK calls; paid `--jev 1` is technically budgeted, though the first approved arm remains `--jev 0` pending routing-quality decision.
- Input/output/call caps are mandatory for paid runs.
- `--set AI_JEV_ROUTING=1` and provider/model/credential/URL overrides are refused.
- Inherited provider credentials are scrubbed; explicit readable `--env` is required.
- Provider endpoint host is checked for the selected provider.
- Artifact and budget-ledger writes are atomic; initial artifact exists before the first paid attempt.
- Missing/corrupt artifact or stale ledger is fail-closed rather than silently resetting spend.
- Tiny-cap integration probes aborted before a provider network call and wrote durable ledger state.

## Residual limitations / acceptance constraints

1. Guard mutations and ledger writes are protected by process-local locks, with a deterministic parallel begin/finish regression test. Cross-process duplicate execution remains outside the guard and is prohibited by the operating procedure.
2. Input reservation is conservative serialized-request sizing, not a provider-tokenizer mathematical upper bound. Hidden provider cache/reasoning/plugin usage cannot be independently proven.
3. Token/call caps are not a currency cap. Provider-side hard spend limit remains required defense-in-depth where available.
4. Enforcement is process-local. The approved procedure must run exactly one process per split and must not reuse/delete ledgers to reset spend.
5. Resume validates core immutable fields and caps, but not a complete effective-configuration fingerprint.
6. Current automated tests cover guard primitives, parallel accounting, and probes, not every crash/retry/concurrency integration matrix.

## Acceptance consequence

These limitations do not justify changing the approved first arm after measurement. They mean the paid benchmark remains BLOCKED until the owner accepts the exact final SHA, immutable commands, provider/model/account, artifact paths, and operational single-process discipline. Any corpus or contour change that can trigger parallel vision requires re-review before execution.
