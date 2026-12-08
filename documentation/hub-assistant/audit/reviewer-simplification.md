# Simplification & Maintainability Review — HUB-IT opencode shim patch chain and optimization PRs

**Reviewer role:** independent architectural audit, simplification/maintainability axis.
**Method:** every patch read in full; every upstream claim verified against the actual v2.4.5 tree. Note on evidence base: `C:/Temp/oc-build245` is a git checkout whose **HEAD is clean v2.4.5** (`891bb1ba release: v2.4.5`) but whose **working tree already has the migrated HUB patch chain applied** (it is the PR #140 migration workspace). All "clean upstream" citations below use `git show HEAD:<file>` (verified unmodified upstream content); patched-state citations use the working tree and are marked as such.

---

## 0. Headline findings

1. **The true upstream-modification surface is much smaller than the patch chain suggests.** Most of the chain's bulk is `pipe-shim.ts` — a *new file owned entirely by HUB*, which never conflicts on rebase. The actual upstream-file exposure is ~8 files / ~200 lines: `cross-spawn-spawner.ts` (1 line), `exa.ts` (a few lines), `websearch.ts`/`webfetch.ts`/`mcp.ts` (~150 lines, patch 0005), `model-request.ts` + test (patch 0004-image), `protocol/groups/agent.ts` + 3 handlers + `provider.test.ts` (patch 0006), `models-dev.ts` (2 lines, patches 0007/0008).
2. **Patches 0007 and 0008 are eliminable today.** 0007 was *never effective* — HUB's own memory ledger admits it (`documentation/hub-assistant/HUB_ASSISTANT_MEMORY_OPTIMIZATION.md`: "patch 0007 was ineffective server-side — routes.ts:187 replaces the node; 0008 did the real work"). Stock embedder options cover 0007 completely, and upstream's own build-time module-substitution pattern covers 0008 without touching upstream source.
3. **PR #151 (proposed patch 0009, compaction tool stripping) should be rejected as an upstream patch.** Upstream *deliberately* includes the tool catalog in compaction requests for provider prompt-cache prefix alignment (upstream issues #63373, #25120 and PR #25100 — see §A.0009). The claimed saving is contingent on gateway cache economics the PR never measured, and — decisively — **the identical result is achievable with zero upstream patching through the stock v2.4.5 `session`/`compaction` plugin hook**, which receives a mutable tool catalog whose deletions propagate to the request (verified at `packages/core/src/session/model-request.ts`, see §A.0009).
4. **Parts of patch 0005 are now replaceable with stock config.** v2.4.5's managed-policy action `experimental.permission.save` (absent in v2.4.3) does exactly what the patch's hardcoded `save: []` does — as a config policy the shim already controls.
5. **The 2.4.3→2.4.5 migration is the best natural rebase-cost experiment available**: 9/10 patches reapplied with zero or mechanical adaptation; only one genuine code adaptation was needed (`EnvironmentUnavailable` → `EnvironmentHost.unavailableSpawnerLayer`, new patch 0009 in #140), plus one conflicted patch (0008) whose target mechanism upstream rewrote. That is a *good* rebase outcome — but it was luck of the churn distribution: the heaviest upstream churn in 2.4.5 landed exactly where HUB has or proposes patches (`models-dev.ts`, `compaction.ts`, environment layer).
6. **Most open optimization PRs (#141–#150) are HUB-owned .NET code with zero upstream rebase cost**, measured benefits, and small diffs. They are not maintenance liabilities in the upstream sense; the only real integration pain is around `artifact-manifest.json` (#137/#151 vs #140) and the #137↔#140 semantic regression trap.

---

## A. Patch chain classification

### Classification table

| # | Patch | Upstream files touched | Classification | Rebase cost/upgrade | Stock alternative in v2.4.5 | Verdict |
|---|-------|-----------------------|----------------|---------------------|------------------------------|---------|
| 0001 | add-protocol-v2-pipe-shim | none (new file only) | **NECESSARY-INTEGRATION** | Low: internal-API drift only | No | **Keep** |
| 0002 | restricted-mcp-spawner | 1 line (`cross-spawn-spawner.ts:159`) | **SECURITY-BOUNDARY** | Trivial | No (but export is upstreamable) | **Keep** |
| 0003 | hub-document-transfer | none (new file + hook in HUB's own pipe-shim.ts) | **NECESSARY-INTEGRATION** | ~Zero | **Partial**: stock `fs.read`/`fs.write` cover workspace transfer | **Keep; simplify download half optionally** |
| 0004-stock | stock-websearch-proxy | 1 line `exa.ts:9` + shim validation | **SECURITY-BOUNDARY** (egress control plane) | Low | **Partial**: SDK-plugin provider registration via `ctx.websearch.transform` | **Keep short-term; migrate to shim plugin** |
| 0005 | bind-web-permission-to-egress | 4 files, ~150 lines — largest real exposure | **SECURITY-BOUNDARY** | Moderate-high | **Partial**: `experimental.permission.save` policy covers the `save: []` aspect; binding itself has no stock equivalent | **Keep binding; replace save-patching with stock policy; evaluate full plugin implementation** |
| 0004-hub | hub-image-history-budget | `model-request.ts` + test | **FUNCTIONAL-ADAPTATION** (gateway multimodal budget) | Moderate | No direct stock config; hook-based message rewrite theoretically possible, unverified | **Keep** |
| 0005-hub | hub-vision-egress-budget | none (pipe-shim.ts only) | **FUNCTIONAL-ADAPTATION** | Zero | n/a (HUB protocol constant) | **Keep** |
| 0006 | await-hub-catalog-activation | protocol group + 3 handlers + tests, ~200 lines | **FUNCTIONAL-ADAPTATION** | Moderate-high | **Probably**: implementable in shim-owned code, but `Plugin.Service` is location-scoped — needs a prototype (§A.0006) | **Keep; prototype shim-side reimplementation post-migration** |
| 0007 | disable-models-dev-snapshot | 1 line `models-dev.ts` | **DUPLICATE-OF-UPSTREAM** — and empirically a no-op | n/a | **Yes, fully**: `models: { fetch:false, snapshot:false }` embedder option flows through `routes.ts:195` | **Remove** |
| 0008 | strip-models-dev-snapshot-payload | 2 lines `models-dev.ts` | **DUPLICATE-OF-UPSTREAM** (build-time mechanism) | High-churn file; mechanism itself changed in 2.4.5 | **Yes**: upstream's own `modelsSnapshotPlugin` build-time substitution; HUB build already uses the same BunPlugin pattern | **Replace with build-time module substitution** |
| 0009 (proposed, PR #151) | strip-compaction-tools | 1 line `compaction.ts` | **UNJUSTIFIED-OPTIMIZATION** as proposed | Textually trivial; semantically hostile to upstream direction | **Yes**: stock `session`/`compaction` plugin hook can delete the tool catalog with zero patching | **Reject as patch; if ever proven beneficial, implement via SDK plugin hook** |

### 0001 — add-protocol-v2-pipe-shim (50 KB, +1245 lines, new file)

**What it is:** the entire HUB integration — a framed binary protocol over stdin/stdout (protocol v2), host-brokered egress fetch (every HTTP request the shim makes is streamed through the desktop broker), environment allowlisting, host-supplied-config validation with fail-closed lockdown enforcement, and boot of the stock upstream server graph via the documented embedder API `ServerFetch.make` (`0001-add-protocol-v2-pipe-shim.patch:445-464`).

**Classification: NECESSARY-INTEGRATION.** This cannot upstream — it *is* the product's security architecture (brokered egress, no ambient network). It modifies zero upstream files.

**Rebase cost:** low but nonzero — not textual (a new file never conflicts) but semantic: it compiles against upstream *internal* APIs that drift: `ServerFetch.make` options shape, `Global` paths, `CrossSpawnSpawner`/`Environment` layer replacement API, effect-TS platform packages. Empirically the 2.4.3→2.4.5 drift cost was exactly one adaptation (the `EnvironmentUnavailable` move, #140's new patch 0009). The pipe-shim also hardcodes `version: "2.4.3"` in the app name (`0001` patch line 447) — a cosmetic per-upgrade edit that should ideally be build-injected.

**Stock alternative:** none. Upstream has no hosted/embedded mode with brokered egress; `ServerFetch.make` is itself the stock embedder API the shim already correctly uses.

**Verdict: keep.** Consider reducing API-drift surface over time by preferring documented embedder entry points (`makeWithContext`) where possible.

### 0002 — restricted-mcp-spawner (14 KB)

**What it is:** a pinned-argv spawn verifier inside pipe-shim.ts: only the exact configured local-MCP argv and the hash-pinned `rg.exe` may spawn, resolved to the sealed runtime directory; everything else hard-fails. Plus **the chain's smallest upstream diff: one `export` keyword** on `makeCrossSpawnSpawner` (`packages/util/src/cross-spawn-spawner.ts:159` — still unexported in clean v2.4.5, verified).

**Classification: SECURITY-BOUNDARY.** This is the execution-plane trust boundary inside the AppContainer model.

**Rebase cost:** trivial. A one-line export on a stable utility file; pipe-shim-internal logic has no rebase cost (though it consumes internal effect APIs: `Environment.makeLocalDriver`, `ChildProcessSpawner` — drift-sensitive but stable across 2.4.3→2.4.5).

**Stock alternative:** none — upstream has no restricted-spawner concept. However, the one-line export is a perfect upstreaming candidate ("embedders need to wrap/replace the spawner"); if upstreamed, the upstream diff drops to zero. Alternatively HUB could implement its own spawner over node `child_process` in shim-owned code — more custom code, not recommended.

**Verdict: keep.** Optionally upstream the export.

### 0003 — hub-document-transfer (6.7 KB; with #137's spool, ~10 KB)

**What it is:** new file `hub-documents.ts` (98 lines) — chunked upload (≤64 KiB chunks, 8 MiB cap, magic-byte signature validation, concurrent-upload and aggregate-byte budgets, no-clobber commit) and restricted download of generated output documents — plus a one-line intercept in pipe-shim's own `serve()` (`0003` patch line 122). **Zero upstream-file modifications.**

**Classification: NECESSARY-INTEGRATION.** But with an important verified nuance: the patch exists only because of *HUB's own protocol limitation*, not missing upstream capability:

- Stock v2.4.5 (and already v2.4.3) has `POST /api/experimental/fs/write` writing a **raw binary body** into the workspace (`packages/protocol/src/groups/fs.ts:84-95`, `Schema.Uint8Array` payload) and `GET /api/fs/read/*` streaming workspace files with range support (`fs.ts:37-46`) — both reachable through the shim's generic API proxy *today*.
- The upload chunker is needed because the pipe protocol carries API request bodies as base64 inside a single frame capped at `MaxApiRequestBodyBytes = 512 KiB` (`0001` patch line 49) — a HUB protocol constant, not an upstream one.
- The download half is already redundant with stock `fs.read` except for HUB's stricter name validation/confinement hygiene.

**Rebase cost:** ~zero regardless — all content lives in HUB-owned files.

**Stock alternative (partial):** (a) downloads could use stock `fs.read` now; (b) uploads could use stock `fs.write` if the pipe protocol grows streamed API request bodies (HUB-owned protocol work, symmetric with the existing egress streaming). The signature-validation layer is cheap defense-in-depth worth keeping in any design.

**Verdict: keep** — cost is minimal either way; treat the stock-migration of up/downloads as an optional simplification, not a requirement. Note PR #137 reworks only HUB-owned content of this patch (see §B).

### 0004-stock — stock-websearch-proxy (5 KB)

**What it is:** (a) pipe-shim validation changes relaxing the websearch/webfetch deny rule into an exactly-one-of-`ask`/`deny` contract when stock Exa search is configured — HUB-owned file, zero cost; (b) **one upstream line**: `exa.ts:9` endpoint becomes `process.env.HUB_EXA_MCP_ENDPOINT` so search traffic targets the corporate proxy instead of hardcoded `https://mcp.exa.ai/mcp` (still hardcoded in clean v2.4.5 — verified, no stock endpoint configurability exists anywhere in `packages/core/src/plugin/websearch/`).

**Classification: SECURITY-BOUNDARY** — the point is keeping search egress inside the brokered corporate trust plane.

**Stock alternative (partial, verified):** v2.4.5's stock plugin API registers websearch providers via `ctx.websearch.transform((editor) => editor.add({...}))` (exactly what the patch ends up using inside upstream code — see `packages/core/src/plugin/websearch/provider.ts` for the stock primitive and `packages/core/src/plugin/sdk.ts:12-22` for the embedder registration path). A shim-registered SDK plugin could provide a HUB search provider with any endpoint/headers in fully shim-owned code. Feasibility notes: SDK-registered plugins bypass the `plugin.use` policy gate (that check lives in the config-plugin module loader only, `packages/core/src/plugin/module.ts:53`), so the shim's `plugin.use *` deny does not block them; the stock exa plugin would remain registered but is inert in the shim (no `EXA_API_KEY` in the scrubbed environment, no integration connection) — though sharing the provider id `exa` should be avoided in favor of a distinct HUB id to make shadowing irrelevant.

**Verdict: keep now** (one upstream line is cheap), but schedule the plugin-based reimplementation — it eliminates the last upstream-owned line of this patch and moves all future drift into HUB-owned code.

### 0005 — bind-web-permission-to-egress (9.8 KB) — the largest real upstream exposure

**What it is, in upstream files:**
1. `webfetch.ts`/`websearch.ts` tools: create a caller-supplied permission request ID (`Permission.ID.create()`, passed as `id:` — itself a *stock* upstream feature, `packages/core/src/permission.ts:43-44` `readonly id?: ID`), and bind it into egress as an `x-hub-web-permission` header so the host broker can verify each web request carries a fresh, user-approved permission grant.
2. `save: []` replaces upstream's `save: Permission.site(url)` / `save: ["*"]` — kills "Allow always" for web actions.
3. `webfetch.ts` hardening: HTTPS-only, port 443 only (`url.protocol !== "https:" || url.port`), canonicalized URL before rule matching.
4. Redirect-chain re-approval: each redirect target gets its own approval flowing into its own request.
5. HUB-specific HTTP error strings (402/503) in `websearch.ts`.

**Classification: SECURITY-BOUNDARY.** The binding is the mechanism that prevents a prompt-injected model from self-authorizing web egress: approval is minted inside the permission flow and verified at the network boundary. No stock v2.4.5 mechanism correlates permission grants with egress requests — verified nothing comparable exists upstream.

**However — one component is now duplicated by stock config.** Verified in clean v2.4.5:
- `packages/core/src/managed-policy.ts` `saveDenied()` matches `experimental.permission.save` deny policies per `tool:resource`;
- `packages/core/src/permission.ts` (~line 271 in the evaluate flow): `const saveDenied = ... ; const save = saveDenied ? undefined : input.save` and saved approvals are ignored — functionally identical to the patch's `save: []`, including hiding the "Allow always" affordance;
- the policy source is `entry.info.policies` — the same config-policies array the shim already validates and controls. **This action did not exist in v2.4.3** (verified absent from v2.4.3 `managed-policy.ts`/policy schema), so the patch was justified when written; the migration to 2.4.5 is the moment to switch. Stock replacement: add `{action:"experimental.permission.save", resource:"webfetch:*", effect:"deny"}` and the websearch equivalent to the embedded config policies and drop those hunks.

**Rebase cost:** moderate-high — four upstream files in a tool surface that upstream actively evolves (though 2.4.3→2.4.5 left these files nearly untouched, so short-term cost is low).

**Stock alternative for the binding itself:** none direct. A full shim-owned reimplementation is conceivable (custom SDK-plugin webfetch/websearch tool implementations that assert permissions themselves and stamp the header), but requires confirming plugin tools can shadow/replace built-in tools — unverified; note the *websearch provider* half is straightforwardly portable per §0004-stock. Flagged as post-migration investigation, not a current blocker.

**Verdict: keep the binding; strip the now-duplicative `save` hunks in favor of stock policy during/after the 2.4.5 migration; investigate plugin-based reimplementation to shrink the last upstream surface.**

### 0004-hub — hub-image-history-budget (5.3 KB)

**What it is:** retunes upstream's oldest-image compaction in `model-request.ts` — byte trigger 25→5 MiB, target 15→4 MiB, adds a count trigger (6→4 images), customizes the removal notice — plus test updates. Clean v2.4.5 still has hardcoded 25/15 MiB constants and **no count-based trigger and no config surface for either** (verified `packages/core/src/session/model-request.ts:51-54`).

**Classification: FUNCTIONAL-ADAPTATION** — the corporate gateway accepts at most six current image parts and a tighter multimodal byte budget; without this, long image conversations hard-fail at the gateway instead of degrading gracefully.

**Rebase cost:** moderate — one function (`boundImages`) plus its test file; the function survived 2.4.3→2.4.5 textually intact (migration applied cleanly).

**Stock alternative:** no config exists. In principle a plugin hook could rewrite media parts in outbound request messages (the hook surface exposes mutable messages), but replicating the cache-stable batch-cut logic in a hook is unverified and arguably more fragile than the patch. Not recommended.

**Verdict: keep.** This is legitimate corporate-requirement adaptation, small and stable.

### 0005-hub — hub-vision-egress-budget (3.3 KB)

**What it is:** pipe-shim.ts only — raises the LLM-endpoint egress request body cap to 6 MiB (vs 1 MiB default) so image-bearing completions requests pass; non-LLM egress stays at 1 MiB.

**Classification: FUNCTIONAL-ADAPTATION.** Zero upstream exposure, zero rebase cost. Trivially keep.

### 0006 — await-hub-catalog-activation (12.7 KB)

**What it is:** wraps `agent.list`/`model.list`/`provider.list` in `hubCatalogRead` — in the shim app, catalog reads await plugin activation (bounded 10 s → tagged 503). Requires modifying the protocol group (`ServiceUnavailableError` on `agent.list`), three handlers, plus ~150 lines of tests. Verified: upstream deliberately serves catalog reads *while plugins still activate* (v2.4.3 test "catalog reads answer while plugins are still activating"), and v2.4.5 upstream still only uses `Plugin.awaitActivation` for automations, never catalog reads — so no duplication.

**Classification: FUNCTIONAL-ADAPTATION** — HUB's composer has no provider/model picker; a transient empty/partial catalog is a hard user-facing failure rather than a self-healing UI state. Legitimate requirement.

**Rebase cost:** moderate-high — the protocol/schema hunk is the costly part (API contract surface), plus three handlers and a test file that upstream may rewrite freely.

**Stock alternative (partial verification — feasible but non-trivial):** the behavior is implementable **in shim-owned code** without touching protocol/handlers, because the shim owns the entire request path (`serve()` in pipe-shim.ts) and the embedder API `ServerFetch.makeWithContext` returns the built service context (`packages/server/src/fetch.ts`). Caveat found during verification: `Plugin.Service` is a **location-scoped** node (`packages/core/src/plugin.ts:317` `Node.makeLocationNode`), not a global one — so the shim cannot simply read it from the boot context; it must resolve the target location's service graph (the shim serves exactly one embedded workspace location, which bounds the complexity) before awaiting activation and forwarding `/api/provider|model|agent` reads. Feasible and fully upstream-clean, but medium complexity — it should be prototyped before committing. If it verifies, the patch shrinks from ~200 lines across 6 upstream files to shim-owned code only.

**Verdict: keep the behavior. Prototype the shim-side reimplementation after the migration; if the location-resolution complexity proves out, drop the protocol/handler/test diffs.** Even if the prototype fails, this patch is legitimate adaptation — the cost is inherent to the requirement, not waste.

### 0007 — disable-models-dev-snapshot (419 bytes)

**What it is:** one line: `export const node = configured()` → `configured({ snapshot: false, fetch: false })`.

**Classification: DUPLICATE-OF-UPSTREAM — and empirically a no-op in the shim.** Evidence chain:
1. Clean v2.4.5 `packages/server/src/routes.ts:195`: `ModelsDev.node.replace(ModelsDev.configured(options.models))` — the server graph *always* replaces the default node with one configured from the embedder's own `models` option. Same wiring in v2.4.3 (`routes.ts:187`). The patched default is therefore never used in the shim's server graph.
2. HUB's own memory ledger admits it: *"patch 0007 was ineffective server-side — routes.ts:187 replaces the node; 0008 did the real work"* (`documentation/hub-assistant/HUB_ASSISTANT_MEMORY_OPTIMIZATION.md`).
3. The stock options exist in both versions: `ModelsDev.Options` has `fetch`/`snapshot` booleans (v2.4.5 `packages/core/src/models-dev.ts:743-747`; v2.4.3 lines 690-694), and the shim already passes `models: { fetch: false }` in its own boot (`0001` patch line 450) — adding `snapshot: false` there is a one-line edit **in HUB-owned code** with the exact runtime effect the patch intended (`models-dev.ts` v2.4.5: `options?.snapshot === false ? undefined : yield* bundledSnapshot(speeds)` around line 984).

**What breaks upstream without models.dev freshness (audit question):** in the shim, nothing — fetch is disabled anyway, the provider catalog comes entirely from the embedded config (`providers.hub`), and the models.dev data only feeds stock model-picker metadata (context limits/costs) that the hub provider definition supplies. For stock upstream users the snapshot is the offline-boot floor of the model catalog — irrelevant to HUB.

**Verdict: remove outright** (add `snapshot:false` to the shim's `models` option — a pipe-shim.ts edit). Even removal-without-replacement is defensible since the patch is a proven no-op, but the option line is the correct end state.

### 0008 — strip-models-dev-snapshot-payload (775 bytes)

**What it is:** replaces the bundled-catalog import with `const snapshotText = "{}"` (2.4.2 form) / `const bundled = "{}"` (2.4.5 migrated form) so the multi-MB catalog is not embedded in the shim bundle.

**Memory/binary cost evidence (audit question — is this unjustified?):** real and measured. `snapshot.txt` is **10,278,395 bytes** in both versions (byte-identical size; verified in both trees). Without the strip, the HUB build (plain `Bun.build` in `tools/build-pipe-shim.ts`) embeds the raw text as a string constant, roughly doubling the 9.2 MB `pipe-shim.js` bundle and materializing ~10 MB of string at module evaluation. HUB's ledger estimates "−10.7 MiB parse+heap" for the strip and attributes part of the post-merge bun memory reduction to it. **The need is proven — this is not an unjustified optimization.**

**Classification: DUPLICATE-OF-UPSTREAM — wrong layer, stock mechanism exists.** Upstream itself never ships this payload via source patching: clean v2.4.5 `packages/core/script/build.ts:36` builds with `plugins: [modelsSnapshotPlugin(await bundledModelsSnapshot())]`, and `packages/core/script/models-snapshot.ts:110` implements `build.onLoad({ filter: /models-dev[/\\]bundled\.[jt]s$/ }, () => ({ contents, loader: "js" }))` — **build-time module substitution**. HUB's own `tools/build-pipe-shim.ts` already uses the identical pattern (`wsReexportPlugin`, lines 13-21). A five-line BunPlugin substituting `export const bundled = "{}"` for the `models-dev/bundled` module achieves the identical result with **zero upstream source modification**.

**Rebase cost evidence:** this was the *only* patch that conflicted in the 2.4.5 migration, precisely because upstream rewrote the mechanism (`snapshot.txt` direct import → `bundled.ts` indirection). The build-time approach is immune to that churn — it keys on the module path, not the source content.

**Verdict: replace with build-time substitution; drop the patch.** Combined with removing 0007, this deletes `models-dev.ts` from the patch chain entirely — eliminating exposure to one of the highest-churn files upstream.

### 0009 (proposed in PR #151) — strip-compaction-tools

**What it would be:** one line — delete `tools: context.tools` from the compaction request in `compaction.ts`.

**Verified upstream facts (2.4.5 clean):**
- `packages/core/src/session/compaction.ts:891` still contains `tools: context.tools` — upstream has **not** stripped it; the PR is not duplicating a fix.
- Upstream *deliberately* keeps tools in compaction requests for **prompt-cache prefix alignment**: issue anomalyco/opencode#63373 (type/bug, closed) complains that an older compaction implementation "drops tools, so it no longer shares a prefix with the normal conversation request… near-zero cache hit"; issue #25120/PR #25100 ("cache-aligned compaction") document ~90% compaction cost reduction *from cache alignment including identical tool definitions*. Whether HUB's gateway prices cache reads lower is unknown — and the PR never measured it. If caching applies, stripping tools *increases* compaction cost; if not, it saves the 20–30k schema tokens claimed. **The benefit is unproven and provider-dependent — UNJUSTIFIED-OPTIMIZATION as proposed.**
- The deep-copy sanitization cost the PR cites (~75–95 KiB/call) exists regardless of the patch: `model-request.ts` `prepare()` deep-copies schemas for the hook surface on every request before hooks even run (verified in the prepare flow, `given` map construction). The patch does not remove that cost; only not passing `context.tools` at the call site would, and that is what the patch does — but the copy cost is trivial next to token economics either way.
- **Decisive stock alternative**: the compaction flow runs `prepare("compaction", input, agentHook("compaction", input.agent))` (clean v2.4.5 `packages/core/src/session/model-request.ts`, final Service.of literal) — the `session`/`compaction` plugin hook receives the mutable `tools` record, and entries deleted by a hook never reach the request (`shaped.tools` is read back into `hooked`; missing entries are dropped — verified lines ~311-353, with the comment "Entries matching neither were invented by a hook and are dropped"). A shim-registered SDK plugin (stock `SdkPlugins.Service.register`, `packages/core/src/plugin/sdk.ts:22`, bypassing the `plugin.use` gate which only covers config-loaded targets per `module.ts:53`) can empty the catalog for compaction with **zero upstream patching**. Additionally the `session`/`http.request` hook fires per request with `kind: "compaction"` discrimination and upstream's own provider plugins rewrite requests there (`model-request.ts:374-380`; examples in `plugin/provider/azure.ts:459`, `github-copilot.ts:425`).
- The file is high-churn: the 2.4.3→2.4.5 compaction diff (`compaction-243-vs-245.diff`) rewrote the LLM client interface, event model, error classification and streaming loop — the worst possible place to hold even a one-line patch long-term, because semantic re-validation is needed every upgrade even when the hunk applies textually.

**Verdict: reject as an upstream patch.** If measurement against the real gateway ever proves the saving (including cache economics), implement it as a shim-registered SDK plugin hook — same effect, zero upstream surface, and it rides the stock hook contract instead of a patch. Also note the merge-order collision: #140 already consumes the `0009` sequence number in the v2.4.5 chain (`0009-adapt-environment-host-v245`).

---

## B. PR-level maintainability assessment

Scope note: none of #141–#150 touches upstream opencode code or patch files (except #137/#151) — they are HUB-owned .NET (or harness) code. Their upstream-rebase cost is **zero**; their .NET-upgrade cost is minimal (stable BCL APIs: `FileStream`, `fs.link`-equivalents, `MemoryMarshal`, channels). The maintainability questions are therefore *internal* complexity and inter-PR conflicts.

| PR | What it adds | Size | Evidence quality | Upstream cost | .NET-upgrade cost | Verdict |
|----|--------------|------|------------------|---------------|-------------------|---------|
| #137 upload spool | incremental spool-to-disk upload inside HUB-owned `hub-documents.ts` (patch-0003 content) | +103/−24 | Strong A/B (−67% peak, −9 MiB retained) + 160 tests | Zero upstream (content lives in HUB file) | n/a (TS/bun) | **Keep — but sequence against #140 (see §C)** |
| #141 base64 direct decode | 1 production line + tests | +49/−2 | Strong microbenchmark (−66-71% alloc/op), contract-probing tests | Zero | Trivial | **Keep — model small PR** |
| #142 OCR input streaming | two-pass hash-then-stream in agent-tools | +90/−12 | Measured −98.4% alloc/invocation, 195 tests | Zero | Low | **Keep** |
| #143 OCR output streaming | stream-to-file output, stacked on #142 | +153/−26 | Measured −99.2%, 195 tests | Zero | Low | **Keep** |
| #144 bounded UI post gate | new `BoundedUiPostGate` + host wiring | +278/−7 | Bounds unbounded queue (21 MiB→~350 KiB worst case), deadlock analysis + 5 gate tests | Zero | Low-moderate (concurrency code) | **Keep — this is a correctness bounding fix, not just perf** |
| #145 SSE coalescing | opportunistic chunk merge in pump | +214/−14 | Measured −97.5% posts, bit-exactness matrix | Zero | Low | **Keep** |
| #146 egress zero-copy segments | segment retention in one broker file | +32/−7 | Measured −72.4% (22.8→6.3 MB per 6 MiB body) | Zero | Low | **Keep** |
| #147 document stream-once | freeze-hold handle + streaming hash across 6 files | +126/−48 | Measured −99% per load; 195 tests | Zero | Moderate — depends on the write-once workspace invariant (`WriteNewFileAsync` CreateNew+move). If that invariant ever changes, freeze semantics silently change. | **Keep, but document the invariant coupling in the code** |
| #148 soak harness | 16 lines, additive harness flag | +16 | argparse matrix only; end-to-end validation deferred | Zero | n/a (python) | **Keep — cheap infra** |
| #149 AgentTools idle watchdog | opt-in watchdog + activity tracker + tests | +331/−4 (mostly tests) | Premise verified against v2.4.5 source: `mcp/index.ts:771` "A connection that ended on its own keeps its last tools… Only a request may revive it", `revive` with `retryAt` backoff (lines 662-665, 1341-1345) — zero patches needed. Strictly opt-in. | Zero (relies on stock behavior — the *correct* kind of upstream dependency) | Low | **Keep — biggest standing-memory win (~30 MiB) in the program; merge after #140** |
| #150 pipe frame zero-copy | exact-size payload alloc + `Materialize` adoption | +41/−6 | Measured 16,408→0 bytes/chunk | Zero | Low | **Keep** |
| #151 compaction tools strip | **new upstream patch 0009** | 1 line + manifest | Flawed — ignores cache-alignment design; unmeasured vs gateway | **Adds permanent upstream exposure in the highest-churn file** | n/a | **Reject on maintenance grounds alone — see §A.0009** |

**Complexity-outweighs-benefit flags:**
- **#151 — clear flag.** One line of patch buys an unproven, possibly negative, token saving at the price of a permanent rebase obligation in the most-refactored upstream file — while a zero-patch stock hook achieves the same end. This is the textbook maintenance-liability rejection.
- **#147 — watch item, not a flag.** It is the only .NET PR whose correctness rests on a cross-module invariant rather than local logic; the invariant is real today (verified design of `WriteNewFileAsync`) but the coupling should be explicitly documented to survive future refactors.
- Everything else is small, measured, and independently scoped. The copy-chain PR series (#141–#147, #150) is, frankly, how optimization PRs should look: per-item measurements, no upstream surface, no behavior change.

**Meta-observation for the program:** HUB's own ledger (PR #139 body) already concluded *"JS heap is only 16% of bun idle footprint… pruning is rejected at micro, memstats, and tree level — do not reopen without a new mechanism hypothesis"* and that the tree is already lighter than clean upstream. That conclusion directly argues against adopting any further upstream-memory patches (of which #151 is the only live example) — the audit independently concurs.

---

## C. Integration-conflict preview — pr-140 vs open PRs

### Hard file conflicts

| File | PRs | Nature |
|------|-----|--------|
| `desktop/opencode-shim/artifact-manifest.json` | **#137, #151, #140** | Three-way. #140 rewrites the entire `patches` array (v2.4.2→v2.4.5 paths, new hashes, inserts `0009-adapt-environment-host-v245`). #137 re-pins the 0003 entry (hunk @@ -31,8); #151 appends a 0009 entry (hunk @@ -75,6). Whichever of #137/#151 merges after #140 will conflict textually; worse, they would edit the **dead v2.4.2 chain entries** even if git auto-resolved — semantic conflict regardless of textual outcome. |

### Semantic conflicts without textual overlap

1. **#137 ↔ #140 — the worst trap.** #140's `v2.4.5/0003-hub-document-transfer.patch` is a copy of the **pre-spool** design (verified: the patch content still has `upload.chunks.push(...)` + `Buffer.concat(upload.chunks)` + `writeFile(..., 'wx')` — no spool/hardlink logic). If #140 merges first, #137's improvement is silently absent from the live chain; if #137 merges first, #140 still reintroduces the old design in the v2.4.5 copy unless manually reconciled. PR #139's own merge-order notes acknowledge this ("Whichever lands second needs the hardened patch re-applied"). **Recommendation: land #140 first, then retarget #137 directly onto the v2.4.5 patch (the v2.4.2 chain is dead post-migration), or fold the spool content into #140 before merge.**
2. **#151 ↔ #140 — number collision + dead-chain edits.** #151 creates `v2.4.2/0009-strip-compaction-tools.patch` while #140 creates `v2.4.5/0009-adapt-environment-host-v245.patch` — two different "0009"s. Post-#140, #151's patch targets the dead chain; retargeting it to 2.4.5 requires revalidation against the refactored compaction.ts. Moot if #151 is rejected per §A.0009.
3. **#150 ↔ #146 — load-bearing coupling.** #146's zero-copy segment retention relies on pipe frame payloads being freshly allocated per read; #150 is the PR that *formalizes* exactly that allocation shape in `PipeFrameCodec`. They touch different files (`OpenCodePipeBroker.Egress.cs` vs `PipeFrameCodec.cs`/`PipeFramePayload.cs`/`OpenCodePipeBroker.Api.cs`) so no git conflict, but they should be reviewed/merged as a pair in either order.
4. **#144 ↔ #145 — same file, disjoint regions.** Both modify `DesktopBridgeHost.cs`: #144 at lines ~41/83/109/405 (gate wiring), #145 at ~1532 (pump loop). Textual conflict unlikely (regions are far apart); semantic interaction is intended and beneficial (fewer, larger posts through the bounded window). Either order works.
5. **#142 ↔ #143 — intentionally stacked** (#143's base is the #142 branch; auto-retargets). No pain if order is respected.
6. **#149 vs everything — clean.** Different files from #142/#143 despite the shared project; its real dependency is temporal, not textual: enablement requires #140 merged (v2.4.5 MCP revival), though the code is safe pre-#140 because it is strictly opt-in-disabled by default.
7. **#141, #147, #148 — conflict-free** with all open PRs.

### Suggested merge order (maintainability-optimal)

1. **#140 first** — it is the platform; everything else either depends on it or is independent of it. Its size (43 files, 6.5k lines) makes every week of delay worse.
2. **Retarget-then-merge #137** onto the v2.4.5 chain (fold the spool design into `v2.4.5/0003`), or fold it into #140 pre-merge.
3. **Reject/close #151** (or convert to the SDK-plugin-hook design — which would touch no patch files at all).
4. #142 → #143 (stack), #144/#145 (either order), #146+#150 as a pair, #141/#147/#148 anytime.
5. **#149 last among code PRs** — merge opt-in-disabled, enable deliberately with an integration proof post-#140.
6. **Post-migration cleanup batch** (zero-PR-conflict by construction): delete patch 0007 + add `snapshot:false` to shim `models` option; convert 0008 to a build-time BunPlugin substitution; reimplement 0006 shim-side; switch 0005's save hunks to stock `experimental.permission.save` policies. Each is a small independent PR against the v2.4.5 chain.

---

## D. Net upstream-surface reduction if recommendations are adopted

| Patch | Upstream files today | After recommendations |
|-------|---------------------|-----------------------|
| 0001 | 0 | 0 |
| 0002 | 1 line | 0–1 line (upstream the export) |
| 0003 | 0 | 0 (optionally simplified via stock fs API) |
| 0004-stock | 1 line + shim validation | 0 lines (SDK-plugin provider) |
| 0005 | 4 files / ~150 lines | binding only, possibly 0 lines if plugin implementation verifies; save hunks gone either way |
| 0004-hub | 1 file + test | unchanged — keep |
| 0005-hub | 0 | 0 |
| 0006 | 5 files / ~200 lines | 0 upstream files if the shim-side prototype verifies; otherwise unchanged (legitimate cost) |
| 0007 | 1 line — dead | deleted |
| 0008 | 2 lines | deleted (build-time substitution) |
| 0009 | — | never added |

Realistic end state: upstream exposure shrinks from ~8 files/~200 lines to **1–2 small patches** (the spawner export if not upstreamed, the image-budget adaptation, and whatever of the web-binding cannot move into shim plugins) — roughly an order-of-magnitude reduction in rebase surface, with the security-critical binding logic relocated into code HUB fully owns. The GUI patch chain (16 patches, up to 591 lines each — visible in the #140 stat: `0006-employee-lockdown-ui` 591, `0013-hub-saved-document-actions` 407, `0009-chat-first-experience` 307, `0015-hub-composer-readiness` 290) is outside this audit's scope but is the next-largest liability surface and deserves the same stock-vs-patch review, especially since several GUI patches exist to feed the shim's document/permission flows.

---

## E. Evidence index (key citations)

- Clean v2.4.5 models-dev options: `git show HEAD:packages/core/src/models-dev.ts` lines 743-747 (`Options` schema with `fetch`/`snapshot`); snapshot-load gate ~line 984 (`options?.snapshot === false ? undefined : yield* bundledSnapshot(speeds)`).
- Server wiring: `packages/server/src/routes.ts:195` (v2.4.5), `:187` (v2.4.3): `ModelsDev.node.replace(ModelsDev.configured(options.models))`.
- Upstream build-time substitution: `packages/core/script/build.ts:36`, `packages/core/script/models-snapshot.ts:110` (`onLoad` filter for `models-dev/bundled`).
- HUB build already uses the same pattern: `desktop/opencode-shim/tools/build-pipe-shim.ts:13-21` (`wsReexportPlugin`).
- snapshot.txt size 10,278,395 bytes in both versions; pipe-shim.js 9,202,648 (2.4.3 manifest) vs 9,379,488 bytes (#140 manifest) — both *with* the strip.
- 0007 never effective: `documentation/hub-assistant/HUB_ASSISTANT_MEMORY_OPTIMIZATION.md` ("patch 0007 was ineffective server-side — routes.ts:187 replaces the node; 0008 did the real work"; "~10.7 MiB parse+heap" estimate for the strip).
- Stock permission-save policy: `packages/core/src/managed-policy.ts` `saveDenied`; `packages/core/src/permission.ts` evaluate flow (`const save = saveDenied ? undefined : input.save`); absent in v2.4.3 (verified no `saveDenied`/`experimental.permission.save` in the 2.4.3 tree).
- Caller-supplied permission IDs are stock: `packages/core/src/permission.ts:43-44` (`AssertInput` with `readonly id?: ID`); `id: input.id ?? ID.create()` in request construction.
- Stock fs transfer: `packages/protocol/src/groups/fs.ts:84-95` (`fs.write`, `Schema.Uint8Array` payload), `:37-46` (`fs.read` streaming, range support) — present in both v2.4.3 and v2.4.5.
- Compaction hook surface: `packages/core/src/session/model-request.ts` — hook-copy comment ("hooks may edit schemas in place"), tools read-back ("Entries matching neither were invented by a hook and are dropped"), `compaction: (input) => prepare("compaction", input, agentHook("compaction", input.agent))`; http hook at `:374-380`; `compaction.ts:891` still `tools: context.tools` in clean 2.4.5.
- Upstream cache-alignment intent: anomalyco/opencode issues #63373 (type/bug: compaction dropping tools breaks prefix cache), #25120, PR #25100 (~90% cost reduction from cache-aligned compaction including identical tools).
- SDK plugin registration: `packages/core/src/plugin/sdk.ts:12-22`; `plugin.use` policy gate only in config-target loader `packages/core/src/plugin/module.ts:53` — SDK plugins bypass it.
- MCP revival: `packages/core/src/mcp/index.ts:771` ("keeps its last tools… Only a request may revive it"), revive/retryAt lines 662-665, 1341-1345.
- websearch plugin primitive: `packages/core/src/plugin/websearch/provider.ts` (`ctx.websearch.transform` + `editor.add`); exa endpoint hardcoded at `packages/core/src/plugin/websearch/exa.ts:9`, no upstream override mechanism.
- Catalog activation: v2.4.3 test "catalog reads answer while plugins are still activating"; v2.4.5 `awaitActivation` used only in automation/location-watcher paths, never catalog handlers.
- `makeCrossSpawnSpawner` still unexported in clean v2.4.5: `packages/util/src/cross-spawn-spawner.ts:159`.
- Migration evidence: PR #140 body — 9/10 patches clean, one adaptation (`0009-adapt-environment-host-v245`: `EnvironmentUnavailable`→`EnvironmentHost.unavailableSpawnerLayer`), 0008 conflicted by mechanism rewrite; v2.4.5 copy of patch 0003 verified pre-spool (`upload.chunks.push`/`Buffer.concat` present in the #140 patch content).
