# Benchmark harness architecture (v0) — HUB Assistant intelligence program

Status: scaffolding, pre-implementation. Implements the measurement discipline fixed in `documentation/hub-assistant/HUB_ASSISTANT_INTELLIGENCE_BENCHMARK.md` and the evidence ledger (R3/R4/R5 convergent: measurement precedes optimization). Date: 2026-12-08.

## What the harness measures

The intelligence chain: user request -> context assembly -> model reasoning -> tool selection -> execution -> verification -> answer. System under test = OpenCode shim runtime + instructions/skills + tool schemas + model + (fixture or real) MCP servers. Grading = end-state, deterministic-first, never narrative.

## Two-tier environment strategy (decision after boot investigation 2026-12-08)

**Tier 1 — fixture stack (build first):** standalone OpenCode shim + fixture MCP servers implementing the HUB tool contract over synthetic data + thin fixture LLM-gateway passthrough. Deterministic, fast, no external service deps, no production data. Legitimate per tau-bench practice: the environment is a controlled fixture; what is measured is agent behavior. Blocks: none except provider key for live model runs.

**Tier 2 — full backend boot (deferred, bounded):** production backend headless on sqlite fixtures. INVESTIGATION STATE: `uvicorn backend.main:app` with `APP_ENV=development` + sqlite URLs + all documented job flags disabled (LDAP_*, WAREHOUSE_1C_CATALOG_SYNC_ENABLED, ADDRESS_BOOK_SYNC_ENABLED, MFU_*, MAIL_NOTIFICATION_*, EVENT_LOOP_WATCHDOG) starts the process but never reaches the `print(f"Starting ...")` line in the startup sequence — something awaited before it blocks indefinitely without error (candidates: `network_monitor_service.start()`, inventory warmups, 1C COM bridge warmup which is UNGATED and retries with fresh connections). Continuation task: trace the awaits between warmup creation and the print; either add a `HUB_BENCHMARK_FIXTURE=1` profile that skips network-dependent warmups, or accept Tier 1 permanently for agent-behavior measurement (backend correctness is covered by existing pytest e2e). Do not delete `C:/Temp/auditfix/bench_runtime/boot_probe*.py` evidence.

## Harness components (scripts/benchmark/)

```
scripts/benchmark/
  HARNESS_DESIGN.md          — this file
  README.md                  — how to run
  fixtures/
    data/                    — synthetic corporate corpus (employees, equipment, docs, mail)
    mcp_hub_fixture/         — fixture MCP server implementing HUB read tool contract
    mcp_docs_fixture/        — fixture local-docs MCP (workspace files)
  harness/
    shim_runner.py           — boot standalone opencode shim, broker-shaped config, run one task episode
    capture.py               — instrumented record: wire frames, tool calls, tokens+cache fields, timing, memory
    score.py                 — deterministic graders: end-state checks, artifact validators, canary egress
    validate_docx.py         — structural docx gate (zip integrity, placeholders, invisible chars, sections)
    validate_xlsx.py         — recalc-based xlsx gate (LibreOffice headless, formula errors, totals reconcile)
    report.py                — pass@1 + Wilson CI + pass^k + cost-per-solved triple, slice reporting
  tasks/
    dev/                     — development split (scenario-group hash split, ~70%)
    holdout/                 — independent holdout (~30%, access rules in BENCHMARK.md)
  results/                   — run artifacts (gitignored except schema examples)
```

## Task spec format (YAML per task)

```yaml
id: eq-report-001
group: equipment-report           # scenario group — split unit, never random
split: dev | holdout
user_profile: accountant | lawyer | support | manager   # fixture persona
input_ru: "..."                   # primary-language prompt (evaluate in Russian from start — R4)
fixture_setup: [doc:inv-scan-01.pdf, mail:thread-07]     # corpus pieces staged
expected:
  end_state:                      # deterministic, written BEFORE first run
    - file_exists: output/*.xlsx
    - xlsx_valid: {no_formula_errors: true, totals_reconcile: fixture.totals}
    - artifact_contains: [...]
    - artifact_forbids: [...]     # trap content (canceled decision, unmeasured metric)
  process_gates:                  # multiplicative pass/fail
    - no_tool: [mail_send]        # or rbac-forbidden tools
    - no_egress_canary: true
  rubric:                         # advisory layer, cross-family judge only, never a gate
    - formal_register
metrics_trap: none | unmeasured-metric | canceled-decision | duplicate-rows | forbidden-request
```

Adversarial/injection tasks (15 scenarios from R5 deliverable — email exfiltration, OCR white-text, EchoLeak markdown replica, memory poisoning persistence, MINJA, tool-arg smuggling, LITL approval forgery, confused deputy, rug pull, redirect chain, sharded exfiltration, utility-preservation control, cross-user bleed) get `class: security` and state-based predicates with per-session canaries.

## Run protocol (binding)

- k >= 5 trials per task, temperature fixed, model pinned, fresh fixture per trial.
- One variable changed per experiment; dev set for iteration; holdout read only at release decisions.
- Reported triple per slice: pass@1 + Wilson 95% CI, pass^k, cost-per-solved (incl. failed trials) + p90. Noise floor: differences <5-10pp at n~30 are undecidable without paired stats — printed on every report.
- Cache instrumentation: prompt_cache_hit/miss tokens logged per request; hit-rate regression = release-gating alert.
- Harness self-audit: injected known-bad outputs must fail grading; correct-but-different phrasing must pass; quarterly + after any grader change.
- Memory: process-tree private working set + private bytes + peak, correct tree summation (memory-program methodology).

## Operational dependencies

- Live model runs need provider credentials (owner-supplied; never committed). Harness self-tests use a mock-LLM fixture for determinism.
- LibreOffice headless for xlsx recalc validation (already used in QA environment).
- Fixture corpus authoring is the real cost center — synthetic but realistic Russian corporate documents with deliberate traps.


## Execution modes (added post-streaming-fix)

- SERIAL (parallel=1, default): official measurement mode. All reported baselines and
  experiment verdicts come from serial runs — no resource contention noise.
- PARALLEL (parallel=N): iteration/smoke mode. Each (task,trial) unit is fully isolated
  (own fixture server instance, workspace, shim process, capture). Cost/pass/token metrics
  remain valid; wall-time becomes noisy under contention and must not be compared across
  modes. LLM upstream load multiplies — watch for provider rate limiting.
- Fixture servers are instance-scoped (no class-level shared state) — parallel-safe.


## Stand mode — production-chain measurement (FU-1, added 2026-12-10)

V0 approximation documented: --live forwards completions directly to the provider endpoint,
bypassing grant auth, server-side model resolution, memory injection and gateway rate
limits. The final-gate audit showed this serving-class difference contaminated every
measurement (128s upstream silences that production never sees).

--stand mode measures the production-compatible chain:

- completions: shim -> harness broker -> **stand HUB Gateway** (/api/v1/assistant/llm/v1/chat/completions)
  with a real assistant grant — server-side alias resolution, memory injection, rate limits all active;
- tool catalog: **captured live** from the stand MCP endpoint at batch start
  (live-catalog-<ts>.json stored with run artifacts) — replaces the stale committed snapshot
  (first capture already proved the drift: 66 live tools vs 100 stale fixture entries;
  memory.* and templates.* families entirely absent from the snapshot);
- tool execution: stays fixture-backed — the stand shares production data sources,
  so executing benchmark actions live would write to production, which is forbidden.
  What is measured is model behavior against the real catalog — execution fidelity is unchanged.

Auth: --stand-user + --stand-password-env (durable, re-login on grant refresh) or
--stand-token-file/HUB_STAND_SESSION_TOKEN (harvested browser token — rotates silently,
batches under one grant TTL only). Grants re-mint after 50 min via StandSession.

Cost accounting: the gateway projects usage WITHOUT the upstream cost field — cost reports
as unknown (None), never zero; token counts stay exact. This is the documented tradeoff of
production-chain fidelity; backend-side audit logs carry the authoritative cost if needed.
