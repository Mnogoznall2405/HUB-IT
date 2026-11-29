# A11 paid benchmark budget proposal

Status: **PROPOSAL / OWNER APPROVAL REQUIRED**. This document does not authorize paid provider calls or benchmark execution.

Prepared for PR #105 exact head `cae317fd`, frozen 205-scenario corpus, recommended first arm `AI_JEV_ROUTING=0`.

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

## Mandatory pre-run control gap

The current harness supports provider retries and fail-fast after consecutive provider failures, but does **not** expose a hard `--max-input-tokens`, `--max-output-tokens`, `--max-llm-calls`, or cost-cap control. Therefore the 1,500 ₽ budget is not yet technically enforceable.

Before any paid run, implement and verify a harness-level spending guard that:

1. tracks actual provider usage when present;
2. uses conservative per-call static bounds before each new paid call;
3. stops before a call that could cross the approved input/output/call cap;
4. records a structured `budget_aborted` result rather than silently truncating;
5. treats missing usage conservatively;
6. does not retry indefinitely inside the approved cap;
7. is covered by deterministic tests without paid provider calls.

## Configuration boundary

This proposal assumes `AI_JEV_ROUTING=0`. If the owner instead chooses `AI_JEV_ROUTING=1`, JEV routing calls and the JEV model price card must be separately approved and added to the budget. The JEV cost is not included here.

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
Execution allowed only after harness spending guard is implemented and tested
```

No paid benchmark should run until this decision and the harness guard are both complete.
