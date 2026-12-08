# Memory Baseline Ledger — HUB Assistant Memory Optimization Program

Measurement driver: `C:\Temp\memory_soak.py` (full QA stack: mock LLM 18199, loopback backend 18081,
vite preview 15181, scratch desktop + REAL bun/opencode shim, CDP 19447).
Scenario: readiness probe `fresh/normal/enter` (login, open assistant, one message to mock LLM,
ack received), then idle soak with assistant open. Sampling: whole desktop process tree, 1s interval,
psutil private/rss/cpu/io/handles. Analysis: `memsoak_deep.py` — milestone = single nearest tick
anchored to probeEnd. No fitting to targets: numbers are recorded as measured.

Machine load during measurement matters and is recorded per run.

## Config (b) — post-merge main @ df3b5f047 (PR #131 merged), current kit (pipe-shim 8.8 MiB, v2.4.3+10 patches)

Run: memsoak-B-post131-f47e6dea (2026-12-07 14:31-14:47), probe rc=0, probe duration 8.6s,
no early death, 898 samples. Frontend: post-merge dist. Machine: parallel dev sessions present but
no active builds during the soak.

Private Bytes per role (MiB), xN = process count:

| role          | +30s  | +1m   | +5m   | +15m  | peak  |
|---------------|-------|-------|-------|-------|-------|
| bun.exe       | 352.3 | 332.0 | 302.3 | 292.7 | 365.8 |
| renderer x2   | 169.5 | 153.8 | 153.2 | 158.7 | 220.6 |
| hub.desktop   |  54.1 |  54.7 |  56.8 |  53.5 |  60.4 |
| browser       |  39.8 |  37.5 |  38.8 |  39.9 |  45.8 |
| agenttools    |  30.9 |  30.8 |  30.9 |  30.8 |  31.2 |
| utility x3    |  29.3 |  28.2 |  28.5 |  28.4 |  29.3 |
| gpu-process   |  28.2 |  27.1 |  27.1 |  20.5 |  28.2 |
| other+crashpad|  15.5 |  15.2 |  15.2 |  15.1 |   —   |
| **total**     |**719.6**|**679.3**|**652.9**|**639.6**|**783.2**|

RSS total at +15m: 545.7 MiB (bun rss 163.0 vs private 292.7 — large committed-not-resident share).
CPU cumulative at +15m (whole run, mostly startup): hub.desktop 8.6s, gpu 7.3s, renderer 5.2s, bun 3.7s.
Bun private drains ~60 MiB over 15 idle minutes (352.3→292.7) — slow GC/release slope, still dominant
at 46% of total private.

Reference: owner manual baseline (real usage, different scenario) was 824.65 total / 465.04 bun /
162.97 renderers / 57.12 WPF / 31.20 AgentTools. Scenario differences documented, no fitting.

## Config (a) — pre-optimization main @ 7840f3eb8 (merge of #130), era kit (pipe-shim 18.6 MiB,
v2.4.3+7 patches, pre models.dev strip, cryptographically verified 286/286 vs preopt manifest)

Run: memsoak-A-preopt-1e319fa1 (2026-12-07 15:36+). Measurement notes:
- Two harness defects found and fixed before this run: (1) dev-layout artifact validation walks up
  from the artifact root for `desktop/opencode-shim/artifact-manifest.json`; staging the era kit
  inside the readiness repo resolved the POST-merge manifest -> hash mismatch -> bun never spawned.
  Fixed by staging each config kit in an isolated tree with its own era-correct trust anchor.
  (2) The strict readiness probe asserts first-non-empty provider/model catalogs, a guarantee
  introduced by post-merge patch 0006 (await-hub-catalog-activation). Pre-merge catalogs legitimately
  race (upstream async plugin activation). Probe variant `memsoak_probe.cjs` records
  catalogFirstCounts as evidence instead of asserting; action sequence identical. Evidence on (a):
  catalogFirstCounts provider=0 model=0 — direct confirmation of the era behavioral difference.
- Probe completed full scenario on preopt: ok=True, sendToResponseMs 911.
- Boot-phase observation: bun peak 461.9 MiB in aborted-probe run; confirmed 489.0 in the valid run
  (vs 365.8 post-merge) — consistent with owner's manual baseline (465.04) and pre-strip compile cost.

Milestones (private MiB), probe rc=0, no early death:

| role          | +30s  | +1m   | +5m   | +15m  | peak  |
|---------------|-------|-------|-------|-------|-------|
| bun.exe       | 476.5 | 460.0 | 426.9 | 426.6 | 489.0 |
| renderer x2   | 162.4 | 150.7 | 147.4 | 150.1 | 204.2 |
| hub.desktop   |  55.2 |  54.4 |  51.1 |  54.1 |  59.6 |
| browser       |  39.1 |  38.2 |  38.2 |  37.8 |  43.4 |
| agenttools    |  30.9 |  30.8 |  30.9 |  31.8 |  31.9 |
| utility x3    |  29.0 |  28.1 |  28.3 |  28.0 |  29.0 |
| gpu-process   |  28.2 |  27.1 |  27.1 |  27.1 |  42.3 |
| other+crashpad|  15.4 |  15.2 |  15.2 |  15.1 |   —   |
| **total**     |**836.7**|**804.6**|**765.2**|**770.5**|**891.9**|

CPU cumulative at +15m: hub.desktop 14.3s (vs 8.6s post-merge — heavier startup work), gpu 8.1s,
bun 5.0s. Desktop IO read 1769.7 MiB in (a) vs 356.5 MiB in (b) — the waterfall optimization
eliminated ~1.4 GiB of startup reads.

## A/B comparison — the merged era effect (private MiB, B minus A)

| milestone | total A | total B | delta  | bun A | bun B | delta bun |
|-----------|---------|---------|--------|-------|-------|-----------|
| +30s      | 836.7   | 719.6   | -117.1 | 476.5 | 352.3 | -124.2    |
| +1m       | 804.6   | 679.3   | -125.3 | 460.0 | 332.0 | -128.0    |
| +5m       | 765.2   | 652.9   | -112.3 | 426.9 | 302.3 | -124.6    |
| +15m      | 770.5   | 639.6   | -130.9 | 426.6 | 292.7 | -133.9    |
| peak      | 891.9   | 783.2   | -108.7 | 489.0 | 365.8 | -123.2    |

Reading: the merged optimization era (PR #131 + models.dev strip lineage) cut ~124-134 MiB of bun
memory and ~110-131 MiB total across every milestone. Preopt bun plateaus at ~427 idle; post-merge
bun keeps draining to ~293 at +15m. The delta is persistent, not a transient. Decomposition between
models.dev strip vs other causes comes from config (c). Renderer/desktop/browser/agenttools are
era-invariant within noise — the optimization effect is concentrated in bun exactly as predicted.

## Config (c) — clean upstream opencode v2.4.3 (commit 4e517ca4) + pipe-shim transport patch 0001 only

Run: memsoak-C-clean-d768a336 (2026-12-07 ~15:54-16:12), probe rc=0 full scenario completed.
Kit: pipe-shim.js 18.60 MiB (vs 18.62 preopt / 8.82 current — proving the entire bundle size
reduction came from patches 0007/0008 models.dev strip). Measured with post-merge desktop+frontend
to isolate the shim variable. NOTE: hub.agenttools.exe never spawned in this config (it is triggered
through HUB-patched document pathways absent in clean upstream) — totals therefore miss the ~31 MiB
agenttools constant present in (a)/(b); bun-to-bun comparison is unaffected.

Milestones (private MiB):

| role          | +30s  | +1m   | +5m   | +15m  | peak  |
|---------------|-------|-------|-------|-------|-------|
| bun.exe       | 438.4 | 418.3 | 396.4 | 397.9 | 454.0 |
| renderer x2   | 161.8 | 151.0 | 147.6 | 148.2 | 213.7 |
| hub.desktop   |  58.1 |  55.9 |  57.0 |  53.9 |  65.7 |
| browser       |  40.1 |  38.0 |  37.5 |  38.3 |  41.1 |
| utility x3    |  28.8 |  28.0 |  28.2 |  27.9 |  28.8 |
| gpu-process   |  28.3 |  27.2 |  27.2 |  27.1 |  42.4 |
| other+crashpad|   9.3 |   9.1 |   9.0 |   9.0 |   —   |
| **total**     |**764.8**|**727.5**|**703.0**|**702.3**|**830.0**|

## Three-way bun.exe decomposition (private MiB) — the core baseline finding

| milestone | (a) preopt 7-patch | (c) clean+transport | (b) post-merge 10-patch |
|-----------|--------------------|---------------------|-------------------------|
| +30s      | 476.5              | 438.4               | 352.3                   |
| +1m       | 460.0              | 418.3               | 332.0                   |
| +5m       | 426.9              | 396.4               | 302.3                   |
| +15m      | 426.6              | 397.9               | 292.7                   |
| peak      | 489.0              | 454.0               | 365.8                   |

Reading:
1. Clean upstream is NOT a low floor: ~398-438 MiB bun idle. Upstream itself is the biggest lever.
2. Preopt HUB patches cost +30-38 MiB over clean upstream (476.5 vs 438.4) — hub-documents, catalog
   machinery, MCP mediation, websearch proxy are real memory, not free.
3. Post-merge is 105-126 MiB BELOW clean upstream (397.9 -> 292.7 at +15m). models.dev strip is the
   largest single suspect; exact attribution requires a strip-only variant measurement in Stage 4.
4. Drain behavior: (a) and (c) plateau after ~5m (bun retains ~400-427); (b) keeps draining
   (352 -> 293, still falling at +15m) — smaller heap changes GC steady state.
5. Renderer/hub.desktop/browser/utility are invariant across configs within noise — all leverage
   is inside bun.exe and (separately) the WebView2 renderer population.

## Methodology gaps documented honestly
- JS heap vs native split inside bun: not yet instrumented. Pipe protocol has no memory endpoint;
  extending it requires desktop+shim changes. Planned as measurement-only patch during variant work.
- Sampling tick rate degrades under parallel machine load (1s nominal -> up to ~5s effective);
  milestone extraction uses nearest tick, worst-case +-3s placement error. Memory values themselves
  (private bytes) are immune to external pressure; rss may show trim noise under load.


## V1 — provider plugin pruning (28 of 30 dropped) vs V0 — measured 2026-12-07

Run: memsoak-V1-providers-431c4bd5, probe rc=0 full scenario, no early death.
Bundle: 6.76 MiB vs 8.82 (-23%). Patch: memsoak-kits/v1-provider-pruning.patch (69 lines).

| milestone | V0 bun | V1 bun | delta | V0 total | V1 total | delta |
|---|---|---|---|---|---|---|
| +30s  | 352.3 | 340.0 | -12.3 | 719.6 | 712.2 |  -7.4 |
| +1m   | 332.0 | 308.8 | -23.2 | 679.3 | 666.2 | -13.1 |
| +5m   | 302.3 | 282.8 | -19.5 | 652.9 | 639.9 | -13.0 |
| +15m  | 292.7 | 290.3 |  -2.4 | 639.6 | 649.3 |  +9.7 |
| peak  | 365.8 | 347.4 | -18.4 | 783.2 | 765.0 | -18.2 |

VERDICT: real but SMALL win. Boot/transient phase lighter (-18 MiB peak, -23 MiB at +1m),
bundle -2.06 MiB (compile cost, startup latency). BUT steady-state bun converges to ~290 in
BOTH — retained idle memory is NOT provider-driven. +15m total delta +9.7 is noise-level
(hub.desktop +5.6, agenttools variance). Provider pruning is not the big lever for idle RAM;
it is a boot-cost lever only. Program implication: the ~290 MiB retained bun idle floor must be
attacked where it actually lives — activation of core services/effect runtime/JSC heap behavior.
The v0instr heap split measurement decides between V2-style activation pruning vs runtime-level
memory management as the primary direction.


## JS heap vs native decomposition (v0instr instrumented run, memsoak-V0-instr-099aa052)

In-process memoryUsage sampled 1s for the whole soak (902 rows); joined to external sampler by
wall clock. probe rc=0. Milestone split (MiB):

| milestone | bun private | heapTotal | heapUsed | external+arrBuf | native~ (priv-heapTot) | heap share |
|---|---|---|---|---|---|---|
| +30s  | 316.4 | 54.7 | 61.9 | 25.1 | 261.7 | 17% |
| +60s  | 300.9 | 54.7 | 61.9 | 25.1 | 246.1 | 18% |
| +5m   | 275.4 | 54.3 | 46.0 | 11.8 | 221.0 | 20% |
| +15m  | 277.3 | 54.3 | 46.0 | 12.0 | 223.1 | 20% |

Time-series: heapUsed peaks 62.0 at ~105s (prompt/catalog transient), settles to EXACTLY stable
46.0 from t~137s onward — zero idle churn, GC fully settled. external drains 25.1 -> 11.8.
rss ~160 vs private ~277: ~117 MiB of bun commit is committed-never-resident.

bun runtime floor references (same bun 1.4.4 binary): trivial idle script private 55.7 rss 16.0;
trivial serve 56.9; --smol flag makes zero difference at baseline.

DECOMPOSITION of the ~277-292 MiB idle bun floor:
- ~54 MiB JS heap arena (heapTotal), only ~46 used
- ~12 MiB external/arrayBuffers
- ~56 MiB bun runtime baseline (irreducible for the runtime itself)
- ~150-160 MiB native residual: compiled bytecode/JIT products of the loaded module graph,
  sqlite, zones/arenas, thread stacks, ICU data. THIS is the pruning-addressable-but-unproven part.

Program implications:
1. JS-object-level optimizations (cache sizes, retention) attack at most the ~46-54 MiB heap
   portion — small. The floor is native-dominated.
2. Module-graph pruning CAN reduce native residual only if JSC retains less bytecode for
   physically-absent modules. V1 evidence: providers contributed little retained native (~0-15).
   The core agent-loop module graph is the bulk — lazy-loading it would be an upstream
   architecture change (out of scope per owner constraint).
3. bun private includes ~117 MiB committed-never-resident. If owner target is about ACTUAL RAM
   pressure, working-set-based numbers tell a gentler story (rss total ~545-594 vs private 630-640);
   reported honestly both ways, no metric swapping.
4. Realistic path to owner target 350-550 total: bun floor ~277-292 (maybe -20-40 with proven
   pruning), renderers ~148-158 (WebView2/front cache work is a separate significant lever),
   desktop+webview infra ~190 mostly fixed. Midpoint ~500-560 achievable only with renderer-side
   wins included; bun alone cannot reach it.


## V2 built-in plugin pruning — MEASURED (memsoak-V2-plugins-2365ed71, probe rc=0)

Pruned: ImageGenerateTool, MachineTools, AutomationTools, BrowserPlugin, CodeModeAgentsPlugin,
ForkNoticePlugin, HomeMemoryPlugin, WarmingPlugin, VcsHgPlugin, McpCodeModeDefaultsPlugin.
Bundle 8.78 MiB (vs 8.82 V0 — thin wrappers). memstats instrumented.

| milestone | bunPriv | heapTot | heapUsed | native~ | total priv |
|---|---|---|---|---|---|
| +30s  | 325.3 | 54.9 | 61.0 | 270.3 | 692.3 |
| +60s  | 309.7 | 55.0 | 61.0 | 254.7 | 658.8 |
| +5m   | 302.6 | 54.6 | 45.4 | 248.0 | 647.7 |
| +15m  | 275.9 | 53.1 | 43.0 | 222.7 | 643.6 |

peak bun 336.5 (vs 327.6 v0instr same-instrumentation control, 365.8 original V0).
total peak ~740-760 range.

VERDICT: NO durable private-bytes win. +15m bun 275.9 vs control 277.3 (noise).
native residual IDENTICAL to control (222.7 vs 223.1). Marginal consistent small reductions:
heapTotal -1.2, heapUsed -3.0, rss -6.7 — within single-run noise, direction positive but unproven.

CROSS-VARIANT SYNTHESIS (V1+V2 evidence): physical import pruning of leaf plugins does NOT move
the steady-state private floor. The floor = core agent-loop module graph + runtime reservations.
The mechanism is confirmed twice with independent prune sets. V3 developer services expect the
same outcome by the same mechanism (they are never activated in steady state anyway).
Implication for program: pivot weight to (1) renderer/WebView2 front (150-175 MiB, noisy),
(2) commit-reservation behavior, (3) V5 combo only if individual pieces prove out elsewhere.
V4 control-plane evaluation still open: VideoGeneration/polling loops DO run at steady state
(unlike leaf plugins) — mechanism differs, so V4 remains a live hypothesis.


## Renderer decomposition — CDP sidecar (memsoak-V0-renderer-534a2560, probe rc=0)

Per-renderer CDP Performance metrics sampled 5s for the full soak (146 samples, 12+ min span):

- JS heap FLAT: ~10.5 used / 11-12 total MiB, DOM nodes constant 467, docs 2 (portal + assistant
  iframe - assistant GUI in-process in this renderer, and LIGHT in JS terms).
- renderer private bytes x2 processes: 175.7 (+30s) -> 161.8 idle — JS heap explains only ~12.
  Renderer memory is chromium-native: V8 isolate, blink, compositing, font/raster caches.
- *** DEFECT-CLASS FINDING: JSEventListeners grows monotonically and linearly at idle:
  458 -> 658 over 12 min (~+1 per 3.6s, never plateaus). Memory cost small so far (heap flat)
  but UNBOUNDED — multi-day corporate sessions accumulate indefinitely. Suspect: timer-driven
  subscription re-registering per tick in portal or assistant GUI. Stage 6 must locate and fix. ***
- Second renderer process: docs=2 in ONE renderer means the other renderer process hosts no page
  documents visible here — candidate spare/prewarmed renderer or OOPIF. If spare: candidate waste
  ~30-70 MiB, investigate WebView2 renderer management in Stage 6.
- agenttools.exe constant 30.8 MiB all 15 min despite zero OCR activity after boot — idle-timeout
  shutdown candidate (aligns with lazy-start design; verify broker contract first).


## Listener-leak investigation state (handoff for next session)

Rate ~+1 listener / 3.6s sustained linear at idle on the /ai-agent page (458->658 / 12min).
Eliminated: opencodeFrameBridge.js (setTimeout-only, no addEventListener), AiAgent.jsx listeners
mostly paired with cleanup. Open candidates: portal polling hooks (useChatActiveThreadPolling,
ChatCallsProvider, AuthenticatedBootstraps, MainLayout — all have setInterval+addEventListener),
plus AiAgent.jsx effects at lines 177/261/313/326/434/545 not yet fully audited (line 261 webview
host listener — verify cleanup on re-renders; effect re-runs re-registering without cleanup is the
classic pattern). Discriminator experiment for next session: compare listener growth rate with
assistant CLOSED vs OPEN (needs two short soaks) — isolates portal-global vs assistant-scoped.
Also check assistant session-ui internals (readiness-public bundle) for heartbeat re-subscriptions.
NOTE: memory cost currently small (heap flat) — this is correctness/hygiene, not the memory lever
itself; do not overweight in the memory program priorities.


## Renderer structural decomposition — DISCRIMINATOR EXPERIMENT (memsoak-V0-discrim, probe rc=0 ok:True)

Method: standard soak; after probe completion the portal was navigated away from /ai-agent to
/database (assistant iframe destroyed) while CDP sidecar + process sampling continued.

RESULTS:
1. renderers x2 -> x1 after navigation. Assistant GUI runs in its OWN OOPIF renderer process
   (cross-origin site isolation: portal http://127.0.0.1:15181 vs assistant virtual host origin).
2. renderer private: 174.8 (assistant open) -> 82.5 stable (portal alone). => assistant OOPIF
   renderer costs ~90 MiB private; portal renderer baseline ~82 MiB. JS heap is only ~13 of it —
   the cost is chromium process/compositor baseline, NOT application JS.
3. Listener leak attribution: growth CONTINUES on plain /database page (17.7/min, linear, nodes
   flat, heap flat) => PORTAL-GLOBAL, assistant-independent. Listeners drop on navigation
   (1254 -> 386 observed across the navigation overlap) — accumulation is per-page-lifetime,
   not cross-navigation. Harness-vs-production caution: reconnect-churn hypothesis (4 listeners
   per websocket x ~4.4 reconnects/min ≈ 17/min arithmetic fit) NOT yet excluded — the loopback
   backend may not serve the realtime websocket, which production does. Attribution requires
   pre-load instrumentation (init script) — next session.

STRUCTURAL MEMORY MAP (assistant open, idle, MiB private):
  bun 277-292 | assistant renderer ~90 | portal renderer ~82 | hub.desktop ~54 | browser ~40
  agenttools ~31 | utility x3 ~28-30 | gpu ~20-29 | crashpad ~3 | other ~12
  total ~630-640. Target 350-550 => need -80 to -280.
  Even zeroing ALL of bun leaves ~350-370 => the target range REQUIRES the non-bun parts
  to shrink too; conversely hitting 550 needs only -80: candidates ranked by size/evidence:
  (1) assistant renderer ~90 — reducible only by same-origin collapse = SECURITY TRADE-OFF,
      owner decision required (LLM-rendered content isolation is the current posture);
  (2) portal renderer ~82 — chromium baseline, limited;
  (3) utility x3 ~28-30 — WebView2 service processes, some maybe disableable;
  (4) agenttools ~31 — eager-spawned local MCP, idle-shutdown blocked on upstream respawn
      semantics research;
  (5) bun native residual ~150-160 — mechanism unknown, pruning falsified.


## agenttools idle-shutdown — RESEARCH RESULT: dead end under constraints

Hub.AgentTools.exe is a type:local MCP server spawned by the shim restricted spawner
(OpenCodeAssistantRuntime.cs DocumentServerCommand) — eager spawn at shim startup confirmed
(runs from t=0 in every soak though the scenario never touches docs tools). Idle-self-exit
REJECTED: upstream mcp/connection.ts line ~107 — a dead connection is NOT respawned on next
tool use; tools fail permanently with "Reconnect it from /mcps" for the rest of the session.
Killing the idle server would break docs tools — functionality loss prohibited by owner.
Remaining theoretical path: upstream patch adding reconnect-on-demand for local servers —
touches MCP connection lifecycle core machinery, moderate risk, saves ~31 MiB. Deferred
pending owner prioritization; documented here so the research is not repeated.

## WebView2 flags audit

DesktopWebViewEnvironmentProvider.cs: production passes NO AdditionalBrowserArguments at all
(only PerfBench CDP port in test builds). Chromium defaults everywhere. Feature-disable flags
are undocumented sharp edges in WebView2 (support policy discourages); potential utility-process
savings small (~10-20 MiB across x3 utility processes) — parked as low-priority.


## bun memory-region decomposition — DECISIVE (VirtualQueryEx scan, live bun pid, V0scan run)

Region classification of the idle bun process:
- PRIVATE commit RW: 286.0 MiB across 107 regions — the private-bytes floor is anonymous
  DATA memory, allocated in arena/zone chunks (top region only 31.5, long tail 5-20 MiB,
  "part" regions = interior commits inside large reservations — classic JSC/WTF zone allocator).
- PRIVATE commit RWX (JIT machine code): ONLY 7.9 MiB — the floor is NOT JIT code.
- IMAGE RX 91.5 + R 30.6: bun.exe/dll images — shareable, not in private bytes.
- MAPPED: trivial (1.4).
- PRIVATE reserve: ~10 GiB VA in 99 regions — normal allocator VA reservations, uncommitted.

Combined with in-process memstats (JS heapTotal ~54, external ~12): ~220 MiB of the idle floor
is zone-allocated runtime + module-graph metadata spread across hundreds of arenas. No single
dominant region, no big switch. CORRECTION to the V1/V2 falsification framing: pruning effect
sizes (V1 removed 2 MiB of 8.8 bundle => expected ~5-7 MiB bytecode/metadata win) were WITHIN
the ±15 MiB run noise — pruning is not falsified, it is WEAK PER MEGABYTE. Meaningful reduction
via this path would require removing a large fraction of the core module graph = the prohibited
architecture fork. Practical conclusion unchanged: no big win in bun space within constraints.

## Process inventory detail (live command lines, V0scan)

- utility network service 13.1 | storage service 7.8 | audio service 7.5 (audio — does the
  portal need it? notification sounds; small/risky lever)
- gpu-process 27.1 (hardware accel; --disable-gpu trades to CPU/renderers — questionable)
- browser (main) 36.5 | crashpad 2.8
- conhost.exe x2 at 6.2 each = 12.4 MiB — console hosts for bun.exe/agenttools spawn.
  Console-subsystem executables get a conhost even when hidden unless spawned with
  CREATE_NO_WINDOW/DETACHED_PROCESS. Pipes don't need a console. MICRO-LEVER ~12 MiB,
  investigate broker spawn flags — product PR candidate if absent.

## Realistic lever inventory vs target (honest accounting, idle assistant-open)

target -80 (to 550) / -180 (to 450). Available without security/functionality loss:
conhost ~12 (if spawn flags missing) | audio ~7.5 (if unused) | utility tuning ~small |
desktop .NET GC tuning ~5-15 unproven | IPC/base64 copies — PEAK not floor. Total realistic
~25-40 => even the 550 edge is not guaranteed. Big levers all blocked: assistant renderer ~90
= same-origin collapse security trade-off (OWNER DECISION — formally raise); bun floor
structural; agenttools upstream-blocked. Alternative interpretation to raise with owner:
RSS-based accounting tells a gentler story (total rss ~545-595 in soaks) — committed-never-
resident commit inflates private bytes beyond actual RAM pressure.


## Stage 5 token baseline — MEASURED (memsoak-T1-tokens, instrumented mock, probe ok:True)

Real scenario request decomposition (bytes on the wire, utf-8 JSON):
- full request body: 82.3 KiB per agent step
- tool schemas: 70.1 KiB = 85% of the body — 73 tools, CONSTANT per-request overhead
- messages (system+user for a fresh single-prompt session): 12.0 KiB, 2 messages
- prewarm request (tools:0): 2.2 KiB

~70 KiB schema JSON ~= 17-20K input tokens PER REQUEST before any conversation content.
Owner Stage 5 premise confirmed quantitatively: schemas dominate input cost at session start
and remain a constant tax on every step as history grows. Per-tool size breakdown measurement
follows (which server/tool families cost what) — input data for deciding the cache/compaction
work precisely. Note: byte measurements are exact; token figures are estimates (~4 chars/token)
until a tokenizer-accurate pass for DeepSeek is added.


## Единый сравнительный отчёт оптимизаций (running optimization log, owner-required)

| # | change | metric | before | after | evidence | status |
|---|---|---|---|---|---|---|
| 1 | PR #131 startup opt | total private +15m | 770.5 (preopt) | 639.6 | memsoak A vs B | merged |
| 2 | PR #131 startup opt | bun private +15m | 426.6 | 292.7 | memsoak A vs B | merged |
| 3 | V1 provider pruning | bun +15m / bundle | 292.7 / 8.82 MiB | 290.3 / 6.76 | memsoak V1 | REJECTED (within noise) |
| 4 | V2 plugin pruning | bun +15m / native | 277.3 / 223.1 | 275.9 / 222.7 | memsoak V2 vs v0instr | REJECTED (no durable win) |
| 5 | MCP schema cache (PR #134) | strip invocations per tools/list | 1563 | 0 | test red/green | PR open |
| 6 | token wire baseline (informational) | schema bytes per agent step | 70.1 KiB (85%) | — | memsoak T1/T2 | measured |

Session state: T2 per-tool breakdown complete (hub corporate 66 tools = 62.7 KiB = 87%,
builtin 7 = 9 KiB, docs MCP tools absent from this scenario's catalog — verify whether docs
tools appear only after document-capable sessions, worth one check when docs scenario runs).


## Listener leak — multi-realm attribution (L1/L2 runs, probe ok:True)

Method: mid-flight monkeypatch of EventTarget.prototype.addEventListener via CDP in EVERY
realm (main page, assistant OOPIF iframe, portal service worker), 75-90s collection windows.

RESULTS:
- main page: 0 new registrations in 90s
- portal service worker (sw.js): 0 new — and static audit confirms only 7 fixed top-level
  registrations (install/activate/fetch/push/pushsubscriptionchange/message/notificationclick)
- assistant iframe (https://hub-opencode.local OOPIF): 9 in 90s (~6/min) — ALL "abort" listeners
  on AbortSignal — the fetch/streaming machinery of the assistant GUI networking layer
  (reconnect/poll cycles chaining signal listeners). NOT harness-specific: same shim+GUI in
  production; the pattern is reconnect-driven.
- Residual gap: metric grows ~17/min while attributed ~6/min — workers (markdown worker!)
  are invisible to realm patching (no CDP target) and are the suspected remainder.

REVISED interpretation: the only positively attributed source is the assistant GUI network layer. HONEST OPEN
QUESTION: /database growth in the discrim run is NOT explained by the iframe (renderers dropped
x2 -> x1 there, proving the OOPIF died) — candidate remainder: portal workers / page-specific
polling hooks on that page, never patched in that experiment. Attribution incomplete by design
of mid-flight patching; a pre-load (addInitScript) full-coverage run is the correct follow-up.
Memory impact remains small (heap flat). Severity: correctness/hygiene issue, NOT a memory lever.
Follow-up for a fix-oriented pass: instrument worker realms + capture listener function source;
check assistant GUI fetch wrapper for chained abort signals that never release (retry/timeout
compositors are the classic source).

## Compaction tool schemas — upstream evaluation (owner Stage 5 item 2)

packages/core/src/session/compaction.ts: the main compaction request construction passes
`tools: context.tools` (lines ~895, ~1055 transcript path) — full 70 KiB schema payload rides
every compaction request although compaction generates a summary and never invokes tools.
Some sub-paths already strip (line ~818 `tools: []` in the size-estimation/lead selection).
A minimal upstream patch stripping tools from compaction REQUESTS is well-bounded BUT touches
summary-generation behavior — needs validation that summary quality doesn't regress (the model
arguably benefits from knowing tool context when summarizing tool-heavy sessions). Frequency:
compaction fires only when context fills — per long session, not per message. Priority:
moderate token savings, upstream patch risk, owner decision flagged. NOT implemented.

## docs MCP tools absent from measured catalog

The 73-tool breakdown shows zero docs_* tools: builtin (execute/glob/grep/subagent/question...)
+ 66 hub corporate. The docs MCP server tools don't appear in the agent's tool surface in this
scenario — possibly session/workspace-conditional registration. Worth verifying in a
document-active scenario before relying on per-family percentages.


## Optimization log update — PR #135 detached spawn

| # | change | metric | before | after | evidence | status |
|---|---|---|---|---|---|---|
| 7 | PR #135 detached spawn | conhost count in tree | x2 | x1 | memsoak-D1 vs control | PR open |
| 8 | PR #135 detached spawn | other-role private MiB | 12.4 | 6.2 | memsoak-D1 +30s..+5m | PR open |
| 9 | PR #135 detached spawn | total tree +5m | 624.7 | 619.9 | memsoak-D1 vs v0instr | PR open (−5..6 consistent) |

Verification chain: standalone mechanism test (CREATE_NO_WINDOW -> 1 conhost child, DETACHED
-> 0), pipe echo probe with bun under DETACHED (stdio works), 28/28 isolation tests,
full-scenario probe rc=0 in the A/B soak. Second conhost belongs to bun-internal spawn of
Hub.AgentTools.exe — follow-up candidate in the restricted spawner patch surface.

## Open PRs pending owner review

- PR #133 measurement infrastructure + evidence ledger (CI green)
- PR #134 MCP schema cache, 96/96 tests (CI green)
- PR #135 detached spawn, 28/28 isolation tests + A/B proof (CI pending at creation)


## Optimization log update — PR #136 agenttools WinExe

| # | change | metric | before | after | evidence | status |
|---|---|---|---|---|---|---|
| 10 | PR #136 agenttools WinExe | agenttools conhost | 1 | 0 | direct spawn test both modes | PR open |
| 11 | PR #136 + PR #135 combined | tree conhost private MiB | 12.4 | 0 | mechanism-level both levers | PRs open |

Verification chain: published artifact subsystem byte 2 (GUI), MCP initialize handshake OK
through pipes under default and CREATE_NO_WINDOW spawning, 0 conhost children both modes,
125/125 AgentTools/OCR/document tests green. Harness note: hand-staged kit correctly rejected
by the signed artifact manifest validator — integrity control working as designed; e2e soak
follows the official kit rebuild.


## Lever review — audio utility REJECTED with evidence

Frontend static scan shows real audio/voice features in active use: voice meetings via
LiveKit (livekitSession.js, VoiceMeetingDrawer.jsx, VoiceAssignmentsTab.jsx), mic probe,
camera dialog, chat message sounds. The audio utility process (~7.5 MiB) is a legitimate
feature cost; disabling it breaks product functionality. Lever rejected — no further work.

## Endgame leverage accounting (post-merge 639.6 baseline)

| lever | MiB | status |
|---|---:|---|
| conhost family (PR #135+#136) | -12.4 | PRs open, proven |
| audio utility | 0 | REJECTED — real feature cost |
| same-origin renderer collapse | ~-90 | owner security decision |
| .NET GC tuning | -5..15 | unproven, low confidence |
| IPC copy reduction | peaks only | not floor |
| agenttools idle shutdown | -30.8 | blocked: upstream reconnect-on-demand needed |

Floor composition remainder: bun ~277 (runtime-dominated, pruning-proof), portal renderer
~82, assistant OOPIF ~90 (collapse decision), webview infra ~110, agenttools ~31.


## Compaction tools — structural resolution (compaction.ts exact call graph)

Deliver loop (line 648+) sends either prepared.request AS IS when the estimate fits the
budget, or the flattened/shrunk variant. prepared.request carries tools: context.tools
(lines 895/1055) — so the FIRST compaction attempt goes out WITH the full schema surface
(~70 KiB / ~18k tokens in the HUB configuration). The estimate itself counts tool schemas
(line 1284), inflating the size and making shrink more likely; the flattening path strips
tools explicitly (line 818: tools: []). Design consideration for the owner/upstream: a
summary grounded in knowledge of available tools is the only arguable benefit of sending
them — marginal versus guaranteed dead weight, since the model summarizes text and never
invokes tools during compaction. Empirical confirmation (instrumented mock payload on a
forced compaction) remains pending; harness support for scripted multi-turn + filler
responses is the prerequisite.


## Private working set measurement (D3-pws, first physical-memory numbers)

Per-process private WS via WMI perf counters (locale-independent), idle steady state:

| role | private bytes MiB | private WS MiB | share resident |
|---|---:|---:|---:|
| bun.exe | 273.0 | 125.0 | 46% |
| renderer x2 | 134.3 | 109.2 | 81% |
| hub.desktop.exe | 56.6 | 50.0 | 88% |
| browser | 36.0 | 28.3 | 79% |
| hub.agenttools.exe | 29.9 | 27.4 | 92% |
| gpu-process | 24.9 | 17.4 | 70% |
| utility x2 | 20.6 | 11.2 | 54% |
| other (conhost x1) | 6.2 | 5.7 | 92% |
| crashpad-handler | 2.8 | 1.6 | 57% |
| **TOTAL** | **584.4** | **375.7** | **64%** |

Decision-relevant findings:
1. Tree physical private footprint at idle is **~376 MiB private WS — already inside the
   350-550 target band** if the target means physical RAM pressure. Private Bytes overstates
   physical reality ~1.6x because ~208 MiB tree-wide is committed but never touched.
2. bun is the extreme case: 273 committed vs 125 physically resident — 148 MiB (54%) is
   never-resident reservation, consistent with the region scan (zone arenas committed ahead).
3. Raw rss sums (924 MiB here) massively overcount via shared pages — NOT a valid metric.
   Private WS is the honest physical measure.
4. Caveats: idle measurement — never-touched pages may fault in under real workload, so
   loaded steady-state private WS will be higher; measurement is decision-support, not a
   replacement target definition. Probe failure in this run was the known enter-submit
   harness flakiness, unrelated to memory data. Tree includes PR #135 detached binary
   (other x1). pws sampling is now part of memory_soak.py (PR #133 branch).


## Private WS under load — active-phase time series (D3-pws)

| phase | t | total pws MiB | bun pws MiB | total private bytes MiB |
|---|---:|---:|---:|---:|
| boot+scenario active | 46 | 403 | 135 | 637 |
| settling | 92 | 386 | 135 | 603 |
| idle steady | 182 | 376 | 125 | 584 |
| idle OS-trimmed | 303 | 251 | 125 | 578 |

First-order answer to the loaded-steady-state caveat: even at PEAK observed activity
(boot + full scenario) the tree physical private footprint is ~403 MiB — inside the
350-550 band. bun physical grows only ~10 MiB under activity (125 -> 135): the
never-resident committed memory stays never-resident even when working — it is
reservation overhead, not working data. Windows trims idle working sets further
(376 -> 251) without any functional impact. Strengthens the metric-interpretation
case: physical-pressure-wise the tree is already in the target band across all
observed phases; a true multi-turn long-session measurement remains the final
confirmation item.


## Markdown worker lifecycle — measured verdict: NOT a floor lever

Worker visibility measurement (D4-workers soak, post-scenario state):
- browser-level CDP Target.getTargets + flatten auto-attach: only page/iframe/service_worker
  exposed — no dedicated worker targets
- decisive resource-timing probe inside the assistant iframe: 90 resources loaded,
  ZERO worker bundle fetches (markdown.worker 650 KiB never requested), Worker
  constructor present and available

Conclusion: the markdown worker machine is truly lazy — in the readiness scenario state
it never spawned at all. Worker memory is conditional on rich-session content, not part
of the idle floor the program targets. Idle-terminate/state-machine patches are irrelevant
to the floor (nothing to terminate); they remain valid only for heavy-session peaks.
Deprioritized for the memory-floor program with evidence. The iframe renderer floor
(~80-90 MiB) is chromium-native dominated: page JS heap measured flat 10-11 MiB including
the full eager module graph, so JS-side reductions (bundle split, cache tightening) are
capped at low single-digit MiB against that floor.


## Multiturn long-session measurement (D5mt) — final confirmation evidence

Scenario: 10 markdown-rich turns (code blocks, tables, links per turn — realistic rendering
load via patched measurement mock) in one session, then 17 minutes idle observation.
Probe green end-to-end, 10/10 tool-bearing requests in mock log.

| phase | t window | total pws MiB | bun pws | renderers pws | private bytes |
|---|---|---:|---:|---:|---:|
| boot peak | ~16-50 | 456-514 | 150-154 | 156-207 | 708-791 |
| 10-turn active phase | 90-250 | 426-435 | 141-151 | 137-139 | 652-670 |
| idle 17 min after | 250-1224 | 424-430 | 136-141 | 135-141 | 637-665 |

Findings:
1. ZERO per-turn memory accumulation across 10 markdown-rich turns — process memory flat
   within noise through the whole active phase. The agent-loop/render path does not leak
   per turn at the process level.
2. ZERO slow idle growth over 17 minutes post-activity — pws stable 424-430.
3. Loaded realistic state settles ~425-430 pws — inside the 350-550 target band WITH
   session content present (vs 376 in the empty-session D3 run).
4. bun pws actually settled DOWN 141 -> 136 mid-soak (GC) — no upward creep anywhere.

Combined with D3 (empty session) this closes the loaded-steady-state caveat: physical
private footprint is inside the target band across empty, active, and loaded-idle states.
Remaining caveat honestly noted: 10 compressed turns in minutes is not a multi-day
corporate session; multi-day accumulation effects (listener-class slow growth) are not
excluded by a 20-minute measurement.


## Optimization log update — PR #137 incremental upload spool (Stage 6 P0-1)

| # | change | metric | before | after | evidence | status |
|---|---|---|---|---|---|---|
| 12 | PR #137 upload spool | 8 MiB upload peak heap+ext | 26.7 MiB | 8.7 MiB (−67%) | unit A/B bun harness | PR open |
| 13 | PR #137 upload spool | retained external post-GC | 17.1 MiB | 8.1 MiB | unit A/B | PR open |

Implementation: chunks append to random dot-prefixed spool file per upload; completion
validates signature head only (12 bytes) and commits via atomic no-clobber hardlink.
O(signature) memory regardless of file size. Functional suite: byte-identical multi-chunk,
no-clobber duplicate rejection, 415 bad signature without leftovers, zero orphans, startup
sweep for shim-restart orphans. Supply chain: full 10-patch chain applies cleanly to
pristine 4e517ca4, applied file byte-identical, manifest re-pinned. 160/160 desktop
document/upload/transfer tests green.


## Integration verification — merged main (#133-136+#138), soak E1fix-047b3941, probe rc=0

| metric | pre-merge main | merged main idle | delta |
|---|---:|---:|---:|
| total private bytes | 639.6 MiB | 616.5 MiB | −23.1 |
| total private WS | — | 403.9 MiB | physical band confirmed |
| conhost.exe count | 2 (12.4 MiB) | **0** | lever family closed |
| bun private / pws | 292.7 / ~125 | 273.6 / 130.9 | −19.1 private |
| probe end-to-end | rc=0 | rc=0 | no regression |

Milestone trend: +30s 673.9 -> +300s 611.5 -> idle 616.5 private MiB. agenttools 30.7 private /
28.4 pws steady. Desktop suite 2644/2644 green on merged main. Harness fix recorded:
artifact-root must be <kit>/kit (provider appends runtime/ itself).
