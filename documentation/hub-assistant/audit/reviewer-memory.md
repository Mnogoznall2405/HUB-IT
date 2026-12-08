# Independent memory/performance review — HUB-IT memory optimization PRs

Reviewer scope: memory methodology and realistic steady-state/peak effect of PRs #134-#137, #141-#147, #149-#151. I did not modify product code.

## 0. Executive verdict

The owner's skepticism is correct: **reduced allocations are not proof of reduced steady-state RAM**, and in this PR series most copy-chain changes are allocation-churn or transient-peak reductions only. Their steady-state effect for the target scenario is approximately zero.

More importantly, the measurement program's consolidated baseline matrix is materially wrong. The headline "light open-idle 520-535 MiB" values are produced by the deprecated quick analyzer, not by correct whole-tree accounting. The analyzer averages individual renderer/utility processes instead of summing all processes per sample. It therefore counts roughly one renderer where two exist and one utility process where three exist. The correct private-bytes steady-state for the light assistant-open scenario is approximately:

- **~640 MiB** for the original B-post131 run, including both conhost processes;
- **~621 MiB** for the replicated current-post-#135/#136 run without those conhosts;
- **~622 MiB** for the v2.4.5 preview run;
- **~638 MiB** for the markdown-rich multi-turn run;
- **~216 MiB** after close, which is correct because only one renderer remains and the multiplicity bug mostly disappears.

Thus the program is **not already at the top edge of the 350-550 MiB private-bytes target**. It is roughly **70-90 MiB above the upper edge** in the light idle-open state after the merged conhost work.

If every reviewed open PR merged exactly as written, the default-configuration steady-state reduction for "assistant open, light conversation, 15 minutes" is approximately **0 MiB**, because #149 is opt-in/disabled and everything else is transient/churn-only. If #149 is later enabled and the revival contract works end-to-end, the endpoint steady-state reduction is plausibly **~30 MiB**, bringing the tree to about **~590 MiB**, still above 550 MiB under private-bytes accounting.

The only already-merged reviewed changes with a real standing-memory effect are #135/#136: about **12.4 MiB** of conhost elimination. PR #149 is the only open PR with a meaningful steady-state mechanism, but as shipped it is disabled and therefore saves nothing.

There is also a metric-definition problem. Private Bytes measure commit, not physical RAM. The later private-working-set evidence says the loaded tree is already around **425-430 MiB PWS** after a multi-turn scenario. If the owner means physical RAM pressure, the target is arguably already met and much of this program is optimizing an accounting artifact. If the owner means commit charge/private bytes, the target is not met. That definition must be settled before judging success.

---

## 1. Methodology critique of the measurement program

### 1.1 Fatal aggregation error in the consolidated baseline matrix

`scripts/perf/memsoak_analyze.py` lines 52-67 build `roles` by appending every process row into one list per role and then averaging that list. For a sample with two renderer processes, this produces the mean memory of one renderer, not the sum of both. The same error applies to three utility processes. By contrast, `scripts/perf/memsoak_deep.py` lines 37-43 correctly aggregates rows per tick before summing.

The ledger itself says the quick analyzer under-counted infrastructure roles and renderer multiplicity and that the deep analyzer is canonical (`HUB_ASSISTANT_MEMORY_OPTIMIZATION.md` lines 717-719). Nevertheless, the later "consolidated baseline comparison matrix" at lines 916-984 matches the quick analyzer almost exactly.

I independently recomputed the archived runs with the deep analyzer and with a pre-milestone extraction that avoids teardown samples:

| configuration | ledger matrix +15m | correct whole-tree +15m | undercount |
|---|---:|---:|---:|
| A-preopt | 669 MiB | ~770 MiB | ~101 MiB |
| B-post131 original | 533 MiB | ~640 MiB | ~107 MiB |
| B-post131 replication/current merged conhost state | 520 MiB | ~621 MiB | ~101 MiB |
| C-clean upstream | 612 MiB | ~702 MiB | ~90 MiB, plus the documented missing-AgentTools caveat |
| D5 multi-turn | 535 MiB | ~638 MiB | ~103 MiB |
| B245/v2.4.5 preview | 524 MiB | ~622 MiB | ~98 MiB |
| close-state | ~216 MiB | ~216 MiB | approximately correct |

The error is not random noise. It is systematic role-multiplicity undercounting: about 75-80 MiB for the second renderer plus about 18-20 MiB for two additional utility processes.

Consequences:

1. The claim that B-post131 "already sits at the top edge of the 350-550 MiB target band" is false under private-bytes accounting.
2. The claimed open-idle versus close-state delta is understated. Correct current open-idle is ~621 MiB and close-state is ~216 MiB, so the lifecycle/hibernation prize is roughly **~405 MiB**, not ~300-320 MiB.
3. Every conclusion that uses the matrix absolute values needs rebasing. Some comparative era conclusions remain directionally valid because the error is similar across arms: post-#131 is still much lighter than preopt and lighter than clean upstream. But the target-achievability conclusion changes completely.

### 1.2 Private Bytes, RSS, and PWS are being mixed conceptually

`memory_soak.py` line 163 records `memory.private` and `memory.rss`. On Windows, `private` is private commit/private bytes, not physical resident memory. Raw RSS sums are not a valid physical total because shared pages are counted in multiple processes; the ledger itself later recognizes this and uses WMI Private Working Set.

The ledger is transparent about this at lines 1015-1022 and in the detailed baseline ledger. Independent summation of the archived rows agrees: the current light run is about **406-408 MiB PWS** against correctly summed private bytes of roughly **610-621 MiB** in the middle/late soak; idle empty-session PWS was ~376 MiB in the D3 run and loaded multi-turn PWS was ~425-430 MiB.

This creates two incompatible success criteria:

- **Private Bytes / commit target:** correct light open-idle is ~621 MiB; target not met.
- **Physical memory/PWS target:** even loaded multi-turn is ~425-430 MiB; target already met.

Calling either one simply "RAM" without qualification is overclaiming. Private Bytes still matter for commit charge, pagefile pressure, and worst-case faulting, but they are not steady-state physical RAM.

### 1.3 Probe anchoring and milestone extraction are fragile

The probe-end anchor occurs immediately after a cold open and one mock roundtrip. The +30s and +1m milestones are therefore startup-settling milestones, not steady state. Only +5m and especially +15m are plausible steady-state evidence.

The sample clock is nominally 1 Hz but degrades under load. For example, the B replication run has only 615 samples over ~914 seconds. This is acceptable for broad trends but not for precise few-MiB claims.

There is also a teardown artifact. `memsoak_deep.py` chooses the nearest sample to the milestone. In `memsoak-UPLB-post131`, the final sample at t=913.38 is after teardown has begun and lacks hub.desktop/renderer/bun rows; naive nearest-sample analysis reports an absurd +15m total of 85.9 MiB. A pre-milestone sample at t=911.76 shows the real tree, roughly 643 MiB. Any future analyzer must exclude post-`soakEnd`/teardown samples and preferably integrate a pre-milestone window.

### 1.4 Replication discipline does not meet the program's own gate

The ledger states a verification gate of "A/B pairs >= 10 per change" (line 282). The actual evidence is mostly:

- one run per configuration;
- two runs for B-post131 and the 7.7 MiB upload scenario;
- isolated one-off microbenchmarks for the copy-chain PRs;
- no end-to-end process-memory A/B for #141-#147 or #150;
- no OCR-driving scenario at all, explicitly admitted at ledger lines 30-44.

Run-to-run spread is material even in the same configuration. Effects below roughly 15-20 MiB cannot be established from one soak pair. The conhost results are an exception because the mechanism is directly observable at process granularity: a conhost process either exists or does not.

### 1.5 Allocation measurements are not memory measurements

Most PR evidence uses `GC.GetAllocatedBytesForCurrentThread`, `GC.GetTotalAllocatedBytes`, or a small Bun heap/external harness. These are valid allocation-churn measurements. They do not establish:

- steady-state private bytes;
- peak process private bytes;
- physical working set;
- post-GC retention;
- end-to-end effect in the real process tree.

Several PR bodies do honestly say "not standing memory." The problem is the program-level narrative, which sometimes folds these allocation wins into a memory-target story. They should be classified as CPU/GC/peak hygiene unless process-level evidence shows otherwise.

### 1.6 What is relatively sound

The large-upload transient methodology is comparatively good: two independent 7.7 MiB upload runs, direct process sampling, and same-wall-time comparison against the light arm. I reproduced the key renderer deltas from the raw `processes.jsonl` data:

- at t=20s: heavy-light renderer delta **+180.6 MiB** and **+188.5 MiB** in the two heavy runs;
- at t=60s: residual delta only **+16.9/+23.2 MiB**;
- at t=120s: residual delta **+13.8/+23.0 MiB**.

So the "~+185 MiB renderer-dominated transient per 7.7 MiB upload, dissipating within ~60s" claim is supported. The total/standing numbers drawn from the same runs were nevertheless reported through the buggy quick analyzer. Corrected whole-tree +15m values are approximately 621 MiB light, 643 MiB for the 36 KiB document run, and 661/667 MiB for the large-document runs. The true standing document-session increment is therefore roughly **20-45 MiB**, not a precise +28 MiB.

The harness remains a loopback mock-LLM scenario. It does not exercise production backend/network timing, real OCR, real model behavior, or multi-day accumulation.

---

## 2. Per-PR assessment

### Classification key

- **steady**: reduces memory that remains while the assistant is open and idle.
- **peak**: reduces transient peak during a workload.
- **churn**: reduces allocations/GC pressure/CPU without proven peak or steady reduction.
- **unproven**: mechanism or end-to-end effect not demonstrated.
- **conditional**: real only under a non-default flag/runtime/scenario.

### Summary table

| PR | claimed win | verified win type | realistic steady-state effect | realistic peak/churn effect | verdict input |
|---|---|---|---:|---|---|
| #134 schema cache | schema rendering reuse | churn/CPU; slight retention cost | ~0 in desktop tree; possibly tiny backend increase | removes repeated backend schema rebuild work | accept as CPU/latency hygiene, not memory |
| #135 detached spawn | remove bun conhost | **steady** | ~6.2 MiB while open | none | accept; small real win |
| #136 AgentTools WinExe | remove AgentTools conhost | **steady** | ~6.2 MiB while open | none | accept; small real win |
| #137 upload spool | remove 2x upload copies in bun | **peak** | ~0 | up to ~8-16 MiB bun transient per 8 MiB upload; <=~9% of the measured upload amplification | reasonable hygiene, not a RAM-target lever |
| #141 direct base64 decode | remove UTF-16 intermediate | churn + possible peak | ~0 | ~22 MiB allocation avoided per 8 MiB upload; actual RAM peak depends on GC timing | accept; trivial complexity |
| #142 OCR input streaming | avoid input materialization | peak | ~0 | about one input-file-size transient saved per OCR invocation; typically 1-10 MiB if large scanned PDFs | plausible but narrow; doubles input disk reads |
| #143 OCR output streaming | avoid output materialization | peak | ~0 | worst-case up to 8 MiB, realistic OCR text output often far smaller | marginal standalone value |
| #144 UI backpressure | bound queued response posts | peak-risk bound | ~0 | ~21 MiB single-response queue becomes ~0.35-1.0 MiB under stall | worthwhile insurance; no steady benefit |
| #145 SSE coalescing | fewer WebView posts | churn/CPU/UI latency | ~0 | large reduction in post count and fixed overhead; payload memory under a stall is mostly unchanged | accept for responsiveness/CPU, not RAM |
| #146 egress segments | remove MemoryStream copies | churn + modest peak | ~0 | ~16.5 MiB allocation churn avoided per 6 MiB body; actual peak saving perhaps only ~2-4 MiB | benefit modest; segment-bound defect must be addressed |
| #147 document stream-once | avoid full document copy | peak | ~0 | saves up to file size per eligible operation; negligible for small docs, meaningful near 10+ MiB | reasonable for large-file robustness, not target |
| #149 idle watchdog | exit idle AgentTools | **conditional steady** | 0 as shipped; ~30 MiB if enabled and idle | restart cost on next tool call | highest-value RAM PR, but unproven end-to-end and disabled |
| #150 frame payload adoption | remove per-chunk copy | churn | ~0 | ~16 KiB allocation avoided per 16 KiB response chunk (~8 MiB per 8 MiB response) | accept as churn hygiene; do not call it RAM reduction |
| #151 compaction tools strip | smaller compaction requests | churn/cost/latency, not RAM | ~0 | ~70-95 KiB transient garbage plus request-size reduction per rare compaction | justified for token cost if quality holds; irrelevant to memory target |

### 2.1 Merged #134 — backend MCP schema cache

**What it really changes:** `WEB-itinvent/backend/assistant_gateway/mcp.py` caches rendered per-tool schema entries keyed by tool object identity (`pr-134.diff` lines 9-44). RBAC filtering remains per request.

**Memory effect:** approximately zero in the assistant desktop tree and not a reduction in the backend either. It removes repeated transient rebuild work, but intentionally retains the rendered entries. That is a small standing-memory cost, likely tens of KiB to perhaps ~100 KiB depending on catalog size. It does **not** eliminate the "4+ simultaneous copies" of the catalog inside the opencode shim discussed in the MCP research. Those copies are client/runtime-side and untouched by this backend cache.

**Verdict input:** good CPU/latency hygiene; memory-neutral or very slightly negative standing memory. Complexity is low but cache correctness depends on the immutable/no-mutation assumption.

### 2.2 Merged #135/#136 — conhost elimination

**What they really change:** #135 uses `DETACHED_PROCESS` for brokered children (`pr-135.diff` lines 9-13); #136 builds AgentTools as a GUI-subsystem executable (`pr-136.diff` lines 9-10).

**Memory effect:** real steady-state reduction while the assistant is open. The process inventory shows two conhost processes at ~6.2 MiB private each. Removing both is a direct ~12.4 MiB private/PWS-class saving. Unlike allocation benchmarks, the mechanism is inherently retained-process elimination.

**Evidence caveat:** the #135 A/B total-tree delta was only ~5-6 MiB because one conhost remained and noise dominates. #136 initially lacked a full official-kit soak. However, the mechanism is direct and the later merged-state replication has no `other`/conhost rows, so the combined ~12.4 MiB claim is credible.

**Verdict input:** accept. Small but real, low complexity, one of the few true steady-state wins.

### 2.3 #137 — incremental upload spool

**Claim:** eliminate the shim-side chunks array plus `Buffer.concat`, about 2x file size in Bun heap per upload.

**Verified win type:** peak-transient reduction, not steady state.

The diff does replace in-memory chunk accumulation with a random dot-prefixed spool file and hardlink commit (`pr-137.diff` lines 43-47, 99-190). The unit A/B claim of 26.7 to 8.7 MiB heap+external for an 8 MiB upload is plausible as a Bun-heap measurement. It is not a whole-process memory measurement.

**Realistic magnitude:** at most ~8-16 MiB of Bun transient per maximum-size upload. In the measured end-to-end 7.7 MiB upload, the total renderer-dominated amplification is ~180-189 MiB. Even perfect elimination of a 2x shim copy is only about 15 MiB, or **under 9% of the observed amplification**. It cannot explain or solve the upload peak.

**Costs/complexity:** moderate. New file-handle lifecycle, cleanup, startup orphan sweep, hardlink failure handling, and Windows filesystem semantics. Disk write volume is not fundamentally worse than the original final write — roughly 1x file size either way — but it is spread across chunks and partial failed uploads now consume disk instead of memory until cleanup. Hardlink semantics are valid on same-volume NTFS but are another platform-specific behavior to maintain.

**Verdict input:** acceptable as large-upload robustness hygiene if the team values lower Bun heap peaks. Its steady-state benefit is exactly zero, and its effect on the dominant end-to-end upload transient is small.

### 2.4 #141 — direct base64 decode in the desktop bridge

**Claim:** avoid `GetString()` + `Convert.FromBase64String()` and decode directly with `GetBytesFromBase64()` (`pr-141.diff` lines 67-71).

**Verified win type:** allocation churn plus possible peak-transient reduction. No steady-state effect.

**Realistic magnitude:** the arithmetic is real. A 64 KiB binary chunk is ~87.4K base64 chars; as UTF-16 that is ~175 KiB before the decoded byte array. Avoiding it saves roughly 180 KiB of allocation per chunk, or ~22 MiB allocation across an 8 MiB upload. For a 6 MiB multimodal body, avoiding the large UTF-16 string is worthwhile churn reduction. But these objects are transient; post-operation retention is zero. Actual process peak saving depends on GC timing and concurrency and is not measured end-to-end.

**Complexity:** one production line plus tests, very low.

**Verdict input:** accept. This is good hygiene, but it does not move idle RAM.

### 2.5 #142 — brokered OCR input streaming

**Claim:** stream verified OCR input in 64 KiB chunks instead of holding a full managed copy (`pr-142.diff`).

**Verified win type:** peak-transient reduction in the AgentTools process. No steady-state effect.

**Realistic magnitude:** approximately one input-file-size copy avoided per brokered OCR invocation. For typical corporate scanned PDFs in the 1-10 MiB range, that is ~1-10 MiB of transient LOH memory. The 8 MiB benchmark is plausible but is a large-case benchmark, not evidence of typical savings. OCR is also conditional and was never exercised by the memory-soak scenario, a coverage gap the ledger itself admits.

**Cost:** the implementation reads the file twice — once for incremental hash verification and once to send. That is intentional and preserves the broker re-verification security model, but it is added disk I/O and latency. The security reasoning is broadly sound because the broker rehashes received bytes, but this is security-sensitive code.

**Verdict input:** reasonable if large OCR inputs are operationally common. Otherwise it is narrow peak hygiene, not a memory-target lever.

### 2.6 #143 — brokered OCR output streaming

**Claim:** stream worker `result.jsonl` pipe-to-file in 64 KiB chunks instead of materializing it in AgentTools (`pr-143.diff`).

**Verified win type:** peak-transient reduction. No steady-state effect.

**Realistic magnitude:** much smaller than advertised in ordinary use. The output cap is 8 MiB, so the benchmark proves the worst-case mechanism. But OCR output is predominantly text and structured layout data; for up to 20 pages it will often be tens or hundreds of KiB, not 8 MiB. In those common cases the avoided transient copy is also tens or hundreds of KiB — operationally minor.

**Complexity:** moderate and stacked on #142. Existing byte[] overloads preserve test coverage but still materialize, so tests do not prove production end-to-end memory shape.

**Verdict input:** acceptable if bundled with #142, but weak as a standalone memory optimization. No idle RAM benefit.

### 2.7 #144 — bounded WebView2 post backpressure

**Claim:** cap queued but undrained UI posts at 8, converting a potential ~21 MiB queue for an 8 MiB response into ~350 KiB.

**Verified win type:** real peak-risk bound under renderer stall. No steady-state effect.

**Mechanism assessment:** the concern is real in the unmodified design. An 8 MiB response encoded as base64 UTF-16 requires about 21.3 MiB of string payload memory. If the renderer/UI loop stalls while a pump posts fire-and-forget, that memory can accumulate in the UI queue. Theoretical worst case across 16 active API streams is much larger — roughly 340 MiB for sixteen maximum-size responses — although that is not a realistic single-user scenario.

**With the gate:** the strictly queued response-data posts are bounded at 8 x ~44 KiB, about **352 KiB**. That part of the claim is plausible. The complete worst case is somewhat higher because a producer blocked in the gate already holds the serialized JSON closure for its next post. With up to 16 active streams, add up to ~16 x 44 KiB (~704 KiB), giving roughly **1.0 MiB** for the response-data plane, plus small control frames. UI-thread bypass posts are not counted, but they execute on the draining thread and are not the main backlog mechanism. So the honest bound is "sub-MiB to about a MiB" rather than exactly 350 KiB.

**Does the stall scenario occur?** There is no direct production or harness measurement showing a runaway queue. It is plausible during renderer GC, heavy upload/client work, a hung page, or a modal/compositor stall. The large-upload measurements show renderer stress, but they do not measure this queue. Therefore this is insurance against a credible worst case, not a measured recurring memory saving.

**Complexity cost:** moderate-high for a concurrency primitive. The design considers UI-thread bypass and disposal, but any blocking boundary in a UI pump carries deadlock/shutdown risk. The tests are useful, not proof of all production interleavings.

**Verdict input:** justified as peak-memory robustness insurance for large streamed responses. It contributes nothing to idle steady-state RAM.

### 2.8 #145 — opportunistic SSE chunk coalescing

**Claim:** coalesce small chunks into 16 KiB frames, reducing 200 token-sized posts to 5 in a burst.

**Verified win type:** CPU/UI-loop/churn reduction; minor queue-overhead reduction. No steady-state effect.

**Important memory caveat:** coalescing does not reduce the payload-derived memory of queued data. Whether 80,000 bytes arrive as 200 small chunks or 5 large frames, base64 UTF-16 payload memory is still approximately 2.67x the byte count. What is reduced is per-post fixed overhead, structured clone frequency, UI iterations, and CPU. Under a renderer stall without #144, total queued payload memory still scales with response size. With #144, the queue is already bounded, so the incremental memory protection is small.

**Verdict input:** accept for responsiveness and CPU efficiency, not as a memory optimization. Complexity is moderate because ordering/flush behavior must remain latency-neutral.

### 2.9 #146 — zero-copy egress body segments

**Claim:** replace MemoryStream accumulation plus `ToArray()` with retained frame segments and one exact-size final assembly (`pr-146.diff`).

**Verified win type:** allocation-churn reduction and a smaller, often overstated, peak-transient reduction. No steady-state effect.

**Magnitude:** the measured allocation reduction from ~22.8 MiB to ~6.3 MiB per 6 MiB request is plausible because MemoryStream doubling causes repeated copying. But allocation reduction is not peak reduction. Approximate peak before is MemoryStream capacity (~8 MiB for a 6 MiB body after doubling) plus final `ToArray()` copy (~6 MiB), or ~14 MiB. Approximate peak after is retained segments (~6 MiB) plus assembly copy (~6 MiB), or ~12 MiB. Thus the true contiguous-process peak saving is perhaps **~2-4 MiB per 6 MiB request**, not 16.5 MiB. The 16.5 MiB number is GC churn.

**Missing-bound defect:** the segment accounting is not memory-shaped. See section 4.1. This is a correctness/robustness problem in a security boundary even if legitimate shim traffic uses 64 KiB chunks.

**Verdict input:** modest benefit, small production diff, but the segment-count/overhead accounting defect should block treating this as a clean bounded design. At minimum the bound analysis must be corrected before merge; do not justify it as a large RAM saving.

### 2.10 #147 — document stream-once loading

**Claim:** stop materializing every staged document into a full in-memory byte array (`pr-147.diff`).

**Verified win type:** peak-transient reduction for eligible document operations. No steady-state effect.

**Realistic magnitude by file size:**

- 36 KiB fixture: saving ~36 KiB — irrelevant;
- 1 MiB document: saving up to ~1 MiB — modest;
- 10 MiB document: saving up to ~10 MiB — meaningful transient reduction;
- larger workspace files: potentially more, but only for operations that remain stream-oriented.

The win is narrower than the title suggests. Many office/runtime/conversion paths still call `ReadAllBytes()` or base64-encode the content. PdfSharp import-mode editing deliberately materializes. Inherently byte-oriented handoffs are unchanged. Parsers themselves may allocate or decompress much more than the file size, so the isolated "document load allocation -99%" measurement is not an end-to-end operation peak measurement.

The freeze-hold design is conceptually sound in the write-once workspace model, but it turns a simple immutable byte array into an ownership/lifetime problem across many call sites. That is real complexity in document/security code.

**Verdict input:** reasonable large-file robustness work; negligible for small typical documents; zero idle-RAM effect.

### 2.11 #149 — AgentTools idle shutdown watchdog

**Claim:** exit the ~30 MiB AgentTools process after an idle window; upstream v2.4.5 can revive it lazily on demand.

**Verified win type:** conditional steady-state reduction. This is the only open PR with a real open-idle standing-memory mechanism.

**Magnitude:** direct process evidence supports **~30-31 MiB private bytes** and roughly high-20s MiB PWS while AgentTools is resident. If it exits, that memory is genuinely absent until the next tool need. In a light-conversation 15-minute scenario with a 10-minute idle window, the +15m endpoint would show the full ~30 MiB reduction, though the average saving over the whole 15 minutes is only about 10 MiB because the process is resident for the first 10 minutes.

**Critical caveat: as shipped it saves exactly nothing.** `HUB_AGENTTOOLS_IDLE_SHUTDOWN_MINUTES` is opt-in and disabled by default. The enablement depends on the v2.4.5 migration/revival contract and a shim-side configuration step. The upstream revival contract is source-verified in the ledger, but there is still no end-to-end harness proof that a killed server revives with retained tools and the replayed call succeeds.

**Correctness caveat:** in-flight calls are accounted, so termination during an executing tool call is indeed structurally blocked. There remains a narrow arrival/dispatch race: the watchdog can decide idle just before new stdin bytes are read or before the call filter increments the in-flight counter. The probability is small after a long idle window, but it is not literally impossible. A failed first call after idle would be user-visible unless upstream handles the disconnect cleanly.

**Complexity cost:** moderate: lifecycle, restart latency (~2.1 s initialize on first use), environment configuration, and MCP semantics. This is justified if the owner actually wants memory reduction, but it is not yet a proven merge-and-forget win.

**Verdict input:** highest-value RAM PR in the series, but classify as conditional/unproven until enabled by default or explicitly configured and validated end-to-end.

### 2.12 #150 — exact-size pipe frame payload adoption

**Claim:** eliminate the per-chunk `ToArray()` copy in the SSE hot path (`pr-150.diff`).

**Verified win type:** allocation-churn reduction only. No steady-state effect.

**Measurement critique:** "0 bytes allocated per chunk" is true only for the adoption step after a frame has already been read. It is not end-to-end zero allocation. The codec still allocates the payload array for every frame and now also a tiny header array. The honest end-to-end saving is the eliminated second copy: about **16 KiB per 16 KiB response chunk**, or about **8 MiB of allocation per 8 MiB response**. That is real gen0 churn reduction, perhaps some CPU benefit, but little peak or steady memory effect because chunks are ephemeral.

**Complexity:** low in lines of code, but subtle in ownership transfer. The zero-copy correctness depends on every frame payload being fresh, exact-size, and never reused. `MemoryMarshal` fallback preserves safety.

**Verdict input:** accept as churn hygiene if the ownership invariant remains documented/tested. Do not count it as RAM reduction.

### 2.13 #151 — strip tools from compaction requests

**Claim:** remove ~20-30k tokens and ~75-95 KiB of deep-copy garbage per compaction call.

**Verified win type:** token/cost/latency reduction plus small transient allocation-churn reduction. Not a memory optimization.

**Realistic magnitude:** per compaction request, the request body shrinks by roughly the serialized tool catalog size (~70 KiB class). Compaction is rare in normal short sessions and absent from the mock soak. There is no standing-memory effect and no measurable effect on the 15-minute assistant-open target. Peak effect is trivial unless compaction coincides with other memory pressure.

**Complexity:** one-line upstream patch, but it is still a persistent upstream behavioral patch that must be rebased/validated across v2.4.3/v2.4.5. The supplied 2.4.5 comparison shows the target `tools: context.tools` line still exists, but the surrounding compaction implementation changed substantially, so behavior must be revalidated after #140.

**Verdict input:** potentially worthwhile for cost/token budget, subject to summary-quality validation. Irrelevant to steady-state RAM.

---

## 3. Aggregate honesty check

### 3.1 Corrected current baseline

Using the correct whole-tree accounting:

- current light assistant-open idle after merged #135/#136: **~621 MiB private bytes** at +15m;
- markdown-rich multi-turn: **~638 MiB private bytes**;
- close-state floor: **~216 MiB private bytes**;
- large-upload standing state after dissipation: roughly **~660 MiB private bytes**, with a single-run uncertainty of at least tens of MiB.

The ledger's statement that B-post131 is already inside the target band is an analyzer artifact.

### 3.2 Expected total effect if all reviewed open PRs merge

For the target scenario — assistant open, light conversation, 15 minutes, default configuration:

| lever | steady-state contribution |
|---|---:|
| #137 upload spool | 0 |
| #141 base64 decode | 0 |
| #142 OCR input streaming | 0 |
| #143 OCR output streaming | 0 |
| #144 backpressure | 0 |
| #145 SSE coalescing | 0 |
| #146 egress segments | 0 |
| #147 document streaming | 0 |
| #149 idle watchdog, as shipped disabled | 0 |
| #150 frame payload adoption | 0 |
| #151 compaction strip | 0 |
| **total** | **~0 MiB** |

If #149 is enabled and no MCP/document activity occurs for the idle window:

- endpoint steady-state at +15m: **about -30 MiB**;
- resulting light-open private-bytes total: **about ~590 MiB**;
- still **~40 MiB above** the upper 550 MiB target boundary.

The remaining true structural levers are the ones already identified but not delivered by these PRs: assistant renderer/origin process architecture, renderer/WebView2 process lifecycle, or whole-shim hibernation. Corrected close-state data makes whole-shim hibernation worth up to ~400 MiB in the open-idle accounting model, but that is a product/UX lifecycle decision, not a copy-chain optimization.

### 3.3 Peak/transient aggregate

The copy-chain PRs are not worthless; they are simply mislabeled if sold as steady-state RAM reduction.

Plausible workload effects:

- **Large upload:** #137 can remove up to ~15-16 MiB of Bun transient for a 7.7-8 MiB upload. #141 reduces desktop allocation churn substantially. But the measured end-to-end transient is ~180-189 MiB renderer-dominated, so even optimistic combined savings are unlikely to transform the total peak. A 5-15% improvement might be plausible, but no post-merge end-to-end evidence exists yet.
- **Large LLM egress:** #146 reduces churn by ~16.5 MiB per 6 MiB request but probably peak by only ~2-4 MiB. #150 reduces response-path churn by response size. These are GC/CPU improvements more than RAM-capacity improvements.
- **Renderer stall during streaming:** #144 is meaningful worst-case insurance: tens of MiB or theoretically much more becomes roughly sub-MiB to ~1 MiB of queued response data.
- **OCR:** #142/#143 can reduce large-file transient LOH peaks in AgentTools, but realistic frequency and output sizes are unproven.
- **Large document operations:** #147 helps eligible large-file operations by up to file size, but many product operations still materialize bytes for functional reasons.

### 3.4 Is the program measuring the right thing?

Only partially.

It is measuring private bytes well at the raw sample level, but not analyzing them correctly in the consolidated matrix. It is measuring allocation reductions precisely, then sometimes talking about them as if they were memory reductions. It is mostly not measuring the actual owner-facing question: physical memory pressure and process-tree steady state under realistic workloads.

A corrected program should report, for every PR:

1. steady-state private bytes at +15m;
2. private working set at the same point;
3. peak private bytes and peak PWS during the specific workload;
4. allocation/churn as a separate non-RAM metric;
5. whole-tree role-summed values, never per-process averages masquerading as role totals;
6. enough replications to separate noise, with effects below ~15 MiB treated as unproven unless mechanism-direct.

---

## 4. Missing-bounds analysis

### 4.1 #146 segment accumulation does not have the claimed memory-shaped aggregate bound

The broker limits relevant to egress are:

- max egress data frame payload: 64 KiB;
- max request body: 6 MiB;
- aggregate buffered-body accounting cap: 16 MiB, charged at 2x payload bytes;
- max ingress frame rate: 512 frames/second;
- default/maximum egress lifetime: up to 15 minutes.

For legitimate shim traffic this design is fine in practice because the shim explicitly chunks request bodies into near-64 KiB frames. A 6 MiB body is about 96 segments, so list and object overhead is negligible.

But the broker protocol does not enforce a minimum payload size and does not reject empty `EgressRequestData` frames. `HandleEgressRequestData` checks only the maximum frame size and byte caps before adding `frame.Payload` to `BodySegments`. Empty frames add a `ReadOnlyMemory<byte>` list entry and retain a frame allocation while contributing zero to `BodyBytes` and zero to `AccountingBytes`. One-byte or tiny frames are only byte-accounted, not overhead-accounted.

Therefore the advertised "16 MiB aggregate buffered body memory" is not a real memory bound:

- the 16 MiB x2 accounting models payload bytes plus final assembly;
- it does not model list backing storage, `ReadOnlyMemory` struct size, byte[] object headers, alignment, or the five-byte frame overhead;
- empty frames bypass it entirely.

There is an indirect rate-times-time bound because the broker globally faults the shim after 512 frames/second and streams expire after at most about 15 minutes. At that rate the theoretical maximum is ~460,800 frames in 15 minutes. Even then, conservative unmanaged-looking managed overhead is material: 16 bytes per `ReadOnlyMemory` list entry alone is already ~7 MiB, before backing-array object overhead. Realistically the unaccounted overhead is likely in the tens-of-MiB range, not hundreds of MiB, because the ingress rate limit exists. But it is still outside the claimed 16 MiB memory bound and grows with time/rate rather than payload bytes. If lifetime or rate configuration changes, so does the accidental bound.

Conclusion: **the real aggregate memory bound is refuted as designed.** For conforming 64 KiB-chunk producers the issue is negligible; for a buggy or malicious shim it is an unaccounted memory-amplification path in a boundary that exists precisely not to trust the shim blindly. The optimization should not be treated as a clean bounded-memory design without segment-count/overhead accounting or small-segment coalescing/rejection.

### 4.2 #144 worst case with and without the gate

Without the gate:

- one maximum-size 8 MiB response can become about **21.3 MiB** of base64 UTF-16 payload queued for the UI thread;
- with 16 active API streams the theoretical maximum is ~341 MiB of response-data payload alone, though that is an extreme concurrency case;
- realistic single-user exposure is still tens of MiB if a large response coincides with a renderer stall.

With the gate:

- queued response-data posts are capped at 8 slots x ~44 KiB, about **352 KiB**;
- blocked producers can each hold one already-serialized next post; at 16 active streams that adds up to ~704 KiB;
- honest response-data-plane worst case is therefore roughly **~1 MiB**, plus small control frames and any UI-thread-inline posts;
- the pump-side channels/broker buffering still exist, so this is not a whole-process memory cap, only a UI-queue cap.

The scenario is credible but unmeasured. The PR is valuable as a worst-case bound, not as a demonstrated common-case saving.

---

## 5. Complexity-versus-benefit judgment

The complexity is not evenly justified:

1. **Clearly justified memory changes:** #135/#136. Tiny diff, direct process elimination, real ~12.4 MiB standing effect.
2. **Potentially justified lifecycle change:** #149. Real ~30 MiB mechanism, but currently disabled and dependent on revival proof. This is where memory effort should concentrate.
3. **Justified non-RAM hygiene:** #141, #150, probably #145. Low-to-moderate complexity, real CPU/allocation benefits, but should not be counted toward RAM targets.
4. **Conditional peak-hardening:** #137, #142, #143, #147. Useful for large-file robustness, but narrow, scenario-dependent, and irrelevant to idle steady state. Their complexity is tolerable only if large documents/OCR are real product workloads.
5. **Worst-case insurance:** #144. Complexity is justified if renderer stalls and large streamed responses are credible; it is not an ordinary memory optimization.
6. **Weakest risk/benefit shape:** #146. The production diff is small, but the true peak benefit is modest, the main benefit is churn, and the segment accumulation bound is defective.
7. **Not memory work at all:** #134 and #151. They may be good backend cost/latency/token changes, but should be removed from the RAM ledger or explicitly labeled non-memory.

---

## 6. Bottom line for the owner

The copy-chain program is mostly **peak and garbage-collection hygiene**, not steady-state memory reduction. If the owner expects these PRs to move assistant-open idle RAM, the honest answer is: **they will not, except #149 when enabled.**

The headline baseline is wrong by roughly 100 MiB because of the analyzer multiplicity bug. Correct current private-bytes posture is about **621 MiB light open-idle versus a 216 MiB close floor**. After all reviewed open PRs merge with default settings, expect it to remain about **621 MiB**. With #149 enabled, expect about **590 MiB** after the idle window. Neither is inside 350-550 MiB.

If the target is physical RAM rather than private commit, the PWS evidence indicates the product may already be inside the target band even under a markdown-rich multi-turn workload. In that case the entire target should be restated before more memory complexity is merged. If the target is private bytes/commit, the only plausible routes are structural lifecycle/process-count changes, not further copy elimination.

---

## Appendix — independent verification commands run

I did not rerun the product or modify code. I inspected the archived raw measurements and ran the repository analyzers, including:

- `python scripts/perf/memsoak_deep.py C:\Temp\memsoak-out\memsoak-B-post131-41d3ab1d`
- `python scripts/perf/memsoak_deep.py C:\Temp\memsoak-out\memsoak-B-post131-f47e6dea`
- `python scripts/perf/memsoak_deep.py` for A-preopt, C-clean, D5mt, B245, UPLB, UPL10MB, UPL10MBrep2 and CLOSE runs
- `python scripts/perf/memsoak_analyze.py` on the same families to confirm that the ledger matrix exactly matches the flawed quick analyzer
- ad-hoc read-only Python analysis of `processes.jsonl` to compare light/heavy renderer memory at identical wall times and to extract pre-teardown milestone totals

Key raw-data facts reproduced independently: B replication +15m ~621.1 MiB; B245 +15m ~621.5 MiB; D5mt +15m ~638.0 MiB; close +15m ~216.5 MiB; heavy upload renderer delta at t=20s +180.6/+188.5 MiB in two runs.
