# HUB Assistant Architecture Review — PR #133–151

Independent architectural, functional and security audit of the memory optimization
program. The audit did not trust green CI or prior developer reports: five independent
reviewer agents verified every finding against upstream source, official documentation
and empirical reproductions; the main reviewer independently re-verified all
load-bearing claims. Evidence reports with file:line citations are preserved in
`documentation/hub-assistant/audit/`:

- `reviewer-upstream.md` — upstream architecture alignment
- `reviewer-concurrency.md` — concurrency and lifecycle (includes empirical race reproductions)
- `reviewer-security.md` — security and trust boundaries
- `reviewer-memory.md` — memory/performance realism
- `reviewer-simplification.md` — patch chain classification and maintainability
- `integration-findings.md` — mechanical merge matrix and patch-chain analysis

Verdicts: **APPROVE** / **FIX** / **REJECT** / **SUPERSEDED BY UPSTREAM**.

---

## 0. Cross-cutting finding — the measurement methodology itself is defective

**Confirmed independently by the main reviewer.** The consolidated baseline matrix
undercounts total private bytes by ~88–100 MiB: the analyzer averaged same-role
processes instead of summing them. Raw `processes.jsonl` recomputation (B-post131,
t=913s): renderer runs as **2 processes** (77.6+82.1 MiB), utility as **3**, giving a
true total of **~621 MiB**, not the 533 MiB recorded in the ledger. Corrected matrix:

| scenario | recorded | corrected |
|---|---:|---:|
| B-post131 light open-idle @15m | 533 | ~621 |
| multi-turn @15m | 535 | ~638 |
| close-state floor | 216 | ~216 (correct) |

Consequences: (1) the 350–550 MiB target was never as close as the matrix suggested —
the current light-open state is ~70–90 MiB above the upper bound; (2) same-method A/B
comparisons remain directionally valid, but any scenario where renderer/utility process
COUNT differs between arms has distorted deltas; (3) all ledger numbers derived from the
analyzer must be recomputed before use in acceptance decisions; (4) Private Bytes is
commit, not physical memory — Private Working Set for the same runs is ~406–430 MiB, so
if the owner's intent is physical RAM the target may already be met; the metric must be
pinned down before further work. The upload-transient evidence (+181/+189 MiB renderer
per 7.7 MiB upload, dissipating in ~60 s) was validated against raw data and stands.

## 1. Cross-cutting finding — integration/merge-order hazard (owner's concern confirmed)

Mechanical test on a throwaway integration branch: all optimization PRs merge cleanly in
sequence **except #140**, and only in metadata files (`artifact-manifest.json`, ledger).
The real hazard is silent: **#140's `v2.4.5/0003-hub-document-transfer.patch` is the
pre-spool design** — neither the spool architecture nor its hardening exists in the
ported chain (verified: no `.spool-`/`dropUpload`/`bytesWritten` markers). Because the
v2.4.2 and v2.4.5 chains live in disjoint directories, git cannot flag this beyond the
manifest hunk; a careless conflict resolution reverts the entire spool architecture in
either merge order. **Gate: #140 must not merge until its v2.4.5 chain is re-ported from
the accepted state of the v2.4.2 chain (per verdicts below) and the kit rebuilt.** The
ledger conflict is trivial by comparison.

## 2. Per-PR verdicts

### #151 perf(shim): strip tool catalog from compaction requests — **REJECT**

The strongest convergence of the audit; all three examining reviewers plus main-reviewer
verification agree.

1. **Fights a deliberate, pervasive upstream design.** Cache-aligned compaction is
   intentional: v2.4.5 `compaction.ts:480` — "Keeping the normal request's prefix intact
   lets the summary reuse its prompt cache"; background precompute is timed to cache
   TTL; the AUTO cache policy places breakpoints at the last tool definition; all
   built-in shaping hooks are re-registered for compaction — that was the fix direction
   for upstream issue #48744 (closed completed), which required byte-identical
   system+tools between primary and compaction. #151 re-creates exactly the divergence
   class that issue fixed. The PR body's key evidence was misrepresented: the
   `tools: []` shrink path it cited is documented upstream (`compaction.ts:743-744`) as
   the path that "no longer share[s] a cached prefix" — a degradation fallback, not an
   endorsement.
2. **Cost-negative for the actual HUB deployment.** DeepSeek caching is automatic,
   prefix-from-token-0, with a ~50× hit/miss price ratio, and tool definitions render at
   the head of the prompt. Stripping saves ~25k hit-priced schema tokens but forfeits
   the cache on the whole conversation (~26× more expensive per compaction plus full
   prefill latency at the session's largest moment — quantified in reviewer-upstream.md).
3. **The security premise is refuted.** The "rogue tool execution" report (upstream
   #54697) was against v2.0.18 and was retracted/duplicate-closed; in the v2.4.x
   architecture the compaction path contains zero `executeTool` references and no
   tool-call handlers — verified independently in both trees. Tool calls in a compaction
   reply are never executed. The real upstream defect (#53242, open) is availability on
   GLM-class local models, which does not affect the DeepSeek deployment; upstream's
   chosen direction (#53370 `toolChoice:none`, cache-preserving) confirms the alignment.
4. **Negligible memory benefit** — ~75–95 KiB transient garbage per rare compaction
   event against a ~287 MiB standing bun footprint.
5. **A stock alternative exists**, making even a correct version of this unnecessary as
   a patch: the `session`/`compaction` plugin hook can delete the tool catalog with zero
   patching (verified in v2.4.5 `model-request.ts` — hook deletions propagate).

### #137 perf(shim): spool document uploads incrementally — **FIX**

The motivation is real (transient 2×-file-size elimination in the shim) but the
implementation has empirically reproduced correctness defects; the owner's findings are
confirmed with reproductions, not just analysis.

- **Race on spool creation — REPRODUCED** (`hub-documents.ts:81-90`): check-then-act
  across `await workspaceFolder`/`await fs.open`. Two concurrent first chunks for one
  upload id both received 204, the final request published a corrupt file (first chunk
  lost) and orphaned a `.spool-*` file. The pre-spool in-memory design did creation/
  append synchronously before the first await — the rewrite *introduced* this window.
- **Quota atomicity — REPRODUCED**: 8 concurrent distinct uploads all received 204
  despite `uploads.size >= 4 → 429` (`hub-documents.ts:83`).
- **Unserialized writes/finalize** (`hub-documents.ts:101-113`): concurrent
  `FileHandle.write` without ordering is documented-unsafe in Node; finalization can
  close/publish while a write is in flight. Expiry/drop can close a handle another
  request captured (`:26-36`, `:80`).
- **Startup sweep race** (structural): fire-and-forget sweep at module load is
  unsynchronized with request acceptance; Windows/Bun probes confirm unlink-then-write
  succeeds but the publish `fs.link` fails ENOENT.
- **Security weakening (limited)**: partial plaintext of failed/cancelled uploads now
  persists on disk with best-effort cleanup; the old design kept partials in memory
  only. Completed-upload atomic visibility and hash protection remain sound
  (reviewer-security.md).
- Required fixes: per-upload serialization (single writer chain or keyed mutex),
  atomic admission accounting, close-fencing for drop/expiry, startup sweep sequenced
  before acceptance, explicit partial-file lifetime policy. Merge-order note: content
  must target the v2.4.5 chain after #140 sequencing is decided.

### #144 perf(bridge): bound WebView2 post backpressure — **FIX**

- Confirmed: the .NET `SynchronizationContext` queue is genuinely bounded (8 posts,
  ~350 KiB–1 MiB realistic cap) and teardown ordering is correct. This is real
  worst-case insurance against the measured ~21 MiB/8 MiB-response pile-up.
- Owner's critique confirmed: `PostWebMessageAsJson` is asynchronous (Microsoft docs) —
  slot release means handoff to WebView2 IPC, not renderer consumption. The renderer-
  stall causal chain is unproven; the gate does not bound WebView2-internal/JS-side
  accumulation.
- **New defect found**: `IsRequestCurrent` is checked before the gate wait, but a
  producer blocked in the gate is not woken by request cancellation (the token covers
  only host disposal) — stale serialized JSON can be posted after the request is dead.
  Fix: re-check currency inside the posted callback, or wire cancellation into the wait.
- #145 compatibility verified: complementary, coalescer cap preserves the gate's byte
  arithmetic; composition is safe and should be documented as intentional.

### #146 perf(broker): egress bodies as zero-copy segments — **FIX**

- Copy reduction confirmed; interaction with #150 is compatible and necessary — segment
  retention is only correct because #150 makes payloads exact-size fresh arrays
  (security reviewer verified arrays are never pooled/reused). **Merge only after/with
  #150.**
- Owner's accounting critique confirmed with an empirical allocation harness: ×2 is not
  a memory bound — tiny frames cost 66–82 bytes each in reality; empty frames are
  accounted as zero yet still grow the list. The mitigation ceiling is indirect
  (512 frames/sec ingress cap × 15 min lifetime ≈ 460k tiny frames, still tens of MiB
  unaccounted). Fix: count fixed per-segment overhead, reject empty segments from
  accounting-free accumulation, cap segment count.
- Secondary: the final assembly runs under the broker `_sync` lock — a latency spike for
  unrelated frame handling on large bodies; consider assembling outside the lock.
- Measurement shape caveat: the PR body's evidence used 256 KiB frames while the broker
  limit is 64 KiB — production-shaped evidence should be regenerated.

### #147 perf(agenttools): stream document loads — **APPROVE** (with two notes)

- The byte-identity mechanism is empirically sound on Windows: while the freeze-hold
  (`FileShare.Read`) lives, write-open/rename/delete/replace are denied, a pre-existing
  writer makes the freeze open fail (fail-closed); all load sites keep the hold with
  `using`; OCR re-hash remains consistent. Residual caveats documented
  (reparse check-then-act, no file-index identity across reopens) are accepted risks
  within the workspace write-once invariant, not exploitable in the threat model.
- Note 1 (must fix, trivial): `desktop/Hub.AgentTools/README.md:90` still claims
  parse/hash use the same in-memory bytes — stale security documentation.
- Note 2: byte-oriented conversions still materialize full files by design in several
  paths — the streaming benefit is partial; do not overclaim in the ledger.
- Pre-existing (not caused by this PR): the outer artifact validate→copy→execute flow
  has its own window (validate source tree, execute copied tree); documented in
  reviewer-security.md as a separate hardening item, outside the sandboxed-shim threat
  model but worth closing.

### #149 perf(agenttools): idle shutdown watchdog — **FIX**

- Confirmed good: genuinely opt-in (invalid/missing env var disables), upstream v2.4.5
  revival is real (lazy `revive`, `retryAt: 0` on drop — `mcp/index.ts:662-667,772-783`)
  and **exactly-once is preserved**: upstream explicitly refuses to resend interrupted
  calls (`mcp/index.ts:1361-1401`) — no double-execution risk for non-idempotent tools.
- **Deployment blocker found**: the watchdog cannot currently be enabled at all —
  `HUB_AGENTTOOLS_IDLE_SHUTDOWN_MINUTES` is neither set nor in the shim's env allowlist
  (`OpenCodeBrokerSession.cs:63-70`), and the shim strips non-allowlisted variables. As
  written the feature is dead code.
- Owner's race confirmed: check-then-shutdown is not atomic — bytes can sit in the OS
  pipe unread, or be read after the idle check but before `EnterCall`; in-flight
  protection starts only inside the tool filter. Upstream fails such requests explicitly
  (no silent loss, but user-visible error).
- Owner's monotonic-time concern confirmed: the tracker uses
  `TimeProvider.GetUtcNow()` — wall clock, vulnerable to clock adjustments; must use
  `GetTimestamp()` monotonic deltas.
- Keep off-by-default even after fixes until an end-to-end revival proof exists in the
  HUB configuration.

### #140 perf(shim): migrate patch chain to upstream v2.4.5 — **FIX** (content sound, merge gated)

- Migration fidelity verified: patched `pipe-shim.ts` differs from the previous kit in
  exactly the intended adaptation lines; `hub-catalog.ts` byte-identical; 0006 correctly
  adapted to upstream's `Effect.fnUntraced` refactor; 0008 correctly re-targeted to
  upstream's new gzipped `bundled.js` mechanism. The PR honestly reports the +17.7 MiB
  bun regression — that regression needs its own investigation note before acceptance.
- Gate per cross-cutting finding 1: re-port the v2.4.5 chain from the accepted state of
  v2.4.2-chain patches (0003 spool if #137 fixed-and-accepted; drop 0009 since #151 is
  rejected), rebuild the official kit, re-pin the manifest, then merge FIRST in the
  sequence.

### #150 perf(broker): exact-size frame payloads zero-copy — **APPROVE**

- Correctness verified by two reviewers: exact-size fresh arrays per frame plus the
  full-array ownership check make adoption safe; no recycled-buffer corruption or
  cross-trust disclosure. Measured allocation elimination (16,408 → 0 bytes/chunk) is
  real allocation-churn hygiene. It is also the correctness prerequisite for #146.
- Scope honesty: this is transient allocation/CPU hygiene, not steady-state RAM.

### #145 perf(bridge): SSE chunk coalescing — **APPROVE**

- Streaming latency preserved (flush before every asynchronous wait), permission
  processing stays per-original-chunk, buffer reuse proven safe because base64
  serialization is synchronous inside the reuse callback. Caveat to document: any future
  deferred/zero-copy serializer invalidates that proof; cancellation intentionally
  drops the buffered partial.

### #141 perf(bridge): decode bodies straight from utf-8 — **APPROVE**

Small, ownership-preserving, rejection semantics unchanged; pure allocation hygiene.

### #142 perf(ocr): stream OCR input — **APPROVE**

Larger mutation window acknowledged, but the broker re-hash remains end-to-end
fail-closed: tampering causes rejection, never acceptance of unverified bytes. Best
paired with #147's freeze-hold.

### #143 perf(ocr): stream OCR output — **APPROVE**

Output remains parsed as untrusted JSONL with budgeting; partial output cleaned on
failure.

### #148 test(perf): soak window harness — **APPROVE**

Measurement infrastructure only; note it inherits the analyzer methodology defect —
the aggregation must be fixed before its output feeds acceptance decisions (see
cross-cutting finding 0).

### #139 docs(memory): evidence ledger — **FIX**

Content is the program's memory of record, but it currently carries the analyzer-bug
numbers as facts. Correct the matrix (and derived claims) against raw data before merge;
add the Private-Bytes-vs-PWS metric definition.

### Merged PRs — no rollback required

- **#133** measurement infra — sound; same analyzer caveat as #148.
- **#134** schema cache — secure (RBAC filtering stays per-request; only pure schema
  rendering cached). Not a memory optimization — reclassify in the ledger as CPU/
  allocation hygiene to keep the evidence honest.
- **#135/#136** detached spawn + WinExe — the only confirmed steady-state win so far:
  ~12.4 MiB (two conhost processes). Security boundaries unchanged.
- **#138** manifest re-pin — housekeeping.

## 3. Patch chain revision (simplification reviewer, verified)

| patch | classification | action |
|---|---|---|
| 0001 pipe-shim | necessary integration | keep |
| 0002 restricted spawner | security boundary | keep |
| 0003 document transfer | necessary integration / security boundary | keep, re-port per #137 verdict |
| 0004 stock websearch proxy | functional adaptation | keep |
| 0004 image-history budget | aligned with upstream's own cache-aware mechanism | keep |
| 0005 web-permission binding | security boundary | keep binding; `save: []` hunks replaceable by stock v2.4.5 `experimental.permission.save` deny policies at migration |
| 0005 vision egress budget | security boundary | keep |
| 0006 catalog gating | functional adaptation | keep; shim-side reimplementation feasible but prototype first |
| **0007 models-dev disable** | **duplicate of upstream, empirically a no-op** | **REMOVE** — server-side substitution already neutralizes it (`routes.ts:187`); stock `snapshot:false` covers the rest |
| **0008 strip snapshot payload** | justified optimization, wrong layer | **REPLACE** with the 5-line build-time substitution upstream itself uses (`script/models-snapshot.ts:110`) — drops a rebase-hazard patch |
| 0009 compaction tools | unjustified optimization | **DROP with #151 rejection** |

Net effect if adopted: upstream exposure shrinks toward 1–2 small patches plus HUB-owned
new files (which carry zero rebase cost), directly serving the maintenance-cost goal.

## 4. The honest memory verdict (memory reviewer, confirmed)

Almost the entire copy-chain is allocation-churn/transient-peak hygiene, not
steady-state RAM reduction. If everything approved here merges, light-open steady state
stays ~621 MiB (corrected). The real steady-state levers are: #135/#136 (landed,
~12.4 MiB), #149 (up to ~30 MiB but deployment-blocked and opt-in), close-path (already
works, ~216 MiB floor) and shim hibernation (owner decision pending). This does not make
the copy-chain worthless — the measured +185 MiB upload transient is real peak pressure
worth eliminating — but the program's framing must shift from "steady-state reduction"
to "peak/transient bounds + the two or three genuine standing levers", and acceptance
must be measured with correct process summation against whichever metric (Private Bytes
vs Private Working Set) the owner pins.

## 5. Required actions before any merge

1. Correct the ledger matrix from raw data; pin the memory metric definition. (#139)
2. #151: close unmerged (REJECT); drop patch 0009 from chains.
3. #137: implement serialization/atomicity fixes, then re-port onto v2.4.5 chain.
4. #149: fix monotonic clock, env allowlist wiring, admission fencing; keep off default.
5. #144: fix stale-post-after-cancel; document real coverage scope.
6. #146: fix accounting (per-segment overhead, empty frames, segment cap); re-measure
   with production-shaped 64 KiB frames; sequence after #150.
7. #140: re-port chain post-decisions, rebuild kit, re-pin manifest, merge first.
8. Remove patch 0007, replace 0008 with build-time substitution.
9. #147 README correction (one line).
10. Then merge in order: #140 → #150 → #146/#141/#142/#143/#145/#147/#148 → fixed
    #137/#144/#149 → corrected #139.

Audit artifacts (reviewer reports with full file:line evidence, integration matrix,
empirical reproduction harnesses) are preserved in `documentation/hub-assistant/audit/`.
