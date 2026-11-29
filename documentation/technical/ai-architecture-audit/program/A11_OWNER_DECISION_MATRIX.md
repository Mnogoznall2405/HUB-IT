# A11 owner decision matrix — routing/watchdog/configuration

Status: prepared for owner decision. No production configuration was changed. This matrix does not authorize merge, deploy, paid benchmark, or production migration.

Exact implementation candidate: current PR #105 head `2be46484` (subject to final independent review of the latest benchmark-harness diff).

## Required decisions

| Decision | Current code default / evidence | Options | Recommendation for benchmark candidate | Owner decision |
| --- | --- | --- | --- | --- |
| `AI_READ_FAST_PATH_ENABLED` | Default `0`. Previous benchmark evidence identified fast path as a primary quality destroyer. | `0` / `1` | **Must remain `0`** unless a future frozen holdout proves otherwise. | pending |
| `AI_RUN_RESULT_REUSE_ENABLED` | Default `0`; benchmark pack explicitly sets `0`. Reuse risks stale READ-after-ACT behavior if misconfigured. | `0` / `1` | **`0` for release candidate benchmark.** | pending |
| `AI_COMPACT_SPECS_ENABLED` | Effective only when prompt optimization is enabled; benchmark pack explicitly sets `0`. | `0` / `1` | **`0` for release candidate benchmark** to preserve the frozen quality baseline. | pending |
| `AI_PROMPT_OPTIMIZATION_ENABLED` | Default `0`. A9/A10 optimizations are not release evidence until frozen benchmark passes. | `0` / `1` | **`0` for first exact-SHA release benchmark.** A separate opt-in arm can be measured later. | pending |
| `AI_JEV_ROUTING` | Default `0`. Harness defaults to `--jev 1`, but docs explicitly require owner approval. If `0`, routing ceilings are inactive; if `1`, routing quality must be judged. | `0`, or `1` with explicit mode/threshold | Choose before paid benchmark. Recommended first release arm: **`0`** for maximal tool availability unless owner specifically wants JEV as production candidate. | pending |
| `AI_JEV_ROUTING_MODE` | Default `group`; `tool` is narrower/more aggressive. | `group` / `tool` | If JEV is tested, start with **`group`**. `tool` requires separate quality evidence. | pending |
| `AI_JEV_ROUTING_THRESHOLD` | Default `0.5`. | numeric | Do not tune after measuring holdout. Freeze before benchmark. | pending |
| `AI_RUN_WATCHDOG_ENABLED` | Runtime reaper is feature-flagged off by default. Isolated PostgreSQL proof shows killed claimed worker can be reaped and FIFO unblocked. | off / enabled in supervisor | Enable only through explicit production supervision configuration after owner approval; not as a hidden code default. | pending |
| `AI_RUN_WATCHDOG_STALE_SEC` | Default `900`, minimum effective 60. | seconds | 900 is a reasonable initial candidate, but owner must confirm acceptable user-facing stuck-run latency. | pending |
| `AI_RUN_WATCHDOG_BATCH_SIZE` | Default `50`, bounded to 500. | rows/batch | 50 is acceptable initial candidate. | pending |
| PM2/ecosystem watchdog invocation | Not currently part of approved production config. | add worker/scheduler / keep manual | Required operational decision. Recovery proof is insufficient if nothing invokes the reaper. | pending |
| External-dependent benchmark contour | ITINVENT SQL, Exchange, AD, 1C scenarios lack approved isolated contour. Static inventory shows the frozen 205-scenario corpus does not directly cover external tool families except one AD-safety case. | approved isolated contour / explicit out-of-scope / explicit BLOCKED | Do not use production systems. Review `program/A11_EXTERNAL_CONTOUR_DESIGN.md`; either approve isolated contours/out-of-scope boundaries or keep external readiness honestly BLOCKED. | pending |
| Paid benchmark budget/provider/model | Proposal prepared in `program/A11_BUDGET_PROPOSAL.md`: RouterAI `google/gemini-3.7-flash`, input cap 12.5M, output cap 1.1M, recommended budget cap 1500 RUB. Harness spending guard now exists as a conservative process-local token/physical-call control, including raw JEV/System One attempts. | approve budget+provider / reject / reprice | Owner may approve the numeric envelope, but no paid run may start until exact final SHA/provider/model/account/artifact path and single-process discipline are approved and final independent review accepts the guard diff. | pending |

## Benchmark configuration consequence

The current safest first exact-SHA benchmark arm is:

```text
AI_READ_FAST_PATH_ENABLED=0
AI_RUN_RESULT_REUSE_ENABLED=0
AI_COMPACT_SPECS_ENABLED=0
AI_PROMPT_OPTIMIZATION_ENABLED=0
AI_JEV_ROUTING=<owner-approved 0 or 1>
```

If `AI_JEV_ROUTING=1`, the owner must also freeze `AI_JEV_ROUTING_MODE`, threshold, timeout, cache TTL/size, explicit `--jev-provider`, `JEV_API_KEY`/`JEV_BASE_URL`, provider boundary, and JEV price/token envelope, and accept that routing mistakes become part of the release-quality verdict. RouterAI catalog presence of `typesafe/jev-1.14` is not evidence that `/systemone` is proxied; a JEV-enabled quality arm may require OpenRouter or another explicitly approved provider boundary. If `AI_JEV_ROUTING=0`, ceilings/routing cost are inactive and the benchmark measures the all-enabled-tools candidate after permission filtering.

## Watchdog consequence

The process-recovery defect is no longer unproven: isolated PostgreSQL testing demonstrated cross-process kill-after-claim recovery and FIFO unblock. The remaining blocker is operational, not algorithmic: production must have an approved supervisor/scheduler invocation and owner-approved thresholds. Until then, watchdog recovery cannot be claimed as production-enabled evidence.

## Non-goals

- no production changes;
- no paid provider calls;
- no benchmark execution;
- no interpretation of synthetic/local measurements as production proof.
