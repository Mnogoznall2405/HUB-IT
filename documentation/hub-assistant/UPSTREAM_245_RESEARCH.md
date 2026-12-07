# Upstream OpenCode v2.4.3 → v2.4.5 Research (2026-12-07, independent agent)

Evidence-based report driving the migration decision. Sources: upstream PR/commit metadata,
changelogs, the local v2.4.3 tree (plain export, patches applied — faithful upstream evidence
for files the patches don't touch).

## Critical preliminary findings

- `C:/Project/opencode-v2` is NOT a git clone — plain file export with downstream patches already
  applied (pipe-shim.ts exists, cross-spawn-spawner export, models-dev snapshot replacement, etc.).
  For unpatched files it is faithful upstream v2.4.3 evidence.
- `upstream-patches/v2.4.2/series` lists only 8 patches and OMITS 0007/0008 — stale/misleading.
  The authoritative order is in artifact-manifest.json: 0001, 0002, 0003, 0004-stock-websearch-proxy,
  0005-bind-web-permission-to-egress, 0004-hub-image-history-budget, 0005-hub-vision-egress-budget,
  0006, 0007, 0008. Fix during migration; consider renaming the directory (no longer v2.4.2).
- v2.4.5 tag commit `891bb1ba27226896e237752663fa4d9e5067ed1d`, published 2026-12-04.
  Window v2.4.3→v2.4.5 is ~5 upstream-days (~100±40 PRs, mostly TUI/Desktop/SDK/UI the shim never compiles).

## MCP resilience — the primary migration driver (Этап 3 enabler)

**v2.4.3 has NOTHING**: zero `resilience` hits; `connection.ts:243` — dropped connection → Failed,
tools dropped, no respawn, manual `/mcps` only (the root of the AgentTools idle-shutdown blocker).

**v2.4.4/v2.4.5 mechanism** (PRs #62756 +1149/−141 foundation, #67896 saved listings, #67913 lifecycle
ADT, #67899 cold-start retries, #67926 always-on, #68357 refusal distinction):

- connection drops → failed with reason; tools KEPT listed
- next call needing it → reconnect once; concurrent calls share the attempt (single-flight)
- reconnect fails → fail fast 1s, doubling to 10s backoff; NO background/timer retries — strictly
  demand-driven (plus step-driven cold-start retry #67899: 2s→8s→…→2048s, then stops until manual)
- needs_auth → no retries until credential changes; server gone for good (missing local command,
  404/410) → listing deleted, retries stop (#68357)
- saved listings persist in SQLite `kv` table `mcp/tools/` (workspaceID, command/url, env/header
  fingerprints only); 30-day prune; second directory-less key bootstraps new directories
- startup: saved listing offered immediately, first agent step doesn't wait
- ALWAYS-ON in v2.4.5 (#67926 merged Dec 3 — flag removed); independent test (dplouffe.ca):
  killed MCP server reconnected on next call 6/6 on 2.4.5 vs 0/3 on 2.4.4 defaults
- **In-flight calls at death are LOST, not replayed** — the model sees a failed call; its retry
  triggers the respawn. Matches the program constraint: no auto-replay without idempotency proof.
- AgentTools exiting after being connected = retryable local-process-exit; respawn goes through
  the restricted spawner — pinned-argv verification applies unchanged ✓ corporate requirement
- `:memory:` DB (shim default) still gets full within-process resilience; cross-restart warm start
  needs `--persistent-sqlite` opt-in (patch 0001 already has the flag)
- Boot-time spawn still happens — resilience removes the WAIT, not the boot connection.
  AgentTools can idle-exit freely after catalog; no upstream lazy-spawn-on-first-call option.
- `experimental.location_idle_timeout` (already in v2.4.3, default 60min) — orthogonal lifecycle machinery.

## CodeMode

- Already fully present in v2.4.3 (psychoscript confined-JS interpreter): MCP+built-in tools default
  INTO Code Mode; model sees one `execute` tool + rendered text catalog; INLINE_BUDGET 2000 tokens;
  overflow via `search(...)` sandbox global.
- **#68086 (v2.4.5)**: INLINE_BUDGET 2000→0 — catalog shows only namespace lines + pinned tools;
  upstream eval ~21k trials/6 models: input tokens **−6.9%** [−9.8,−3.8], pass-rate −0.3pp [−2.3,+1.5]
  (only arm passing formal non-inferiority). Unconditional, not a flag.
- Caveat: #68759 (catalog update consistency fix) still OPEN — v2.4.5 incremental catalog updates
  can emit stale data in some cases; watch v2.4.6+.
- Flags `full_codemode`/`codemode_agents`: SKIP — full_codemode hides glob/grep/webfetch expecting
  shell+fetch, incompatible with our no-shell posture and brokered web model.
- Corporate constraint: CodeMode adoption requires proving sandbox+RBAC preservation (Этап 8 gate).

## Bun 1.4.4 → 1.4.5: SKIP

- Security-only release (lsquic/c-ares/SQLite/llhttp/BoringSSL); no memory/leak/SSE fixes.
- **Regression: bun#49829 — peak RSS +11.9 MiB (+57%) even for empty scripts** (file-backed pages
  of the binary; softer multi-process impact, but wrong direction with zero offsetting win).
- Shim egress is brokered through the .NET host — bun's exposed surface is JS engine + SQLite + zlib;
  TLS/HTTP/DNS fixes mostly irrelevant. Upstream itself stayed on 1.4.4 through v2.4.5.
- Revisit when the RSS regression is fixed.

## Patch-by-patch conflict assessment (2.4.3 → 2.4.5)

| patch | textual risk | semantic risk | notes |
|---|---|---|---|
| 0001 pipe-shim | none (new file) | medium | depends on ServerFetch.make/ServerOptions; verify excess-prop handling |
| 0002 restricted-spawner | low | **HIGH** | must-verify: (a) `environment.rg` override still wins vs #66856 ripgrep-16
rework (else unpinned rg or brokered download inside container); (b) #67211 sandbox tightening
(+1140/−213: Pty.create gating, hostsServer semantics) vs custom Environment.make construction |
| 0003 hub-documents | none | low | self-contained |
| 0004-stock-websearch | low-medium | low | verify diff of plugin/websearch/ |
| 0005-bind-web-permission | low-medium | medium | permission API stable post-2.4.5; additive policy additions fine |
| 0004-hub-image | low | low | stable region |
| 0005-hub-vision | none | none | pipe-shim only |
| 0006 await-catalog | low-medium | low | tiny hunks, 5-min rebase worst case |
| 0007/0008 models-dev | low | medium | verify configured({snapshot,fetch}) survives #67250; patches may simplify |

**Migration cost: SMALL-to-MEDIUM, ~2–5 engineer-days incl. verification.** Clearly better than
backporting resilience by hand (+1149/−141 + 5 follow-ups).

## Migration-blocking verification checklist

1. `git diff v2.4.3 v2.4.5` on a real clone for: packages/core/src/environment, ripgrep,
   models-dev.ts — confirm Environment.make/localID, rg option contract, configured({snapshot,fetch}).
2. Resilience KV vs `:memory:` database interaction (expected fine) + decide corporate
   `--persistent-sqlite` posture.
3. Security sign-off on #67211 interactions (Pty gating, hostsServer) with shim custom environment.
4. effect-ts version drift check.
5. Fix the stale series file when cutting the new patch directory.

## Recommendation matrix

| feature | verdict |
|---|---|
| MCP resilience pack | **ADOPT** — primary driver; solves AgentTools idle-shutdown; decide persistent-sqlite policy |
| CodeMode compaction #68086 | **ADOPT** — free −6.9% input tokens, pass-neutral; aware of #68759 caveat |
| full_codemode/codemode_agents flags | SKIP for now (incompatible with no-shell posture) |
| Bun 1.4.5 | **SKIP** — RSS regression, security surface brokered anyway |
| ripgrep 16 bundling #66856 | NEUTRAL-VERIFY — environment.rg precedence is must-verify item #1 |
| permission.save/tool.auto policies | compatible, no action |
| media_blob flag | evaluate separately — orthogonal |


## Verification addendum (2026-12-07, direct git diff on real clone — supersedes inference)

Tags v2.4.4/v2.4.5 fetched into C:/Project/opencode-v2 (it IS a real clone, contrary to the
research agent's no-exec assumption). Direct verification of the must-verify items:

1. **rg override contract — SAFE.** ripgrep.ts resolution logic is byte-identical in v2.4.3
   and v2.4.5: !environment.rg ? fail : environment.local ? binary.filepath : environment.rg.
   The shim deliberately constructs the environment WITHOUT local:true (patch 0002 Model B),
   so the nvironment.rg branch is taken and yields the sealed-kit pinned rg.exe in both
   versions. #66856 reworked only inary.filepath — a branch the shim never takes. Item closed.
2. **Environment construction API — INTACT in v2.4.5:** Environment.make(id, driver, options?)
   same signature; localID exists; 
g?: Effect.Effect<string,unknown> option unchanged.
   environment.ts/environments.ts were deleted but index.ts (+202) re-exports the same surface.
3. environment/local.ts reworked +235 lines (driver.ts, exec-defaults.ts, host.ts, path.ts) and
   models-dev.ts heavily reworked (444 lines) — the remaining migration work: re-apply patches,
   verify makeTolerantLocalDriver against the new driver seam, verify configured({snapshot,fetch})
   in reworked models-dev, security review of #67211 Pty gating location (moved out of index.ts).
