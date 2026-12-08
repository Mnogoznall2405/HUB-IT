# Upstream Architecture Review — HUB-IT Memory Optimization PRs

**Reviewer role:** independent upstream-architecture reviewer. Core question: do these PRs remove intentionally-designed upstream mechanisms (caching, ownership, cancellation, lifecycle, safety) for local memory savings?

**Method note:** the v2.4.5 tree at `C:/Temp/oc-build245` is a git checkout of upstream tag `v2.4.5` (`891bb1ba release: v2.4.5`) **with the HUB patch chain applied as working-tree modifications** (`git status` shows exactly which files patches touch). This made pristine-vs-patched comparison exact via `git show HEAD:<path>` / `git diff`. `compaction.ts` is **not** modified by any applied patch — all compaction analysis below is of pristine upstream code in both versions.

---

## A. PR #151 — strip tool catalog from compaction requests (deep analysis)

### A.0 Correction of the audit briefing's "established facts"

One briefing premise is **factually wrong** and one is imprecise:

1. **"Rogue tool execution observed (summarizer wrote a real file)" — RETRACTED upstream.** In [anomalyco/opencode#54697](https://github.com/anomalyco/opencode/issues/54697) the reporter withdrew the claim: *"I'm withdrawing the tool-execution claim… the write was mine, not the model's"* (deathcl, Oct 12 2026). The upstream bot's reproduction on 2.0.18 and `dev@03cb9b9` found: *"The tool call isn't executed. No command ran during compaction and no permission prompt appeared. Compaction just failed with 'Compaction produced no summary'. This matches the code: the compaction stream only collects text and ignores tool-call events."* I verified this in source: `compaction.ts` stream folding handles only `text-delta`/`stepFinish`/`finish` events (v2.4.3 lines 834-846; v2.4.5 lines 832-838), and `executeTool` **never appears** in either version's compaction.ts. The tools are advertised but their calls are never executed — the actual harm is the compaction *failure mode*, not execution. The prompt-injection surface concern remains theoretically valid but is bounded: worst case is a wasted/failed compaction, not a rogue write.
2. Issue #48744 is indeed closed COMPLETED — but its fix direction is the **opposite** of what PR #151 does. Details below.

### A.1 What v2.4.5 (and v2.4.3) compaction.ts actually contains

Exact diff of `packages/core/src/session/compaction.ts` between the v2.4.3 patched tree and pristine v2.4.5: **39 insertions / 43 deletions, all AI-layer refactoring** (`LLMClient`→`AI.Service`, `LLMEvent.is.textDelta`→`event.type === "text-delta"`, error-kind access paths, `route`→`api.name`). **Zero semantic change** to caching, request preparation, or prefix machinery. Both versions contain the same design:

| Mechanism | v2.4.3 line | v2.4.5 line | Content |
|---|---|---|---|
| Design invariant | 482 | 480 | *"Keeping the normal request's prefix intact lets the summary reuse its prompt cache"* |
| Background precompute | 347-350 | 345-354 | summary of "the prefix the provider just processed, so the summary request reads it from the prompt cache" |
| Cache-lifetime timing | ~395-398 | 393-398 | precompute is **deliberately timed** to fire while `cacheLifetime(model.cache?.ttl) - CACHE_MARGIN` is still positive — *"the summary would write the whole prefix again, at the same time as the next request"* otherwise |
| Cache-aware fallback admission | 743-744 | 741-742 | the flattened transcript path *"has no tool definitions, which the summary does not need and which **no longer share a cached prefix**"* — upstream documents the tools-strip/cache-loss coupling explicitly |
| Shrink path strips tools | 818 | 816 | `{ ...request, tools: [], messages: [...] }` — the degradation path when the request doesn't fit |
| The patch target | 895 | 891 | `tools: context.tools,` in `prepare()` |
| Reserve sizing | 130-135 | 128-135 | `RESERVE_SHARE` exists so "the whole conversation still goes out unchanged and **reuses the cache**" |

Additional upstream cache investment found across v2.4.5:
- `packages/core/src/plugin/warming.ts:160-176` — a **session-warming plugin** whose entire purpose is keeping the prompt cache warm between turns (*"not warming: the prompt cache outlives the warming window"*, hook registered for both `context` and `compaction`).
- `packages/ai/src/cache-policy.ts:5-9` — the default AUTO cache policy *"places breakpoints at **the last tool definition**, the first and last distinct system parts, and the conversation tail. This exposes reusable **tool**, base-agent, project, and session prefixes"*.
- `model-request.ts` (both versions) — image compaction is batch-designed *"so the replaced prefix, and with it the provider's prompt cache, stays the same between cuts"* (v2.4.5 lines 242-243); `affinity` + `cache.ttl` are first-class request fields (v2.4.5 lines 349-351).
- All built-in shaping plugins register hooks for `context` **and** `compaction` (v2.4.5: `opencode.ts:115-117`, `identity.ts:27-29`, `optimize.ts:89-91`, `verbosity.ts:38-41`, `warming.ts:176-177`, `codemode-agents.ts:103-104`, `subagent.ts:236-237`) — this is the fix for #48744, keeping compaction byte-aligned with primary.

**Conclusion A.1:** cache-aligned compaction is not incidental upstream — it is a pervasive, deliberately-invested design invariant of the v2 architecture. The tools block is intentionally part of the aligned prefix.

### A.2 Is the tools block inside the cached prefix? What does stripping cost?

**Yes, at the head of the prompt, for every relevant provider path:**

1. **OpenAI official docs** ([prompt-caching guide](https://developers.openai.com/api/docs/guides/prompt-caching.md)): *"An eligible prefix of the model's rendered context can include … **tool definitions** … Cache reuse requires the entire rendered prefix to match."* Cookbook 201: *"Tools, schemas, and their ordering contribute to the cached prefix — **they get injected before developer instructions** which means that changing them would invalidate the cache."* OpenAI's own recommended alternative to removing tools is `tool_choice`/`allowed_tools`, which *"only lives in request metadata, not in the prefix"*.
2. **DeepSeek official docs** ([api-docs.deepseek.com/guides/kv_cache](https://api-docs.deepseek.com/guides/kv_cache/)): Context Caching on Disk is **automatic for all users, no opt-in**; *"only requests with identical prefixes (**starting from the 0th token**) will be considered duplicates."* Since tools render before the conversation, removing them invalidates everything after the system preamble — i.e., effectively the entire request.
3. **Measured upstream evidence** (#48744, vLLM OpenAI-compatible): *"Since the tool block renders at the head of the prompt, the streams diverge at the tools position and everything after it (tools + full history) is re-prefilled on every compaction."* — measured, not conjectured.
4. **Wire-level detail** (v2.4.5 `openai-chat.ts:897-904`): with tools stripped and tool history present (always true at compaction), opencode sends `tools: []`. The HUB gateway then drops the empty array (`openai_gateway.py:428` `if request.tools:`). Either way the rendered prefix diverges from every prior session request at the tools position.

**Quantification for a realistic large HUB session.** HUB uses `deepseek-v4.1-flash` (aliases in `assistant_gateway/router.py:77-80`, vision-capable list in `profile.py:39-43`). DeepSeek flash pricing (verified 2026-11, api-docs.deepseek.com): cache hit **$0.006/M** vs miss **$0.30/M** peak (**50× ratio**; off-peak halves both — same ratio). Assumptions: auto-compaction fires near the ceiling (upstream `UNKNOWN_WINDOW = 200_000` applies since HUB config models carry no `limit` — confirmed twice: the shim config models map only `capabilities` (OpenCodeAssistantRuntime.cs:152-168) and the gateway profile emits `"context_window": None` (`assistant_gateway/profile.py:127`); compaction.ts:137); conversation ≈ 150k tokens, tool catalog ≈ 25k tokens (HUB's own research figure, 20-30k), system ≈ 3k.

| | input cost per compaction (peak) | prefill latency |
|---|---|---|
| Stock (tools kept, warm cache) | ~178k × 98% hit ≈ 175k×$0.006 + ~2-3k fresh ×$0.30 ≈ **$0.0017** | seconds (cache read) |
| PR #151 (stripped) | ~153k all-miss ≈ 150k×$0.30 ≈ **$0.045** | tens of seconds full prefill, at the exact moment the user is waiting |
| Delta | **~26× more expensive** (−$0.00015 saved on hit-priced schema tokens) | large regression |

Even in the worst case for this analysis — RouterAI (`routerai.ru`, the HUB upstream per `shared/llm/env.py:18`) passing through **no** cache-hit billing discount — the latency penalty is intrinsic to full prefill, and the saving caps at ~14% of one compaction call's input. Cache-hit accounting does survive the HUB gateway: `prompt_tokens_details` is in the response whitelist (`openai_gateway.py:457`) and DeepSeek reports `cached_tokens` there, which opencode parses first (`openai-chat.ts:983-987`). So the cache-aware machinery upstream built (measured-prompt anchoring, precompute timing) is end-to-end functional in the HUB deployment. Note `prompt_cache_key` is **not** sent for the `hub` provider (`acceptsAffinity` returns undefined — no `cache.affinity` capability configured; `shared.ts:117-120`, `openai-chat.ts:854-858`), so the #43249 eviction concern does not apply, but neither does it change prefix economics.

### A.3 Head-to-head: stock vs tools-strip (#151) vs toolChoice:none (#53370)

| dimension | stock v2.4.5 | strip tools (PR #151) | toolChoice:none (PR #53370) |
|---|---|---|---|
| Correctness, well-behaved models (DeepSeek/GPT/Claude class) | works — instruction + nudge retry | works | works |
| Correctness, GLM/Qwen-on-llama.cpp class | **fails** — model emits tool call, empty content → "produced no summary" (#53242, `reproduced`) | **works** — only config verified to produce summaries (vsneblic repro, #53242 Dec 3) | **still fails** — model writes fake tool call *as text* → "did not match template" (vsneblic, and LegendaryFire's own edit on #53370) |
| Rogue execution risk | none — stream ignores tool calls (verified in code + upstream repro; the #54697 claim was withdrawn) | none | none |
| Cache behavior | aligned — reuses warm prefix (the designed behavior) | **full miss at the worst position** — re-prefills everything once per compaction | aligned — `tool_choice` is request metadata, not prefix (OpenAI docs) |
| Token cost | schema tokens hit-priced (~$0.00015/compaction) | saves those ~25k schema tokens but pays ~26× more in lost cache discount | same as stock |
| Latency at compaction | fast (cache read) | slow (full prefill at the session's largest moment) | fast |
| Summary quality | baseline | neutral-to-slightly-positive (no schema distraction; transcript unaffected) | baseline |
| Provider compatibility edge | baseline | `tools` absent/`[]` with tool-call history violates Anthropic-via-LiteLLM/Bedrock requirements (`openai-chat.ts:755-757` comment) — irrelevant for DeepSeek but a real upstream-compat regression | some servers error on/ignore `tool_choice` |

### A.4 Verdict input for PR #151

**Verdict: FIGHTS-UPSTREAM** (with a real but misplaced correctness motive).

Reasoning:
1. **It re-creates exactly the divergence class upstream fixed in #48744** (closed as completed by maintainer rekram1-node the day it was filed). That issue's accepted fix direction was byte-identical system+tools between primary and compaction — enforced by re-registering built-in shaping for compaction (visible all over v2.4.5). The issue's own suggested regression test — *"a compaction request's system + tools are byte-identical to the preceding primary request's"* — is a test PR #151 would fail by design.
2. **The PR body's key evidence is misrepresented.** Claim 2 says upstream "itself strips tools from compaction-family requests" citing the shrink path (`compaction.ts:818` v2.4.3). But the very comment above that line (743-744) says this path *"no longer share[s] a cached prefix"* — it is the documented degradation fallback when the request cannot fit, not evidence that stripping is endorsed. Claim 1 (empty-definitions fallback exists in `prepare`, model-request.ts:289-292) is accurate but framed misleadingly: that fallback serves genuinely tool-less request kinds (title/generate), not compaction.
3. **The memory justification is negligible.** "~75-95 KiB deep-copy garbage per call" is transient garbage once per compaction event (a rare event in a session) against a ~287 MiB standing shim footprint — noise. The deep-copy cost that matters is the *per-step primary* one, which this patch does not touch.
4. **The token justification is negative-expected-value in the HUB deployment.** HUB's serving chain (DeepSeek flash) has automatic prefix caching with a 50× hit/miss price ratio; even ignoring billing, prefill latency at compaction is user-visible. The saving (~25k hit-priced tokens ≈ nothing) is dwarfed by the cost (~150k re-prefilled tokens).
5. **The correctness motivation does not transfer to HUB's deployment.** The failures in #53242 are local open-weight models (GLM/Qwen via llama.cpp/oMLX) with weak instruction following. HUB serves only DeepSeek-flash/pro through the gateway — no evidence of compaction failure for these models in the materials. And since tool execution during compaction is impossible in stock code, there is no security hole to close.
6. **What upstream's direction actually is:** unresolved but cache-preserving. PR #53370 (`toolChoice:none`, keeps tools "for history and cache parity") is the maintainer-linked open fix; PR #46369 (cache-preserving compaction, closed only because V1 PRs stopped being accepted — *"This branch has been upgraded to V2"*, thdxr Oct 10 2026) states the principle explicitly: *"Tool definitions stay in the cached prefix, but cannot run."* Nobody upstream has merged anything; the problem is genuinely open. A community reporter's suggestion in #53242 does endorse tool-stripping as the robust fix for broken open models — but upstream has not chosen it, and it is the wrong trade for a well-behaved-model deployment.

**Better alternatives (for the verdict input):**
- Best for HUB as-deployed: **stock** (do nothing). If insurance against summarizer tool-calls is desired, `toolChoice:"none"` is the cache-preserving option and covers every well-behaved provider; it fails only for GLM-class local servers HUB does not use.
- The honest version of the PR's actual goal: **shrink the tool catalog itself** (HUB's own ledger lists this as P1 — merge `itinvent.directory.*` tools, compress descriptions). That reduces schema cost on *every* step of *every* request — where 85% of request bytes live — instead of only compaction, and keeps prefix stability after a one-time transition.
- If stripping is ever adopted, it should be conditional on a provider-capability flag (no prefix caching), not unconditional — and paired with an upstream issue reference, since upstream may yet choose `toolChoice:none` or a hybrid.

---

## B. PR #140 — migration of the patch chain to upstream v2.4.5

### B.1 Faithfulness of the port

Method: extracted every v2.4.5 patch file embedded in `pr-140.diff` and diffed them against the v2.4.2 originals; separately diffed the **end-state** patched files between the two build trees (strongest evidence — captures net effect regardless of patch plumbing).

| patch | migration verdict | evidence |
|---|---|---|
| 0001 pipe-shim | **faithful** | end-state `pipe-shim.ts` diff between v2.4.3 kit and v2.4.5 kit is **exactly 2 lines**: the `EnvironmentUnavailable.layer` → `EnvironmentHost.unavailableSpawnerLayer` adaptation and its import — nothing else |
| 0002 restricted-mcp-spawner | **faithful** | diff-of-diffs shows only hunk-position drift (+format-patch headers); `cross-spawn-spawner.ts` hunk byte-identical |
| 0003 hub-document-transfer | **faithful to main-line** — but see B.3 note | migrated patch carries the same in-memory `chunks` implementation as main-line v2.4.2 0003 |
| 0004 stock-websearch-proxy | **faithful** | same hunks, re-ordered by regeneration |
| 0004 hub-image-history-budget | **faithful** | end-state verified in oc-build245 diff: stock upstream constants 25/15 MiB → HUB 5/4 MiB + count trigger 6/4; upstream's cache-boundary comment preserved |
| 0005 bind-web-permission-to-egress | **faithful with re-layout** | 89/71-line diff-of-diff, but inspection shows the same semantic payload re-arranged to upstream's v2.4.5 websearch structure: `HubApproval` Context.Reference, `x-hub-web-permission` header, HTTPS-443-only, redirect re-check, `save: []` — all present |
| 0005 hub-vision-egress-budget | **faithful** | drift only |
| 0006 await-hub-catalog-activation | **faithful + correct adaptation** | context lines correctly adjusted to upstream's `Effect.fn`→`Effect.fnUntraced` rename (#67646); `hubCatalogRead` mechanism unchanged; end-state `hub-catalog.ts` **byte-identical** across kits |
| 0007 disable-models-dev-snapshot | **faithful** | same one-liner `configured({ snapshot: false, fetch: false })`, re-anchored line 927→1063 |
| 0008 strip-models-dev-payload | **correctly adapted** | upstream v2.4.5 replaced `snapshot.txt` import with pre-compiled `models-dev/bundled.js` (#67369); migrated patch correctly targets the new import (`-import { bundled }` → `+const bundled = "{}"`) — intent preserved against the new mechanism |
| 0009-adapt-environment-host-v245 (new) | **correct and necessary** | upstream really moved the API: `EnvironmentHost.unavailableSpawnerLayer` exists at `packages/core/src/environment/host.ts:25` in v2.4.5; commits #67036/#67502 confirm the rework |
| series file | **corrected** | now lists all 11 patches in manifest order (the v2.4.2 series omitted 0007/0008); duplicate-numbering quirk (two 0004/0005) preserved as-is |
| GUI chain (16 patches) | spot-checked | 0009-chat-first-experience re-applies lockdown intent against the redesigned titlebar.tsx (upstream moved the button strip); 0006/0015 cascade explanation consistent with the diff. Acceptance probe rc=0 is real end-to-end evidence but I could not independently re-run it |

No dropped patches, no semantic losses found in the core chain. The adaptations are exactly the class of changes a rebase should make.

### B.2 Upstream v2.4.4/v2.4.5 changes interacting with HUB patches

From `git log v2.4.2..v2.4.5` in the oc-build245 clone:

1. **`978ed648` fix(core,server): tighten sandbox confinement and machine path isolation (#67211)** — upstream hardened the same plane HUB's restricted spawner lives in (environment/path.ts, file-access.ts, permission/policy.ts, shell parse). Different layer (path confinement vs process-launch restriction), but the interaction genuinely needs the review the PR body already flags as open. **The PR body's honesty here is accurate.**
2. **`e673ccdc` perf(core): pre-compile and gzip bundled models.dev snapshot at build time (#67369)** — upstream optimized the payload patches 0007/0008 eliminate. This *reduces the magnitude* of 0008's benefit (gzipped+base64 payload vs raw multi-MB text) but does not eliminate it (still embedded and decoded when enabled). Also `095d8634` (reuse parsed catalog) — upstream direction is keep-and-optimize, not remove.
3. **`797fa27b` feat(core): ship recommended API by default (#67250)** — catalog-driven API selection. No impact on HUB: the `hub` provider's API is config-driven (`package = "@opencode/ai/providers/openai-compatible"` in OpenCodeAssistantRuntime.cs:257), and hub models were never in the catalog.
4. **`5a93249d` Effect.fnUntraced refactor (#67646), `e4bbc21d`/`ef02a612` environment reworks (#67502/#67036)** — handled by migration adaptations.
5. **No upstream compaction-tools change**: `git log v2.4.2..v2.4.5 --grep=compaction` shows only session-ui/codemode items; no `toolChoice` anywhere in v2.4.5 compaction.ts. PR #53370 remains unmerged upstream. PR #151 is therefore *not* superseded — it is a unilateral fork decision (see Section A).
6. `de3e7e5c` fix(ai): keep automatic cache placements for omitted cache keys (#68229) and `c8dd9957` measure shared cache freshness (#68112) — further evidence upstream is *investing* in cache alignment in this very release window.

**Memory regression honesty check:** the PR reports +17.7 MiB bun idle vs v2.4.3 and explicitly says "v2.4.5 is not a memory optimization by itself". Given upstream feature growth, this is plausible and the decomposition (same bun 1.4.4 binary, application-level growth) is consistent with the evidence. Verdict input: **ALIGNED** — the migration itself is faithful, adaptation-driven, and honest about costs; residual risk concentrated in the #67211 interaction review and the GUI conflict resolutions I could only spot-check.

### B.3 Merge-ordering hazard (not an infidelity)

PR #137 (upload-spool, **unmerged**) rewrites patch 0003's upload buffering from in-memory `chunks` to disk-spooled incremental writes (measured −67% peak heap per 8 MiB upload). The artifacts v2.4.3 build tree currently contains the spool implementation even though #137 is unmerged — meaning that build tree was produced from (or contaminated by) the PR branch, not main. PR #140 correctly migrates the *main-line* (chunks) version. **Whoever merges these must rebase #137 onto the v2.4.5 chain** — if #140 merges first and #137 is forgotten, the spool memory win is silently lost; if #137 merges first, #140's 0003 needs regeneration. Flag to the merge coordinator.

---

## C. Patch chain upstream-first classification (v2.4.2 chain, as carried into v2.4.5)

| patch | what it does | upstream v2.4.5 equivalent? | classification |
|---|---|---|---|
| 0001 protocol-v2-pipe-shim | new standalone server entrypoint speaking length-prefixed pipe protocol | none — upstream has no pipe shim | **ORTHOGONAL** (pure additive HUB transport) |
| 0002 restricted-mcp-spawner | ambient spawner stays unavailable; only config-declared local MCP argv allowed, executable rewritten to sealed runtime dir | none — upstream hardens paths (#67211) but has no broker-mediated spawn restriction | **ORTHOGONAL**; note upstream is converging on the same threat plane, so rebase review cost will recur |
| 0003 hub-document-transfer | workspace document upload/download endpoints | none | **ORTHOGONAL** |
| 0004 hub-image-history-budget | tightens `boundImages` constants (25/15→5/4 MiB) + adds count trigger (6/4) + rewords removal notice | mechanism **is upstream's own** (`boundImages` with cache-boundary-aware batch cutting) | **ALIGNED** — parameter tuning inside upstream's mechanism, preserving its cache-stability design; genuinely additive only in the count dimension |
| 0004 stock-websearch-proxy / 0005 bind-web-permission / 0005 vision-egress | egress pinning, broker approval propagation, HTTPS-443-only | none | **ORTHOGONAL** (HUB security model) |
| 0006 await-hub-catalog-activation | catalog endpoints await MCP activation | none | **ORTHOGONAL** |
| 0007 disable-models-dev-snapshot | `configured({ snapshot: false, fetch: false })` | **the knobs themselves are upstream-designed** (`Options` schema fields `snapshot`/`fetch`, pristine models-dev.ts:747-748) | **ALIGNED-WITH-CAVEAT** — see below |
| 0008 strip-models-dev-payload | replaces bundled catalog import with `"{}"` | upstream has no build-time exclusion mechanism; upstream instead gzip-precompiles the payload (#67369) | **ORTHOGONAL** — build-level fork upstream doesn't offer |

### The models.dev question in detail (0007/0008)

**What the snapshot is for upstream** (pristine v2.4.5 `models-dev.ts:830-836` and layer logic 937-985): models.dev is the catalog of provider/model metadata — pricing (including date-scoped promo cost overrides applied per UTC day), context limits, capabilities, speeds. The bundled snapshot exists so production builds have accurate metadata **offline at first boot**; at runtime the resolution order is KV cache → bundled snapshot → network refresh with etag/304. It is, in effect, upstream's model-metadata freshness and offline-boot mechanism. Consumers include cost calculation and context-window limits (which drive compaction ceilings).

**Is disabling it safe for HUB?** Mostly yes, by deployment shape:
- HUB runs exactly one custom provider (`hub`) whose models are config-defined and were never in the catalog — the catalog is dead weight for model resolution.
- `fetch: false` additionally matches the egress-lockdown design: the shim cannot reach models.dev anyway, so the refresh would be pure failure churn.
- The memory/bundle saving is real but **shrunk by upstream's own optimization**: v2.4.5 pre-compiles+gzips the payload (#67369), so 0008 now eliminates a compressed artifact rather than the raw multi-MB text. It remains additive (the payload is never decoded with `snapshot:false`, and 0008 keeps it out of the bundle entirely).

**Costs/risks of the fork:** (1) any future upstream feature that assumes catalog presence (speed metadata, recommended-API refinements, pricing display) silently degrades in the shim; (2) since hub config models carry no `limit`, compaction sizing already falls back to `UNKNOWN_WINDOW = 200k` (compaction.ts:137) — pre-existing, but worth noting the catalog couldn't fix it either since `hub/*` isn't in it; (3) each upstream models-dev refactor (frequent — 7 commits in this window) is a rebase hazard for 0008. Verdict input: **ORTHOGONAL/ALIGNED** — uses upstream-designed configuration knobs for a deployment shape upstream doesn't target; it does remove an intentional freshness mechanism, but that mechanism is genuinely dead weight for a single-custom-provider, egress-locked sandbox. Not a fight with upstream.

---

## Summary of verdict inputs

| item | verdict | one-line reasoning |
|---|---|---|
| **PR #151** compaction tools strip | **FIGHTS-UPSTREAM** | re-creates the exact cache-divergence class upstream fixed in #48744 and invests in across v2.4.x (warming, precompute timing, byte-aligned shaping); negative token/latency EV on DeepSeek-class caching (≈26× worse per compaction); memory saving negligible; correctness motive real for GLM-class models HUB doesn't use; rogue-execution premise was retracted upstream |
| **PR #140** v2.4.5 migration | **ALIGNED** | faithful port verified end-state (pipe-shim diff = exactly the 2 intended lines); adaptations correct (#67502, #67646, bundled-snapshot rework); honest memory regression reporting; residual risk in flagged #67211 interaction + GUI spot-checks |
| 0007/0008 models-dev | **ORTHOGONAL** (uses upstream knobs; removes a genuinely upstream freshness mechanism that is dead weight here) | safe for the single-custom-provider egress-locked deployment; benefit magnitude reduced by upstream #67369; rebase hazard each models-dev refactor |
| 0004 image budget | **ALIGNED** | tunes upstream's own cache-aware mechanism rather than replacing it |
| 0001/0002/0003/0005s/0006 | **ORTHOGONAL** | HUB-specific transport/sandbox/egress mechanisms upstream does not and cannot provide |
| Cross-cutting: PR #137 vs #140 | merge-coordination hazard | spool-upload memory win must be rebased onto the v2.4.5 chain or it is silently lost |

## Notable evidence corrections for the audit record

1. The "rogue tool execution observed" premise is **retracted upstream** (#54697 reporter withdrawal); compaction cannot execute tools in stock code (stream ignores tool-call events; no `executeTool` reference in compaction.ts in either version). The real defect is availability (failed compaction), not integrity.
2. PR #151's claim that "upstream itself strips tools from compaction-family requests" omits that the cited path is the documented cache-losing degradation fallback (`compaction.ts:743-744` v2.4.3).
3. `C:/Temp/oc-build245` is not pristine upstream — it is upstream v2.4.5 **with HUB patches applied** (git working-tree modifications). All file reads there must be checked against `git show HEAD:<path>` when pristine content matters (I did this for models-dev.ts and model-request.ts; compaction.ts is unmodified).
