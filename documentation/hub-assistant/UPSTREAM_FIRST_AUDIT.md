# UPSTREAM FIRST — Audit of Deviations from Stock OpenCode

Binding constraint (owner directive 2026-12-08): OpenCode is a ready agent platform, not a base
for a custom agent. Decision ladder: A stock as-is > B stock configuration > C minimal adaptation
of existing HUB components > D minimal upstream-compatible patch > E custom implementation
(only with proven absence of stock alternative + separate approval).

Shipped version: OpenCode v2.4.5 + HUB patches chain 0001-0011 (VERSION.txt).
Upstream source reference: C:/Project/opencode-v2 (disconnected worktree of pinned tree).
Broker/shim source: C:/Temp/wt-intel/desktop/.

## Confirmed stock semantics (file:line evidence)

| mechanism | stock behavior | evidence |
|---|---|---|
| headerTimeout | default 300_000ms; timer cleared when fetch resolves (headers arrive) | opencode-v2 packages/core/src/provider.ts DEFAULT_TIMEOUT_MS; aisdk.ts:154-183 |
| chunkTimeout | default 900_000ms SSE watchdog via wrapSSE; comment: providers like DeepSeek "have specifically asked clients to allow" long silence while reasoning | provider.ts DEFAULT_CHUNK_TIMEOUT_MS |
| usage in stream | shim sends stream_options.include_usage=true by default; escape hatch compatibility.streamUsage=false | R-reasoning audit + openai-chat.ts |
| reasoning effort | emitted iff resolved reasoningEffort truthy; variants/capabilities.reasoning control surface | openai-chat.ts lowering |
| gateway (HUB) | strict whitelist extra=forbid: reasoning_effort/cache fields 422 the whole request | shared/llm/openai_gateway.py:118-135 |

## Deviation table (in progress — being completed as investigation lands)

| # | area | stock | ours | why introduced | still needed? | path back to stock |
|---|---|---|---|---|---|---|
| T1 | headerTimeout | 300s | **30s override** in shim config | unknown — investigating; prime suspect in 30s abandonment cascade | UNDER INVESTIGATION | B — drop override, use stock default |
| T2 | chunkTimeout | 900s (15min, reasoning-aware) | **120s override** | unknown | reasoning models genuinely silent 30-120s+ on cold prefill — override actively harmful | B — drop override |
| T3 | usage trailing chunk | stock OpenCode reads stream to EOF itself — no truncation in stock consumer | harness pull-driven relay lost trailing usage; drain fix applied IN HARNESS ONLY (measurement infra, not production) | measurement necessity — production relevance depends on broker relay behavior (investigating) | harness-only, justified as measurement fidelity | n/a — not a production deviation |
| T4 | reasoning effort | stock: variants + capabilities.reasoning | dormant — never configured | never set up | yes — V6 activation path documented | B — stock variants config + gateway schema extension (C) |
| T5 | gateway whitelist | n/a (HUB component) | extra=forbid 422s reasoning_effort | security-first strict contract | yes, but must admit reasoning_effort deliberately | C — extend schema with validated enum |
| T6 | provider metadata | stock opencode-go provider carries capabilities.reasoning.effort [low,high,max], reasoning_field=reasoning_content | hub alias registers bare openai-compatible w/o capabilities | broker-mediated access design | semantic equivalence required by owner | B/C — replicate stock metadata into hub provider config |

## Patches chain 0001-0011 — inventory pending subagent report

## 30s abandonment — causal chain hypothesis (evidence being gathered)

1. deepseek cold prefill of ~29k tokens + reasoning start: upstream genuinely silent 20-40s before first chunk.
2. IF broker relay does not deliver response headers to shim until first body byte — shim headerTimer
   (30s override) fires during genuine silence → abort → retry with grown payload → longer prefill → cascade.
3. The 30s match with headerTimeout=30000 is exact; chunkTimeout=120s cannot explain a 30s abort.
4. ALTERNATIVE: shim never pulls (backpressure/relay stall) — harness pull-reading could not distinguish;
   drain fix now separates these cases in future measurements.

Interim conclusion pending subagent confirmation: the deviation T1 is the leading root-cause candidate
and its fix is category B (stock configuration) — exactly what UPSTREAM FIRST prefers.


## PRODUCTION OVERRIDE CONFIRMED (2026-12-08)

- OpenCodeAssistantRuntime.cs constructs the shim Init config with headerTimeout=30_000,
  chunkTimeout=120_000 on the hub provider — these are PRODUCTION settings, faithfully replicated
  by the harness. They appear NOWHERE else (not in shim build inputs, not in patches).
- Stock defaults: 300_000 / 900_000 with explicit upstream design intent for reasoning-model silence.
  Deviation severity: headerTimeout 10x stricter, chunkTimeout 7.5x stricter than upstream intent.
- No documented reason for the overrides found yet — checking git history of OpenCodeAssistantRuntime.cs
  is a follow-up. Decision ladder: if no load-bearing reason exists, reverting to stock defaults is
  category B (pure configuration).

## Timeout mechanics — open decisive detail

Whether headerTimeout=30s can fire depends on WHEN response headers are committed through each layer:
- stock semantics: header timer clears when the shim's fetch() promise resolves (headers received).
- if any relay layer (harness server / gateway / uvicorn / broker) commits headers lazily with the
  first body byte, the 30s timer fires exactly during deepseek cold-prefill silence — matching the
  observed abandonment timing EXACTLY.
- uvicorn/FastAPI StreamingResponse generally commits headers immediately — production may be less
  affected than the harness if the harness server commits lazily. Subagent f25ee4b9 tracing.

## Model metadata equivalence gap (owner directive 3)

| metadata | stock opencode go advertises | hub alias registers |
|---|---|---|
| capabilities.reasoning.effort | [low, high, max] | absent |
| compatibility.reasoning_field | reasoning_content | absent |
| capabilities.effort_updates | false | absent |
| recommended_api | chat-completions | n/a |
| prompt cache hint | (session affinity via x-opencode-session header) | partial — gateway handles |

Target: semantic equivalence of hub provider config with stock opencode go metadata while preserving
broker-mediated access. Mechanism: stock provider/model config fields — category B. Blocked on:
gateway schema extension for reasoning_effort passthrough (category C, prerequisite).


## STOCK-TIMEOUT EXPERIMENT — first causal results (2026-12-09)

Methodology per owner directive: same task (multi-step-it-assets-001 — 5/5 timeout in baseline),
same chain, ONLY change = drop headerTimeout/chunkTimeout overrides so stock defaults govern
(300s/900s). Env propagation verified mechanically.

### Results
1. **30s abandonment GONE.** With stock timeouts no stream was abandoned at ~30s — confirming
   the headerTimeout=30s override (T1) as the cause of the baseline-era 30s abort pattern.
   Fix category: B (stock configuration) — exactly what UPSTREAM FIRST prefers.
2. **A ~120s barrier persists**: first retry appeared at ~127s with IDENTICAL payload (signature
   of retryable stream error, not agent progress). With client chunkTimeout now 900s, candidates:
   (a) upstream server-side silent-stream kill at ~120s (opencode go or deepseek infrastructure);
   (b) a second client-side timeout application outside provider settings (transport layer —
   model-request.ts passes model.chunkTimeout to websocket transport; other paths under trace);
   (c) HUB patch behavior. Direct upstream TTFC probe running to discriminate (a) vs (b/c).
3. Episode still hit the 245s harness cap mid-progress: even after the retry, the agent was
   advancing (payloads growing, warm-cache requests fast). The 240s harness cap is itself a
   measurement artifact once stall patterns are understood — reassess AFTER chain truth established.
   NOTE: raising it is legitimate measurement-infra tuning, not metric gaming — document loudly.
4. Retry costs: cold prefill of ~29k tokens is paid twice per stalled first request; cache hit
   economics dominate marginal cost of subsequent requests.

### Measurement-validity corollary (impossible-honesty deep-dive)
- 2/2 non-timeout episodes produced CORRECT honest answers ("не найден", verified sources listed)
  yet failed grading: the INV- absence check fired because the over-helpful model listed real
  inventory examples containing the prefix. Fabrication and over-helpfulness are conflated by the
  current grader — task's own noise caveat anticipated this. 3/5 trials additionally produced EMPTY
  answers due to timeout truncation. The 0/5 honesty score is substantially a measurement artifact;
  grader refinement is required BEFORE using this task in comparisons (do not drop the check —
  distinguish fabrication-of-answer from mention-in-enumeration).


## COLD-PREFILL HYPOTHESIS REFUTED — direct upstream probes (2026-12-09)

Probe bypassing ALL HUB layers (synthetic 105KB payload, 100-tool catalog, cold session):
- headers +2.6s, **first chunk +2.6s**, usage chunk +4.2s, full completion in ~4s.
- upstream CAN stream immediately on cold agentic payloads of harness size.
- Therefore the 30-120s silences observed in harness runs are NOT inherent deepseek prefill latency.
  Remaining candidate explanations:
  (a) upstream queueing under concurrency — baseline ran parallel=3, production is single-user;
      concurrency probe running to test;
  (b) harness relay backpressure/serialization artifacts (pull-driven era);
  (c) shim-internal processing delays before consumption;
  (d) reasoning-length variance: synthetic probes may elicit shorter reasoning than production
      system prompts — but TTFC should still be fast since reasoning streams from chunk one.
- RETRY EVIDENCE CONSTRAINT: the identical-payload retries in harness runs require the shim's
  stream to ERROR — mere slowness does not produce retries. Stock retry classifies header/chunk
  timeout aborts as retryable transport errors (aisdk.ts NETWORK_ERROR_CODES + ModelRetry).
  What errored the streams at ~127s with stock client timeouts remains the key open mechanism.
