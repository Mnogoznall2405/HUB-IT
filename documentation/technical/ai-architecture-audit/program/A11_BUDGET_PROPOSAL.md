# A11 paid benchmark budget proposal

Status: **PROPOSAL / OWNER APPROVAL REQUIRED**. This document does not authorize paid provider calls or benchmark execution.

Prepared for the frozen 205-scenario corpus and updated for current PR #105 head `2be46484`; recommended first arm remains `AI_JEV_ROUTING=0`.

## Price card

Public RouterAI price card checked for `google/gemini-3.7-flash`:

- input: **80 ₽ / 1M tokens** on the page rounded display; aggregator-normalized value observed in search result: **80.14 ₽ / 1M**;
- output: **401 ₽ / 1M tokens** on the page rounded display; aggregator-normalized value observed in search result: **400.68 ₽ / 1M**;
- source: `https://routerai.ru/models/google/gemini-3.7-flash`;
- prices may change and must be re-checked immediately before the approved run.

This proposal uses normalized values `80.14` and `400.68` ₽/1M for conservative arithmetic.

## Evidence base for token envelope

The exact 205-scenario run has not been executed on PR #105, so there is no exact measured envelope. The proposal uses two transparent bounds:

1. **Measured-scaled estimate** from the previous real RouterAI unoptimized configuration A:
   - 16 scenarios;
   - 45 LLM calls;
   - 213,982 input tokens;
   - 18,861 output tokens.
2. Frozen corpus shape:
   - 205 scenarios;
   - 233 total user turns/runs: dev 160, holdout 73.

Naive per-turn scaling of configuration A gives:

- approximately **655 LLM calls**;
- **3,116,113 input tokens**;
- **274,663 output tokens**;
- estimated cost at the price card: **~360 ₽**.

This is not a safe approval cap by itself: the frozen corpus is broader, includes multi-turn scenarios, uses a newer candidate, and provider retries may repeat work.

## Recommended approval envelope

Recommended owner-facing approval envelope:

| Item | Value |
|---|---:|
| input token cap | **12.5M tokens** |
| output token cap | **1.1M tokens** |
| expected maximum cost at current price card | **~1,440 ₽** |
| recommended numeric budget cap | **1,500 ₽** |
| provider/model | RouterAI `google/gemini-3.7-flash` |
| benchmark configuration | first arm with `AI_JEV_ROUTING=0` |
| provider retry assumption | harness default one retry for provider-only failures |
| artifact path | owner-approved immutable path outside production |

Rationale: the cap is approximately 4x the measured-scaled estimate. This covers corpus/complexity uncertainty and one full retry reserve while remaining far below the theoretical static worst case.

## Theoretical static worst case

Runtime defaults bound, but do not conveniently price, the worst case:

- 233 user turns;
- up to 6 tool rounds per run, plus initial/final calls in degraded paths;
- default per-call input budget up to 32k tokens;
- default `bot.max_tokens` 2000.

If every turn were retried once, the crude static upper bound is approximately:

- **119.296M input tokens**;
- **7.456M output tokens**;
- **~12,548 ₽** at the current price card.

This is not an expected cost, but it demonstrates why budget approval alone is insufficient: the harness must have a technical token/call spending guard before any paid run.

## Mandatory pre-run technical control

The harness now exposes mandatory `--max-input-tokens`, `--max-output-tokens`, and `--max-llm-calls` controls for paid runs. Enforcement is at physical provider-attempt boundaries: OpenAI-compatible completion calls and raw JEV/System One HTTP attempts are conservatively reserved before network egress and reconciled from actual usage when available. Missing/zero usage, retries, transport failures, and interrupted streams are conservatively charged. Durable ledger and resume controls are intended to prevent silent spend reset.

This makes the token/call envelope technically enforceable as a conservative process-local control, but it is still **not** a direct currency cap. Provider-side hard spend limits remain desirable defense-in-depth, and the owner still must approve the exact provider/model/account/artifact path before any paid run.

## Configuration boundary

This proposal assumes `AI_JEV_ROUTING=0`. JEV/System One attempts are now technically included in the same token/physical-call guard, but JEV cost is still not included in this numeric envelope. If the owner instead chooses `AI_JEV_ROUTING=1`, the JEV provider/model price card, explicit `JEV_API_KEY`/`JEV_BASE_URL`, routing mode/threshold, and additional token envelope must be separately approved. RouterAI catalog availability alone is not evidence that `/systemone` is proxied; a JEV-enabled quality arm may require a different approved provider boundary.

## Approval decision requested

Owner is asked to approve or reject:

```text
Provider: RouterAI
Model: google/gemini-3.7-flash
Budget cap: 1500 RUB
Input cap: 12.5M tokens
Output cap: 1.1M tokens
JEV routing: 0 for first exact-SHA arm
Artifact path: <owner-approved immutable path>
Execution allowed only after owner approval of exact final SHA, provider/model/account, artifact path, immutable command lines, and single-process operating discipline
```

No paid benchmark should run until this owner decision is complete and the final guard diff has independent review acceptance.
