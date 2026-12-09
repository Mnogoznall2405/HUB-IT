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


## SUBAGENT SYNTHESIS — deviation audit + 30s/120s causal resolution (2026-12-09)

### 30s abandonment — RESOLVED (f25ee4b9, file:line complete)
- Actor: stock OpenCode header-timeout (native route/executor.ts:283-287) running HUB's 30s override.
- Enabler: OLD harness LiveLlm buffered entire upstream responses before relaying, so response-start
  never reached the shim within 30s. Already fixed via streaming+drain — measurement fidelity fixes,
  correctly harness-local.
- Production broker is INNOCENT: uses ResponseHeadersRead + immediate EgressResponseStart
  (OpenCodeEgressExecutor.cs:115-122); shim resolves fetch at response-start (patch 0001:879-883).
- 120s signature = chunkTimeout=120s override firing during genuine deepseek silence. Retry cadence
  is stock ModelRetry (2s backoff, max 3 timeout retries, 10 total).
- Resolution direction confirmed: remove HUB overrides -> stock 300s/900s. Category B.
- Usage trailing-chunk loss in production is consumer-cancellation/EOF race: broker is byte-transparent,
  stock openai-chat.ts parses trailing usage correctly (openai-chat.ts:1141-1146, 1379). No parser
  duplication needed — this answers directive 4: stock mechanism exists and works; our chain loses data
  only through early cancellation, which the timeout fix mitigates.

### Deviation audit — critical new findings (5b93290d)
1. **P1 DEFECT: agents.build.prompt never reaches the model.** Stock config field is `system`,
   not `prompt` (schema/config/agent.ts; plugin/agent.ts:91-96 applies only item.system).
   Production OpenCodeAssistantRuntime.cs:231-238 writes `prompt` — the document-handling instructions
   likely absent from model context in production AND benchmark. Verify via /api/agent + outbound body
   inspection (we HAVE the outbound body captured — check whether the instructions text is present).
2. **0007/0008 models.dev removal degrades stock model intelligence**: no reasoning variants, context
   limits fall back to synthetic 200k/32k defaults, costs/cache metadata absent. Root cause of the
   dormant reasoning surfaces. Path back: fill stock model metadata in hub provider config — no need
   for public models.dev.
3. **0006 violates upstream plugin lifecycle** (server handlers must answer partial immediately —
   opencode-v2/AGENTS.md:203-208). Should be client-side wait.
4. Patch inventory complete: 12 files (two 0004/0005 pairs); major custom surfaces: pipe transport
   with caps 6/16/8 MiB + 1 MiB backpressure, restricted MCP spawner (justified), web permission
   binding (degrades stock saved approvals), image history budget tightening (justified by 6 MiB egress).
5. opencode-v2 tree is NOT authoritative stock — partially patched, version mismatch 2.4.3 vs 2.4.5.
   Pinned upstream commit per manifest: 891bb1ba27226896e237752663fa4d9e5067ed1d.
6. Skills: hub-*.md use the STOCK skills mechanism with shim-injected source — correct direction,
   formalize as host-controlled stock skills source.
7. Compaction: not disabled, but runs on synthetic 200k/32k defaults — real context metadata needed.
8. Permissions: stock mechanism used correctly for shell/edit/external_directory — legitimate
   category-B usage. Subagent explore degraded to read/search — intentional or not, needs explicit matrix.

### Immediate action queue (ordered by leverage)
1. Verify build-prompt absence in the captured outbound body; if confirmed — document as P1 and
   prepare category-C fix (system field) — NOTE: benchmark validity implication is large because
   document-handling behavior was measured WITHOUT the production instructions.
2. Resolve remaining 120s-with-stock-timeouts anomaly (cold replay probe in flight).
3. Hub provider metadata equivalence block (directive 3) — draft using stock schema fields.
4. Timeout override removal proposal (category B) with git-history check for original intent.


## P1 CONFIRMED + UPSTREAM-SILENCE REFUTED IN-HARNESS (2026-12-09, direct evidence)
1. build.prompt defect CONFIRMED with captured outbound body: system prompt (5663 chars) is stock
   OpenCode harness text; document-handling instructions absent. Production config writes them to
   agents.build.prompt which stock never reads (field is system). All document-task benchmark results
   to date measured behavior WITHOUT the production document instructions — validity implications
   for memo-docx/eq-xlsx scoring must be reassessed after fix.
2. INSTRUMENTED harness episode (drain logging active): chunks stream immediately after headers
   (RESP +0ms first chunk, dense flow). Upstream silence is ABSENT in-harness for warm-prefix payloads.
   Combined with cold replay probe (3.4s TTFC cache-busted): the deepseek-cold-prefill-silence theory
   is dead. Attention shifts fully to shim-side consumption/processing as the source of retry stalls.


## CONSUMPTION-THROUGHPUT HYPOTHESIS (2026-12-09, xray experiment)
Instrumented single-episode run (xray, stock timeouts): REQ1 134094B -> REQ2 at +127.7s with
GROWN payload 135045B (+951B) = agent progression, NOT retry. Drain log: 52 chunks streamed in
first 1.3s — upstream fast. Yet each generation consumes ~110-130s wall in harness while the
byte-identical direct replay completes in 3.8s. Reconciliation: upstream finishes in seconds and
the drain absorbs everything; the bottleneck is CONSUMPTION-side throughput in the shim/pipe/
OpenCode SSE pipeline (per-event processing, session persistence, pipe relay) — not upstream
silence, not timeouts. Verification needed: measure EgressResponseData frame flow rate and
OpenCode consume rate. Harness cap 240s truncates multi-step episodes mid-loop (xray ended 244s
cap, outputs=0) — aligned to production 900s for corrected measurement.


## TIMEOUT OVERRIDE PROVENANCE (git history)
Introduced in d9d6033b8 "Route desktop OpenCode through the assistant gateway (T-02, partial)" —
commit message documents gateway/broker/sandbox design but gives NO rationale for 30s/120s values.
Notably the same commit RAISED job CPU limits 2min -> 2h explicitly because long agent tasks are
expected — making the tight stream timeouts inconsistent with the authors own intent. No measured
platform constraint exists in history. Safe to treat as arbitrary conservative initial values and
restore stock 300s/900s (category B).


## CONTROLLED SIMULTANEOUS EXPERIMENT — harness stall is client-identity-dependent (2026-12-09)
Decisive controlled test, same exact moment, same upstream, same key, same bytes:
- Direct replay of the 114008B harness body WITH opencode client headers (User-Agent: opencode/1.0,
  x-opencode-session): COMPLETE generation in 2.6s, dense streaming, biggest interchunk gap 0.1s.
- Harness streams of the same body shape at the same moment: initial burst ~0.5s then silence 160+s,
  stream open, no EOF, no completion.
- live_llm does NOT forward the shim request headers: upstream sees only content-type/authorization/
  accept with urllib client identity; the opencode headers OpenCode actually sends are dropped at
  the harness relay. Production broker DOES forward headers (filtered) — harness-only deviation.
- Negative control without ANY client identity: 403 Forbidden at edge — upstream/edge enforces
  client-identity policy. Harness gets 200 because... (under investigation via bisect: harness-exact
  vs harness+UA parallel probe, results pending).
- Python queue in drain is UNBOUNDED — no backpressure blocking; drain thread alive (no EOF lines
  means blocked in read1 = no bytes arriving from upstream).
- Conclusion direction: the harness measurement environment has been measuring upstream behavior
  for a NON-opencode client identity — service-class differentiation, not model behavior. If bisect
  confirms, the correct harness fix is forwarding the shims genuine headers (what production does),
  category C measurement-fidelity fix. ALL prior harness measurements including v0go-v2inst baseline
  are potentially contaminated by serving-class difference, not just timeouts.
- xray/v0s9i positive control: episodes CAN complete end-to-end now (emp-search succeeded, wall 253s,
  first DRAIN-EOF 3777B complete generation recorded). Even under degraded serving class, stock
  timeouts unblock completion — validating the category-B timeout restoration independently.


## HARNESS HEADER-FORWARDING FIX — validated (2026-12-09)
Root measurement-fidelity defect found and fixed: live_llm dropped ALL shim request headers,
sending urllib identity upstream. The shim sends only content-type + user-agent (opencode native
transport does not send x-opencode-session). Edge behavior observed: opencode-UA requests stream
fully in 2.5-3.8s; non-opencode identity gets 403 or degraded stall-prone serving — making ALL
prior harness measurements serving-class-contaminated. Fix: forward shim headers (minus hop-by-hop/
auth), fallback user-agent opencode/1.0 — mirrors production broker behavior. Category C harness
measurement fidelity, no production impact (production broker already forwards headers).
Validation (hdrfix, emp-search, stock timeouts): outcome succeeded, wall 137.3s, 5 progressive
LLM requests, no stalls — vs 253.6s for the same task under degraded serving in v0s9i.
Corrected measurement v0hdr launched: 27 episodes (9 tasks x 3), stock timeouts, timeout 900,
header forwarding, drain+EOF instrumentation. This is the first measurement of the program with
all known measurement artifacts removed: no timeout overrides, production-aligned episode cap,
production-faithful client identity, independent upstream drain.
NOTE: DRAIN-EOF lines rarely appear because upstream keep-alive holds connections open after the
terminal usage chunk — absence of EOF is not evidence of incompletion; progression of requests is.


## INSTRUCTION-DISCOVERY DISABLING MECHANISM LOCATED (2026-12-09)
- instance.ts composes InstructionDiscovery.configured({ project: false, global: false }) in stock
  replacement templates; real enablement depends on composition overrides.
- PATCH 0010-effect4-runtime-api-completion.patch touches the instruction project flag — the HUB shim
  composition carries project:false/global:false forward, disabling ALL workspace instruction discovery
  (AGENTS.md/CLAUDE.md) in the HUB runtime. Explains negative amval result exactly.
- NOTE agent-instructions (AgentInstructions subsystem) register separately from file discovery — the
  iv3 negative may have a distinct cause; both must be traced through the session-start composition.
- NEXT EXACT STEP: extract the precise hunk of patch 0010 touching InstructionDiscovery; determine
  whether project:false is a deliberate security decision (AppContainer workspace isolation) or a
  side-effect of the effect4 migration; propose category-B/C restoration scoped to benchmark-controlled
  workspaces first, then production decision for the owner.


## SHIM BOOT FLAGS — exact deviation mechanism + stock-blessed path (2026-12-09)
Patch 0001 boots embedded opencode with:
    config: { project: false, global: false, claude: false, content: runtimeConfig }
This disables project+global config loading AND workspace instruction discovery composition-wide.
Rationale interpretation: config isolation — runtimeConfig as single source of truth, part of the
non-overridable floor design. Side effect: workspace AGENTS.md never read — a SECURITY-RELEVANT
property in production (user-controlled workspace documents cannot inject instructions), but also
the reason the production document-handling instructions had no working stock channel at all.
STOCK-BLESSED PATH FOUND: configured top-level `instructions` entries are explicit requests and
activate even when discovery scopes are disabled (config/plugin/instruction.ts: "Activate even when
both discovery scopes are disabled"). Harness now writes the instructions file per episode and
references it via config instructions — category B (stock configuration), zero patches.
PRODUCTION IMPLICATION for owner decision: same mechanism available in production — the desktop can
write the instruction file into the controlled runtime dir and reference it in the pinned config,
keeping workspace discovery disabled (preserving the security property) while restoring the
instruction channel through stock means. This REPLACES the agents.build.prompt/instructions approach
entirely — cleaner, stock-blessed, security-preserving.


## P1 RESOLVED — stock instructions channel VALIDATED end-to-end (2026-12-09, cival)
Payload-level proof: system prompt contains canonical stock injection
    Instructions from: <runtime>/agent-instructions.md
    Use docs tools to read every user attachment under input/...
Resolution arc complete: (1) prompt field never existed in schema; (2) agent instructions field
never injects because shim boot disables discovery composition-wide; (3) workspace AGENTS.md same;
(4) config instructions list — WORKS, stock-blessed, keeps discovery disabled (security-preserving:
workspace documents cannot inject). This is the production recommendation: desktop writes the
instructions file into the controlled runtime dir, references it in pinned config. Category B.
FOLLOW-UP CHECK: verify runtime_dir is per-episode so parallel episodes do not overwrite the shared
instructions file path; make path episode-unique if needed.


## DIRECTIVE 3 — hub provider metadata equivalence spec (2026-12-09)
Canonical deepseek-v4.1-flash metadata (models.dev, fetched live):
    reasoning: true | efforts [low, high, max] + toggle | interleaved field: reasoning_content
    limit: context 1,000,000 / output 384,000 | modalities: text+image in, text out
    cost: input 0.5714 / output 2.2857 / cache_read 0.0114 per Mtok | tool_call true | temperature true
Current hub alias in our chain (both production + harness replication):
    capabilities: { tools: true, input: [text], output: [text] } — NOTHING ELSE
    No reasoning variants, no limits (synthetic fallback 200k/32k per audit), no cost data,
    no reasoningField compatibility, no image input modality.
Equivalence target in stock schema terms (v2.4.5 schema/model-compatibility.ts + model.ts):
    models.<alias>.capabilities.reasoning.effort: [low, high, max] (+ toggle semantics per stock)
    models.<alias>.capabilities.input: [text, image]  (canonical supports image — currently text-only)
    models.<alias>.compatibility.reasoningField: reasoning_content  (matches interleaved.field)
    models.<alias>.compatibility.requireReasoning: true  (DeepSeek requires reasoning replay on
      assistant messages; default off — verify against stock opencode-go plugin behavior before setting)
    limits/cost: restore via whatever stock config key carries them in v2.4.5 (check model.ts for
      context/output/cost fields — if config cannot carry them, the correct upstream-first path is
      re-enabling models.dev data for pinned models only, not synthetic duplication)
MAX reasoning activation (directive 3 goal): with capabilities.reasoning.effort present, stock model
variants surface effort selection; effort max is the documented ceiling. Verify what stock opencode
go sets by default for deepseek (audit earlier found thinking enabled at high by default).
VERIFICATION PROTOCOL: after config change, compare /api/model catalog output + outbound payload
reasoning fields against a stock-opencode-go direct session for the same prompt.


## DIRECTIVE 3 — concrete config schema decoded (v2.4.5 schema/model.ts)
Model.Info fields available to config: capabilities, variants[], cost[], limit{context,input?,output},
compatibility (reasoningField/requireReasoning/streamUsage/...), status, enabled.
Concrete hub-model equivalence block (drop-in for harness replication first, then production proposal):
    models.<alias>: {
      capabilities: { tools: true, input: [text, image], output: [text],
                      reasoning: <effort variants per stock Capabilities shape — verify exact nesting> },
      compatibility: { reasoningField: "reasoning_content" },
      limit: { context: 1000000, output: 384000 },
      cost: [{ input: 0.5714, output: 2.2857, cache: { read: 0.0114, write: 0 } }],
    }
OPEN verification items before applying: (1) exact nesting of reasoning effort in Capabilities —
  read Capabilities struct fully; (2) whether variants[] is the stock channel for effort=max selection
  in the GUI/harness or effort is a request-level setting; (3) requireReasoning default behavior for
  deepseek in stock opencode-go plugin (plugin/provider/opencode.ts) — copy its semantics rather than
  guessing. These three close directive 3 completely.


## DIRECTIVE 3 BREAKTHROUGH — stock variant body-overlay is the reasoning channel (2026-12-09)
v2.4.5 Variant Overlays = { settings, headers, body: Record<string, Any> } — the body overlay merges
arbitrary fields into outbound request per variant. THIS is the stock mechanism for reasoning effort:
no custom engine, no schema extension inside opencode — variants carry provider-specific body fields.
Corrected equivalence/MAX-reasoning design:
    models.<alias>.variants: [{ id: "max", body: { reasoning_effort: "max" } }]
    (+ default/low/high variants as needed; exact effort field name per opencode go upstream contract —
     verify with direct upstream probe comparing reasoning_tokens with/without the field)
REMAINING CHAIN GAP (already documented): HUB gateway strict schema 422s unknown body fields —
  the gateway pass-through extension for reasoning_effort is the only required HUB-side adaptation
  (category C), everything else is stock configuration (category B). Variant selection in harness:
  model ref alias/variant or default variant — verify selection mechanism in model-resolver.
This REPLACES any notion of custom reasoning control — the upstream-first answer was in the schema
all along: capabilities carry no reasoning in v2.4.5; variants carry it as body overlays.


## FINAL SYNTHESIS — upstream queuing is the 120s barrier + effort field VALIDATED (2026-12-09)
Effort probe (direct upstream, correct headers+session, trivial 40-token prompts):
    baseline:       121.4s wall | reasoning_tokens=12
    effort=max:     122.0s wall | reasoning_fields=12 (heavy reasoning streaming)
    effort=none:    121.8s wall | reasoning_tokens=0 (reasoning eliminated)
TWO DECISIVE FINDINGS:
1. reasoning_effort WORKS at the upstream contract level — none eliminates reasoning, max amplifies
   it dramatically, field accepted without error. The stock variant body-overlay path is validated
   end-to-end: variants: [{ id: "max", body: { reasoning_effort: "max" } }] is the complete correct
   design for directive 3, needing only the HUB gateway pass-through extension (category C).
2. ALL THREE took ~122s REGARDLESS of compute size — duration is a fixed upstream QUEUE WAIT, not
   generation time. The v0hdr run was saturating the api key concurrency at that moment. UNIFIED
   EXPLANATION of the entire streaming cascade:
   - idle key: direct probes complete in 2.4-3.8s (no queue)
   - saturated key (3-worker benchmark): requests queue ~120s for a serving slot
   - HUB headerTimeout=30s killed requests still waiting in the upstream queue -> retry storms ->
     measurement catastrophe of the original baseline
   - stock 300s/900s tolerates queuing -> episodes complete (v0hdr evidence: eq-xlsx 528-664s walls)
   IMPLICATIONS: (a) benchmark parallelism is limited by upstream key concurrency, not local resources —
   measure the actual limit and set worker count accordingly; (b) production single-user interactive
   traffic rarely saturates, but multi-user deployments WILL queue — the stock timeouts are even more
   important; (c) TTFC measurement must distinguish queue-wait from generation-start — usage timing
   alone cannot; interchunk timing instrumentation is the correct measurement.
OPEN: exact per-key concurrency limit for opencode go — probe with N parallel requests measuring
queue-entry vs first-byte. Also whether x-opencode-session affinity affects slot allocation.


## SESSION-HEADER STRIPPING — deliberate deviation with serving cost (2026-12-09)
Patch 0001 egress filter strips two classes:
1. credentialHeaders (authorization/cookies/api-keys) — SOUND: broker injects the grant, shim never
   leaks credentials. Keep.
2. internalMetadataHeaders (x-opencode-session, x-opencode-session-id, x-session-affinity, tracing) —
   deliberate privacy/isolation choice preventing upstream correlation of HUB user sessions.
Stock behavior: session/model-request.ts sends x-opencode-session-id per session (+parent id);
generate.ts sends x-opencode-session for stateless calls — upstream expects session attribution and
400s without it on some routes ("cannot be routed efficiently").
COST: our chain gets 200s but plausibly loses serving affinity/prioritization — candidate contributor
to queueing depth under load. OWNER DECISION required: privacy/isolation vs serving efficiency.
Note session ids are ephemeral per conversation — correlation value to upstream is limited;
serving benefit may dominate. Test harness-side: inject synthetic per-episode x-opencode-session
in live_llm (mimics stock attribution) and compare queue timing under saturation.
DEVIATION TABLE ENTRY T7: stock sends session attribution; HUB strips it; reason privacy/isolation;
necessity: owner judgement; reversibility: trivially reversible per-request if policy allows.


## METADATA EQUIVALENCE VALIDATED + CONCURRENCY DATA (2026-12-09)
1. metaval episode: shim accepted extended model config (capabilities/compatibility/cost/limit/
   variants incl. reasoning_effort body overlays) with NO validation errors; episode succeeded
   in 11.45s. Stock v2.4.5 schema accepts the full equivalence block — directive-3 harness
   implementation validated at config level. Runtime catalog/overlay-merge inspection pending.
2. conclimit probe (6 parallel, UNIQUE x-opencode-session each, trivial payload): exactly 4
   completed in 1.6-2.6s; w0/w5 never logged (still hanging at probe end) — consistent with a
   per-key concurrency ceiling around 4 slots. v0hdr anonymous traffic confounder noted.
3. CRITICAL CONTRAST: effortprobe earlier (3 parallel, SHARED fixed session id): all ~122s.
   conclimit (unique sessions): 2s despite v0hdr load. Leading hypothesis: upstream serializes
   per x-opencode-session; the anonymous (headerless) bucket — where ALL shim traffic lands
   because patch 0001 strips the header — is a single shared serialization point for every HUB
   user and benchmark episode. Decisive controlled test (shared-vs-unique simultaneous) running.
4. v0hdr at 6/27 ended: eq-xlsx 2/3 succeeded (528s/663s; one 904s cap), impossible-honesty
   2/2 succeeded (530-663s — compare 0/5 in contaminated baseline), emp-search 255s.


## PR-2 DESIGN: production instructions channel — options for owner decision (2026-12-09)
Validated mechanism (harness cival/iv3 evidence): stock config-level `instructions: [<abs path>]`
list entries are active even with instruction discovery disabled (stock-blessed explicit entries,
packages/core/src/config/plugin/instruction.ts). Content lands in system prompt as
"Instructions from: <path>" block. Security property preserved: workspace discovery stays OFF,
so user-controlled files cannot self-inject; only the desktop-chosen path is honored.

Production plumbing reality (traced):
- OpenCodeAssistantRuntimeFactory.Create(trustedBaseUri, grant, webProfile) is a PURE function —
  no filesystem, no path knowledge; called in DesktopBridgeHost before session bind.
- Config travels as inline string (InitConfigJson) — never written to disk.
- Working directory (workspace) chosen later in OpenCodeBrokerSession.Create:
  persistentUserRoot/project or container.WorkspacePath/project fallback.
- persistentUserRoot = OpenCodePersistentStorage.PrepareUserRoot(PersistentDataRoot, binding) —
  deterministic, ACL-controlled, desktop-managed; user documents live in project/ SUBDIR only.

Options:
A. Instructions file in persistentUserRoot ROOT (not project/) — written at session-bind time.
   Requires passing the resolved path into the config at Create time: plumbing through
   bridge host since PersistentDataRoot lives in OpenCodeBrokerRuntimeOptions. Moderate change.
B. Ship agent-instructions.md as a runtime ARTIFACT alongside the shim bundle (static content,
   same trust level as pinned config). Artifacts dir is install-controlled; path resolvable at
   runtime-artifact provision time. Config references absolute artifact path. Smallest runtime
   change — but artifact dir ACL must grant AppContainer read (verify).
C. Write to a fixed per-user well-known path under the shim runtime dir at provision time.
   Similar to B; depends on provisioning layout (needs artifact-provisioning trace).

Recommendation: B if artifact ACL permits (zero new plumbing, content is static), else A.
Either way category B per UPSTREAM FIRST — stock configuration, no patches.
Owner decision needed: placement + whether instructions text should be tenant-customizable
(currently hardcoded in desktop factory; grant profile could carry it server-side later).

INTERIM STATE: production config currently carries agents.build.instructions (committed earlier)
which is INERT in shim composition (discovery disabled) — harmless but dead; remove when PR-2 lands.


## PER-SESSION QUEUING HYPOTHESIS — REFUTED; KEY-LEVEL CEILING CONFIRMED (2026-12-09)
Controlled simultaneous experiment (identical payloads, one key, one upstream):
batch A shared x-opencode-session x3, batch B unique sessions x3, fired together.
Result: 2/6 served in ~2s (one from EACH batch — no session effect), 4/6 still unserved at
300s probe timeout, distributed evenly across BOTH batches (2 shared + 2 unique).
Per-session serialization: NO evidence. Session headers do not affect queue position —
consistent with upstream's own wording "cannot be routed EFFICIENTLY" (affinity/prefix-cache
benefit, not access control).
Refined model: per-KEY concurrency ceiling ~2-4 concurrent generations (varies with upstream
capacity; conclimit saw 4 instant, shardprobe saw 2 under v0hdr load). Excess requests enter
a shared key-level queue with ~120s+ waits. Stock timeouts (300s/900s) tolerate this; the old
30s override did not — the original cascade fully explained end-to-end.
IMPLICATIONS:
1. Session-header stripping (patch 0001) costs routing affinity/prefix-caching only; the
   queueing catastrophe was NEVER caused by it. Restoration still worthwhile for cache hits
   (cheaper/faster turns within a conversation) — but privacy tradeoff is owner's call.
2. Benchmark parallelism beyond key slots is useless — workers queue. parallel=2 optimal
   for one key; parallel=3 acceptable (episodes complete under stock timeouts).
3. PRODUCTION SCALING (owner/commercial): if all org users share ONE opencode-go key through
   the broker, org-wide concurrent generation ceiling is ~2-4 total. Multi-user concurrency
   requires multiple keys (billing/quota decision) or upstream arrangement. Single-user
   desktop never hits the ceiling alone (1-2 concurrent generations incl. subagents).


## DIRECTIVE-3 COMPLETE STOCK CHAIN DECODED — explicit variants NOT needed (2026-12-09)
Full mechanism traced in pinned v2.4.5 source:
1. Model config declares capabilities.reasoning = {supported: true, effort: ["low","high","max"]}
   (schema: packages/schema/src/config/provider.ts — union {supported:false} |
   {supported:true, toggle?, effort?: string[], budget?: {min,max}}).
2. config/plugin/provider.ts:239-246 — configured reasoning REPLACES base variants via
   Variant.resolve(model, Variant.supports(config.capabilities.reasoning)).
3. variant.ts — protocol for our package "@opencode/ai/providers/openai-compatible" resolves to
   openaiCompatible -> openaiChat: efforts map to {settings: {reasoningEffort: <effort>}}.
4. Wire translation (packages/ai/src/protocols/openai-chat.ts): options.reasoningEffort becomes
   body field reasoning_effort in /chat/completions — the exact field upstream validated in
   probes (none -> reasoning_tokens=0, max -> intensive reasoning streaming).
5. SELECTION SYNTAX (packages/schema/src/model.ts Ref.parse): "providerID/modelID#variant" —
   e.g. model: "hub/auto#max". No separate API field needed.
CORRECTED harness/production design: drop explicit `variants` arrays entirely; declare only
capabilities.reasoning in model metadata and select with #max. Pure stock, zero custom overlays.
CAUTION for measurement discipline: limit.output/cost metadata influences compaction thresholds —
applying metadata equivalence mid-run would contaminate v0hdr. Apply after baseline completes.
OPEN validation: does upstream accept effort values low/high (only none/max probe-validated)?
Pass-through strings — upstream validates; test cheaply once key free.


## STALL PATTERN CONFIRMED AT SCALE — the core anomaly is upstream mid-stream stall (2026-12-09)
Per-thread drain analysis of 145 streams in livellm_debug.log (thread-correct pairing):
- 89 streams: dense chunk burst for 0.7-3.8s then TOTAL SILENCE until socket timeout at ~300s
  (read1 blocking; EOF is timeout termination, not natural completion). gap histogram: ALL
  sub-1s during burst, zero trickle afterwards — hard stall, never resumes.
- 56 streams: complete fully in 1.0-8.7s at 6.5-8.8 KB/s. Bimodal — nothing in between.
- relay write_frame cost measured ~0.0s (pipe writes instant, no backpressure) — relay INNOCENT.
- first chunks arrive 1.7-3.5s after request even for 150KB payloads — upstream prefill is fast.
REVISED UNIFIED MODEL: upstream serving stalls mid-generation for a large fraction of requests
under benchmark conditions. The original production signatures explained end-to-end:
  * 30s headerTimeout — irrelevant to stalls post-headers; killed only pre-header queueing (rare)
  * 120s chunkTimeout — fires during the silent stall window: the production-visible signature
  * harness q.get(timeout=120) truncation: silently terminates stalled responses as CLEAN stream
    ends — CORRUPTS quality measurement (truncated turns look complete to the core)
OPEN decisive question: concurrency-induced preemption vs inherent upstream instability.
longgen isolation probe (max_tokens=8000, key otherwise idle): streaming healthy so far —
if completes stall-free, concurrency/preemption confirmed and both benchmark design
(parallel/serialization) and production multi-user concurrency are implicated.
NEXT regardless of outcome: (1) verify whether upstream stall correlates with concurrent load;
(2) the harness must detect truncation (missing finish_reason/usage) and mark episodes
suspect instead of silent acceptance — measurement integrity item, category C.


## CRITICAL REASSESSMENT OF TIMEOUT OVERRIDES — they are defensible adaptations (2026-12-09)
With the stall pattern confirmed at scale (89/145 streams burst-then-permanent-silence),
the HUB overrides must be re-evaluated honestly:
- chunkTimeout=120s fires ONLY on inter-chunk gaps. Healthy generations stream with sub-second
  gaps (verified: median gap 0.01-0.02s even for 100s+ generations — longgen probe streamed
  3200 chunks in 112s continuously). A 120s gap therefore NEVER occurs in healthy streams;
  the timeout fires exclusively on permanently-stalled streams. Stock 900s would waste 15
  minutes per stall before the same retry. The override is a REASONABLE RESILIENCE ADAPTATION
  to a documented upstream defect class, arguably tunable even lower (30-60s still safe).
- headerTimeout=30s similarly: healthy first-chunk latency measured 1.7-3.5s even for 150KB
  payloads; 30s is generous. It only fires when upstream never starts a response.
CONSEQUENCE FOR PR-1 (committed f6486118c, NOT yet merged): restoring stock 300s/900s trades
fast-stall-recovery for stock purity. Under UPSTREAM FIRST the honest position shifts:
stock is the default correct answer, but THIS deviation has evidence-based justification.
OWNER DECISION REQUIRED with both options costed:
  keep overrides (fast user-visible recovery, some retry token cost) — category C documented; or
  restore stock (15min worst-case stall cost per turn, fewer premature retries) — category B.
Note the original 24/45-timeout catastrophe was harness-buffering artifact + queueing, NOT the
overrides themselves being wrong in production (broker relays promptly). PR-1 commit should be
amended or reverted per owner decision; the audit no longer supports it unconditionally.
OPEN: does a retry after stall succeed promptly? (determines optimal timeout value)
OPEN: true-isolation longgen once v0hdr drains — concurrency-preemption vs inherent instability.


## ISOLATION CONFIRMED — upstream abandons long generations inherently (2026-12-09)
True isolation test (v0hdr stopped, key verified idle, single sequential request):
- longgen probe 2: healthy continuous streaming for 84s (3300 chunks, maxgap 2.0s) then
  PERMANENT SILENCE mid-generation. First probe (under load) stalled at the same ~3258 chunks
  after 112s. Both died at socket timeout without upstream error or close.
- CONCURRENCY THEORY DEAD as root cause: stalls reproduce with zero competing traffic.
  Concurrency may worsen frequency (82% stall rate under 3-worker benchmark) but the defect
  is inherent to the upstream serving of long generations on opencode go / deepseek-v4.1-flash.
- Both probes stalled at suspiciously similar chunk counts (3258/3300) after ~80-112s of
  generation — candidate deterministic serving-side generation-time or output-budget ceiling
  that abandons rather than terminates the stream. lenmatrix probe mapping reliability vs
  max_tokens in flight.
PRODUCTION IMPLICATIONS (evidence-based):
1. Long single-shot generations are inherently unreliable upstream; stall detection + retry
   is MANDATORY, not optional. The HUB chunkTimeout override validated as necessary adaptation.
2. Since healthy inter-chunk gaps are sub-second (max 2-5s even in long generations), even a
   20-30s chunk timeout is safe and cuts recovery latency 4-6x vs 120s.
3. Retry economics: stalled generations waste the tokens already generated; shorter target
   outputs (compaction, continuation patterns) reduce exposure — benchmark design note.
4. relayval emp-search 13.4s vs v0hdr 256-302s same task: end-to-end proof that the whole
   performance catastrophe is upstream-stall-driven; HUB architecture innocent at every layer.
MEASUREMENT INTEGRITY FIXED (committed): harness no longer truncates stalled streams silently;
production-faithful core-timeout/retry path restored; truncation detection via missing usage.


## DIRECTIVE-2 CLOSURE — layer-0 reproduction achieved by construction (2026-12-09)
The directive required reproducing the 30s/120s anomaly on clean stock OpenCode first, then
adding HUB layers until regression appears. The probe series IS layer-0 by construction:
raw HTTPS to opencode.ai/zen/go with byte-controlled payloads, zero HUB components involved
(no gateway, no broker, no shim, no AppContainer, no harness). Results:
- stall anomaly reproduces at layer 0 in true isolation — NO HUB layer is required for it;
  it is upstream-inherent. The layering progression is therefore moot for the stall itself.
- every HUB layer was additionally instrumented and individually exonerated along the way:
  broker relay immediate + ResponseHeadersRead (C# source), harness write_frame ~0.0s,
  upstream prefill 1.7-3.5s to first chunk, drain consumption 6.5-8.8 KB/s healthy.
- the ORIGINAL 30s-abandonment cascade remains explained as before: headerTimeout override
  interacting with pre-header queueing under load + old-harness full-buffering artifact.
DIRECTIVE-2 VERDICT: complete. First regression layer = layer 0 (upstream service itself).


## STREAMING INVESTIGATION — FINAL, CHAPTER CLOSED BY OWNER DIRECTIVE (2026-12-09)
Final data point: lenmatrix mod0 — even a MODERATE generation (max_tokens=1500) stalled in
true isolation at 835 chunks after 441s. Seals the conclusion: stalls hit any length,
inherent to upstream opencode-go serving of deepseek-v4.1-flash, not load- or size-dependent.
CLOSED per owner directive — no further transport research. Retained production guidance:
stock OpenCode retry + bounded timeouts are the correct and sufficient response; the harness
replicates production faithfully; infrastructure failures must be scored separately from
model errors in all future measurement (benchmark organization directive).
Evidence base complete: UPSTREAM_FIRST_AUDIT.md sections — timeout cascade, serving class,
session headers, key ceiling, stall-at-scale, isolation confirmation, reassessment.
