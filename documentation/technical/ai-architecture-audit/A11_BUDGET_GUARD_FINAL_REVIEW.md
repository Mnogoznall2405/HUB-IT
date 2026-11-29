# A11 budget guard independent-review record

Date: 2026-11-29. Current scope: PR #105 benchmark spending guard through `c7ae5ee3`. No paid calls, production systems, external systems, or migrations were used.

## Verdict

Independent follow-up review of the final guard diff found **no remaining critical or high findings** in the approved `a9_real_run.py` benchmark path. The guard is materially stronger than the initial logical-call wrapper, but it remains a conservative process-local token/physical-attempt control, not a direct currency guarantee. Paid execution remains blocked on owner approval of exact final SHA, immutable commands, provider/model/account, artifact paths, and operational single-process discipline.

## Confirmed remediations

- Physical `chat.completions.create` interception covers shared-client retries, schema fallback, streaming/plain fallback, memory/planner/summarizer, and vision/text paths using that SDK method.
- Raw JEV/System One `POST /systemone` attempts are intercepted separately without double-counting OpenAI SDK transport. Paid `--jev 1` requires explicit `--jev-provider`, `JEV_API_KEY`, and `JEV_BASE_URL`; mixed main/JEV provider topology can therefore be measured only as an explicitly approved configuration.
- Missing/zero usage is conservatively charged instead of becoming free. Streaming usage is reconciled after consumption; interrupted/failed attempts retain conservative reservations.
- Input/output/physical-call caps are mandatory for paid runs.
- Paid runs require a clean exact-SHA worktree, explicit readable `--env`, explicit approved `--out` outside the worktree or in an ignored scratch/artifacts path, and strict HTTPS exact-host `/api/v1` endpoint validation without userinfo, query, fragment, or non-default port.
- Inherited provider/model/routing environment is scrubbed. Later `load_dotenv` and `dotenv_values` reads are disabled before shared/backend imports; a probe with malicious root `.env` model/base values confirmed that the guarded completion path retained the approved model.
- Cross-provider fallback variables in the explicit dotenv are refused rather than silently removed. Budget-sensitive `--set` overrides remain refused.
- Effective chat/mail/markdown/act/ocr/doc_convert models, effective endpoints, non-secret provider/JEV key fingerprints, feature flags, corpus/seed/code hashes, budget bounds, and run-selection parameters are included in the effective-configuration fingerprint.
- Initial zero ledger is written before the first paid attempt. Artifact/ledger writes are atomic and fsynced. Ledger and artifact share `budget_run_id` plus configuration fingerprint; resume requires matching lineage/fingerprint, caps, reservation bounds, untripped ledger, and monotonic artifact/ledger budget consistency.
- JEV errors are classified separately, make scenario outcome degraded rather than clean, are visible as `jev_fallback`, and are not reused as clean completed measurements on resume.
- Tiny-cap integration probes aborted before provider network egress for both main-completion and JEV paths. No real paid provider call was performed.

## Residual limitations / acceptance constraints

1. Guard mutations and ledger writes are protected by process-local locks. Cross-process duplicate execution remains outside the guard and is prohibited by the operating procedure.
2. Input reservation is conservative serialized-request sizing, not a provider-tokenizer mathematical upper bound. Hidden provider cache/reasoning/plugin usage cannot be independently proven.
3. Token/call caps are not a currency cap. Provider-side hard spend limit remains required defense-in-depth where available.
4. Resume still has a narrow crash-window limitation: reusable entries are loaded into memory before the first resume dump, so a crash in that window can lose artifact rows and cause already completed scenarios to be repeated, although ledger spend is not reset.
5. HTTP error taxonomy remains partly message/regex-based rather than fully structured by provider exception type.
6. Legacy live benchmark scripts outside the approved pack remain paid-capable and unguarded. They are explicitly not approved entry points for the A11 campaign and must not be used without separate guard/review.
7. Automated deterministic tests cover guard primitives, missing usage, stream behavior, and parallel accounting. End-to-end tiny-cap, endpoint, env-isolation, lineage, and JEV probes are manual harness evidence, not a complete crash/retry/concurrency matrix.

## Acceptance consequence

These limitations do not invalidate the approved-path guard, but they prevent treating it as a financial or distributed-systems proof. The first approved benchmark arm should remain `--jev 0` unless the owner explicitly approves a JEV provider boundary, model/price envelope, routing mode/threshold, and quality evaluation. Any corpus or contour change that can trigger parallel vision or a new provider transport requires re-review before execution.
