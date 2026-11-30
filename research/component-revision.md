# Component revision inventory — HUB Assistant / OpenCode minimal architecture

Date: 2026-11-30
Scope: `C:\Project\HUB-IT-oc-integration` at approximately `aa19502c`, sibling OC1/OC2/OC4 worktrees, pinned upstream `C:\Project\opencode-upstream` v2.4.2 / `fc31a485317970bcf6be7b431a9830aaef875731`.

## 0. Method and fixed transport premise

This inventory accepts the completed transport assessment rather than redoing it:

- stock OpenCode HTTP API cannot be exposed directly in production: one password grants full API access, including shell, filesystem, credential and session-control surfaces;
- loopback is not a security boundary;
- an AppContainer process without network capabilities cannot reliably use even loopback without machine-wide exemptions;
- therefore a mediation boundary remains justified: AppContainer, exact-URI egress, broker-injected authorization, API mediation/projection, and session ownership.

The target is not the boundary itself but accidental complexity around it.

Important upstream evidence:

- `desktop/opencode-gui/OPENCODE_API_SURFACE_MATRIX.md:10-15` — upstream API discloses secrets and lacks user/session ownership.
- Same file `:28-63` — shell, PTY, MCP mutation, automation, RPC, config, credentials, forms and permission replies are dangerous API surfaces.
- Same file `:75-90` — plain denial breaks GUI bootstrap; mediated projections are required.
- `desktop/opencode-gui/OPENCODE_UPSTREAM_PATCH_REVIEW.md:7-23` — existing patch-by-patch verdict: keep 0001/0002/0003/0005, remove 0004/0006/0007/0008/0009/0010 after mediation.

## 1. Bucket summary

| Bucket | Count of inventoried component groups | Meaning here |
|---|---:|---|
| NECESSARY-KEEP | 8 | Required security/functionality; some implementations need hardening or simplification |
| DUPLICATES-STOCK | 3 | Reimplements behavior stock OpenCode already provides |
| EXCESS-COMPLEXITY | 9 | Valid goal, implementation too large or duplicated |
| CONFIG-REPLACEABLE | 8 | Stock v2.4.2 `opencode.json` config/policies/agents can express most of it |
| DELETABLE | 8 | Production-no longer needed under minimal architecture or explicitly diagnostic/mock |
| REUSE-AS-IS | 7 | Transfer largely unchanged into minimal architecture |

Counts are component groups, not individual files.

## 2. Inventory

### 2.1 Windows isolation, artifact trust, lifecycle

| Component | Path / evidence | Approx LOC | Bucket | Justification | Minimal-architecture replacement |
|---|---|---:|---|---|---|
| AppContainer profile/session and ACL workspace | `desktop/Hub.AgentIsolation/AppContainerSession.cs` 607 LOC; `AppContainerDirectorySecurity.cs` 229; `AppContainerTokenVerifier.cs`; creation/cleanup at `AppContainerSession.cs:94-165`, disposal `:413-465` | ~950 | NECESSARY-KEEP | Required OS filesystem/network identity boundary in any safe desktop architecture. | Keep. Remove unused capability modes only after live matrix; do not redesign. |
| Windows Job Object and isolated process launcher | `IsolatedProcess.cs` 572, `WindowsJobObject.cs` 181, `IsolatedProcessLaunchOptions.cs`; job-before-resume at `IsolatedProcess.cs:34-204`, quiescence `:361-424` | ~800 | NECESSARY-KEEP | Guarantees process-tree kill and memory/CPU/process limits. | Keep. Replace cumulative CPU timeout with task wall-clock/idle policy per existing defect. |
| Sealed runtime copy and executable type-state token | `IsolatedRuntime.cs` 69; runtime copy validation `AppContainerSession.cs:329-410` | ~70 + shared | NECESSARY-KEEP | Prevents runtime tampering inside writable sandbox. | Keep. |
| Pipe handles / stdio inheritance primitives | `IsolatedProcessPipeSet.cs` 214; pipe inheritance in `IsolatedProcess.cs:115-133` | ~214 | NECESSARY-KEEP | Required for any non-network child transport. | Keep, but only one thin transport should consume it. |
| Native Win32 interop | `NativeMethods.cs` 348 | 348 | NECESSARY-KEEP | Required by AppContainer/Job Object. | Keep; no abstraction expansion. |
| Workspace output access | `IsolatedWorkspaceOutputAccess.cs` 228 | 228 | NECESSARY-KEEP | Needed for controlled document/artifact extraction. | Keep if document MCP produces files; otherwise defer until OC4 integration. |
| Runtime artifact pin/manifest validation | `desktop/Hub.Desktop/OpenCode/OpenCodeRuntimeArtifactValidator.cs` 279; `desktop/opencode-shim/artifact-manifest.json`; `desktop/opencode-gui/artifact-manifest.json` | ~300 + manifests | NECESSARY-KEEP | Supply-chain and upgrade control for Bun/OpenCode/runtime files. | Keep one manifest per artifact family; consolidate validation into one build-time plus one startup check. |
| Artifact build scripts | `desktop/opencode-shim/build-opencode-shim.ps1` 301; `desktop/opencode-gui/build-opencode-gui.ps1` 177; `tools/build-pipe-shim.ts` 44 | ~520 | EXCESS-COMPLEXITY | Reproducible builds are necessary, but two parallel artifact pipelines multiply maintenance. | One artifact build entrypoint producing stock GUI bundle + runtime; preserve hashes/provenance. |
| Broker session lifecycle composition | `desktop/Hub.Desktop/OpenCode/OpenCodeBrokerSession.cs` 322; creation at `:91-181`, disposal `:224-288` | 322 | NECESSARY-KEEP | Owns exactly one AppContainer/process/broker lifecycle; essential cleanup boundary. | Keep shape; remove mock-port composition and reduce options surface. |
| Broker host lifecycle and session ownership registry | `OpenCodeBrokerHost.cs` 413; ownership check `:286-298`, registration `:337-367` | 413 | NECESSARY-KEEP | Per-user runtime replacement and session ownership are mandatory. | Keep concept, but replace in-memory/self-asserted ownership with server-issued binding/ticket and deterministic session-owner projection. |
| Desktop bridge host OpenCode relay sections | `desktop/Hub.Desktop/Interop/DesktopBridgeHost.cs:1280-1667` | ~390 visible section | NECESSARY-KEEP | Native host must bind lifecycle, validate instance generation, pump responses, and capture created session ids. | Keep only lifecycle/ownership/pumping. Remove duplicate request-schema enforcement once broker policy is unified. |
| Desktop bridge protocol OpenCode messages | `desktop/Hub.Desktop/Interop/DesktopBridgeProtocol.cs` OpenCode references throughout; e.g. lines found at `:40-46`, `:301-310`, `:1334+` | est. 200–350 relevant | EXCESS-COMPLEXITY | Custom message envelope is large because browser↔host transport is custom. | If stock GUI is virtual-hosted directly to broker, most of this protocol disappears. |

### 2.2 Pipe transport, API mediation, egress

| Component | Path / evidence | Approx LOC | Bucket | Justification | Minimal replacement |
|---|---|---:|---|---|---|
| Binary pipe frame infrastructure | `PipeFrameCodec.cs` 119, `PipeFrameConnection.cs` 79, `PipeFrameReader.cs` 49, `PipeFrameWriter.cs` 45, `PipeFrameWritePump.cs` 457 | ~750 | EXCESS-COMPLEXITY | Framing/backpressure is useful, but this is a general-purpose reliable transport built for a narrow two-channel need. | One small length-prefixed frame reader/writer with bounded queues; no generalized framework. Target ~250–350 LOC. |
| Pipe protocol serializer/parser | `OpenCodePipeBrokerProtocol.cs` 283 | 283 | EXCESS-COMPLEXITY | JSON/base64 per-frame protocol is verbose and duplicates HTTP semantics. | Thin request/response metadata format only; keep streaming bodies and cancellation. |
| Broker core state machine | `OpenCodePipeBroker.cs` 562 | 562 | EXCESS-COMPLEXITY | Needed in some form, but shutdown/fault/drain/write-pump logic is overbuilt relative to a single-child mediated runtime. | Smaller lifecycle owner; target ~250–350. |
| Broker API stream implementation | `OpenCodePipeBroker.Api.cs` 483 | 483 | EXCESS-COMPLEXITY | Reimplements HTTP request/response multiplexing and cancellation. | Thin multiplexed proxy only where SSE requires it; target ~200–300. |
| Broker egress state machine | `OpenCodePipeBroker.Egress.cs` 767 | 767 | EXCESS-COMPLEXITY | Exact-URI egress is necessary, but generalized redirect modes, post-cancel drain accounting and pre-execution upload state are excessive for one OpenAI-compatible endpoint plus MCP. | Restrict to buffered POST/GET, no redirects, fixed upload budget, stream response. Target ~300–450. |
| JS pipe shim | `desktop/opencode-shim/upstream-patches/v2.4.2/0001-add-protocol-v2-pipe-shim.patch`; added file is 1,214 lines per patch header | 1,220 patch lines | EXCESS-COMPLEXITY | Additive patch is architecturally acceptable, but implementation includes a full protocol, mock fallback, config merging, generalized egress and duplicate validation. | Keep additive shim concept. Reduce to boot `ServerFetch`, API frames, brokered fetch for approved egress, no mock fallback, no config merge. Target ~350–550 LOC. |
| Exact-URI egress policy | `OpenCodeEgressPolicy.cs` 197; exact host/path/query and forbidden headers at `:105-183` | 197 | REUSE-AS-IS | Directly embodies required exact-URI corporate egress boundary. | Reuse unchanged. |
| Controlled egress executor | `OpenCodeEgressExecutor.cs` 275; strips credential/hop-by-hop headers and injects permit headers `:149-173` | 275 | REUSE-AS-IS | Correct key-holding proxy behavior: credentials exist only outside sandbox. | Reuse unchanged or with minor simplification. |
| Network-scope enforcing HTTP handler | `OpenCodeEgressHttpMessageHandler.cs` 239; no redirects/proxy/cookies `:80-91`, DNS/IP pinning `:94-140` | 239 | REUSE-AS-IS | Prevents naive egress bypass and redirect/cookie reuse. | Reuse unchanged. |
| Broker-injected assistant grant header source | `OpenCodeAssistantRuntime.cs:8-40` | ~35 | REUSE-AS-IS | Correctly keeps bearer grant outside sandbox. | Reuse. |
| Default-deny API endpoint policy | `Hub.AgentIsolation/OpenCodeApiEndpointPolicy.cs` 597 | 597 | EXCESS-COMPLEXITY | Required function, but duplicated almost line-for-line in relay validator and currently implements denial rather than full mediation/projection. | Single broker API policy/projection layer. |
| Host relay request validator | `Hub.Desktop/OpenCode/OpenCodeRelayRequestValidator.cs` 1,461; duplicated endpoint logic `:944-1031`, deep prompt/session body rewriting `:311-851` | 1,461 | EXCESS-COMPLEXITY | Largest accidental-complexity item. It combines transport validation, endpoint allowlist, prompt schema narrowing, model approval, location checks and query parsing; much duplicates `OpenCodeApiEndpointPolicy`. | One authoritative broker policy. Keep only ownership/model/location checks that cannot be stock config. Target combined policy/projection ~600–900 LOC, not 2,058. |
| API response projection/mediation | Required by matrix `:81-90`; currently mostly absent | 0 | NECESSARY-KEEP | Without projections, either secrets leak or GUI hangs. This is not optional. | Implement small projections for config/provider/model/agent/event/job/form/permission in one broker layer. |
| Init config layering in shim | patch lines `350-427`: mock fallback, supplied-config merge, force-appended permissions/policies | ~80 inside shim | EXCESS-COMPLEXITY | Host-supplied config is right; hidden fallback and merge semantics are unpredictable and upgrade-sensitive. | Require explicit host config; no mock fallback; no merge except validation and fail-closed startup. |
| Mock LLM egress/port composition | `OpenCodeBrokerSession.cs:129-134`, `:259-288`; shim mock config lines `350-392` | ~100 | DELETABLE | Development/test-only path must not exist in production. | Move to test harness or compile-time diagnostic build. |

### 2.3 Corporate configuration, identity, grants

| Component | Path / evidence | Approx LOC | Bucket | Justification | Minimal replacement |
|---|---|---:|---|---|---|
| Structured user binding issuer | `OpenCodeUserBinding.cs` 69; revoke is a no-op `:57-61` | 69 | NECESSARY-KEEP | User/runtime binding is mandatory, but current evidence is self-asserted and revocation incomplete. | Server-issued short-lived bind ticket matched to grant/session/runtime instance. |
| Assistant runtime factory | `OpenCodeAssistantRuntime.cs` 183; gateway exact egress `:53-145` | 183 | CONFIG-REPLACEABLE | Exact egress rule and grant injection are necessary, but most provider/model/permission content is stock OpenCode configuration serialized in C#. | Generate stock config from server profile/template; keep only egress-rule construction in code. |
| Inline permission lockdown inside runtime factory | `OpenCodeAssistantRuntime.cs:112-133` | ~20 | CONFIG-REPLACEABLE | Stock `permissions` and `policies` natively express shell/edit/webfetch/external_directory/subagent restrictions. | Put in managed `opencode.json` profile. Broker still blocks direct dangerous HTTP APIs. |
| Shim-forced permission/policy additions | patch lines `405-426` | ~20 | CONFIG-REPLACEABLE | Stock config supports the same rules; hidden shim merge makes policy provenance opaque. | Explicit host config; shim verifies presence/shape at most. |
| Shell and external-directory denial | same runtime/shim config | small | CONFIG-REPLACEABLE | v2.4.2 permissions support `shell`, `edit`, `external_directory`; policies can hard-deny `tool.use` resources. | `permissions`/`policies` in managed config. Important: this does not remove the need to block direct `/api/shell`. |
| Plugin/MCP/skill/integration/provider restrictions | runtime factory `:122-133` | small | CONFIG-REPLACEABLE | Stock policy actions include `provider.use`, `tool.use`, `integration.*`, `mcp.use`, `skill.use`, `plugin.use`, `websearch.use`. | Managed policy statements. |
| Agent definitions, modes, hidden agents, per-agent permissions | stock schema evidence below | 0 new | CONFIG-REPLACEABLE | Stock `agents` records support model/system/mode/hidden/disabled/permissions. | Define corporate `chat`/`agent` agents declaratively. |
| Subagent depth and behavior limits | stock `experimental.subagent_depth` | 0 new | CONFIG-REPLACEABLE | Stock config supports maximum nesting depth. | `experimental.subagent_depth` in profile. |
| Remote/local MCP server declarations | stock schema evidence below | 0 new | CONFIG-REPLACEABLE | Stock config supports local/remote MCP, headers, disabled, timeout, pooling. | Declare only corporate `hub` remote MCP and broker-controlled docs MCP. |
| Assistant grant issuance/validation | `WEB-itinvent/backend/assistant_gateway/grants.py` 183 | 183 | REUSE-AS-IS | Correctly keeps provider keys server-side and uses bounded HMAC grants. | Reuse. Harden revocation/binding validation rather than rewrite. |
| Assistant profile/model aliases | `assistant_gateway/profile.py` 91 | 91 | REUSE-AS-IS | Exactly the desired config/API corporate adaptation. | Reuse. |
| Assistant LLM gateway router | `assistant_gateway/router.py` 347; grant endpoint `:174-189`, completions `:197-347` | 347 | REUSE-AS-IS | Key-holding OpenAI-compatible proxy is required in minimal architecture. | Reuse; add MCP routes here or in adjacent module. |
| Backend AiToolRegistry | `WEB-itinvent/backend/ai_chat/tools/registry.py` 520 plus tool modules | 520 registry | REUSE-AS-IS | Existing RBAC/CHAT/READ/ACT tool execution is the correct corporate tool foundation. | Expose through one stock-compatible MCP server; do not duplicate tools in OpenCode. |
| Server-side MCP gateway over AiToolRegistry | Planned in docs; no implementation found in `assistant_gateway` in this branch | 0 | NECESSARY-KEEP | Required for corporate tools in stock OpenCode. | Implement thin streamable HTTP MCP adapter; do not build another agent loop. **Correction: TASK_REGISTER marked T-07 ACCEPTED but no MCP implementation exists — register overstated, corrected 2026-11-30.** |

### 2.4 GUI package, patches, browser bridge

| Component | Path / evidence | Approx LOC | Bucket | Justification | Minimal replacement |
|---|---|---:|---|---|---|
| GUI patch 0001 platform storage | `upstream-patches/v2.4.2/0001-use-platform-storage-on-web.patch` | part of 420 total patch lines | NECESSARY-KEEP | Required if stock GUI runs in opaque sandbox iframe where browser storage is unavailable. Review verdict KEEP. | Keep only if opaque iframe remains; otherwise unnecessary if virtual-hosted non-opaque GUI is chosen. |
| GUI patch 0002 opaque-origin storage tolerance | `0002-tolerate-opaque-origin-storage.patch` | small | NECESSARY-KEEP | `typeof localStorage` itself can throw in opaque origin; review lines `:11-13`. | Same caveat as 0001. |
| GUI patch 0003 opaque-origin Web Locks tolerance | `0003-tolerate-opaque-origin-web-locks.patch` | small | NECESSARY-KEEP | Web Locks exists but rejects in sandbox. | Same caveat as 0001. |
| GUI patch 0004 embedded location sync | `0004-limit-embedded-location-sync.patch` | medium | DELETABLE | Review verdict REMOVE-BY-MEDIATION; mediated catalog/location responses make it redundant. | Canonical mediated `/api/location` and catalogs. |
| GUI patch 0005 single embedded project | `0005-use-single-embedded-project.patch` | medium | NECESSARY-KEEP | Review says client-local “used project” state cannot be produced solely by `/api/project` mediation. | Keep initially; re-test whether stock same-origin/virtual-host flow makes it unnecessary. |
| GUI patch 0006 disable integrations | `0006-disable-embedded-integrations.patch` | small/medium | CONFIG-REPLACEABLE | Empty mediated `/api/integration` or stock `integration.*` policy produces same effect. | Stock managed policies + mediated catalog. |
| GUI patch 0007 session-create transition | `0007-start-session-create-during-tab-transition.patch` | medium | DELETABLE | Review: circular wait disproved; patch widens cancellation race. | Revert to stock lifecycle. |
| GUI patch 0008 trace session lifecycle | `0008-trace-new-session-lifecycle.patch` | small/medium | DELETABLE | Diagnostic compiled into production. | Diagnostic-only build. |
| GUI patch 0009 trace tab promotion | `0009-trace-tab-promotion.patch` | small/medium | DELETABLE | Diagnostic compiled into production. | Diagnostic-only build. |
| GUI patch 0010 embedded model gate | `0010-resolve-embedded-model-without-config.patch` | medium | EXCESS-COMPLEXITY | Review: model-resolution gate machinery is upgrade-sensitive and can be replaced by minimal `/api/config` projection. | Bare array or one whitelisted config document through broker projection. |
| `hub-storage.ts` | `upstream-package/.../hub-storage.ts` 57 | 57 | NECESSARY-KEEP | Small opaque-origin memory storage adapter. | Keep while opaque iframe design remains; otherwise delete. |
| `hub-entry.tsx` | `upstream-package/.../hub-entry.tsx` 100; custom platform/server setup `:52-100` | 100 | EXCESS-COMPLEXITY | Exists mainly to force custom fetch bridge/server connection; also contains tracing (`:17-25`) and storage namespace caveat. | Prefer stock entry loading from broker-controlled virtual origin. If postMessage remains, reduce to tiny platform adapter without diagnostics. |
| `hub-bridge.ts` iframe fetch implementation | `upstream-package/.../hub-bridge.ts` 844 | 844 | EXCESS-COMPLEXITY | Reimplements fetch, streaming, handshake, cancellation, validation and base64 chunking inside iframe. | Delete if stock GUI can use normal fetch to a virtual-hosted broker. Otherwise reduce to a thin fetch forwarding layer with validation centralized in React/native. |
| React `opencodeFrameBridge.js` | `WEB-itinvent/frontend/src/lib/opencodeFrameBridge.js` 1,021; schema validation `:1-499`, controller `:505-1021` | 1,021 | EXCESS-COMPLEXITY | Second complete transport validator/controller. It does not replace stock SSE state synchronization; it merely carries it, while duplicating validation already present in iframe/native/broker. | Delete under direct virtual-host stock GUI. Fallback: one thin postMessage forwarder, no three-layer duplicate validation. |
| `AiAgent.jsx` | `WEB-itinvent/frontend/src/pages/AiAgent.jsx` 326 | 326 | REUSE-AS-IS | Small route shell, auth gate, iframe isolation and user binding glue are reusable. | Reuse shell; remove grant/bridge controller wiring if direct broker virtual host is adopted. |
| `hub-mock.ts` | `upstream-package/.../hub-mock.ts` 504 | 504 | DELETABLE | Mock reimplements stock server/session/SSE behavior and must not ship in production. | Move to test-only fixture or delete after live stock lifecycle tests exist. |
| Empty GUI builtins override | `upstream-package/.../runtime/plugin/builtins.ts` 10 | 10 | CONFIG-REPLACEABLE | Comment itself says capabilities are disabled “by policy rather than merely hidden”; empty builtin list is belt-and-suspenders. | `plugins: []` + `plugin.use` deny in stock config. |
| Vite hub config / hub.html / theme preload | `vite.hub.config.ts` 27, `hub.html`, `public/oc-theme-preload.js` | <100 | REUSE-AS-IS | Thin packaging/branding inputs can transfer. | Reuse if still building embedded static GUI; otherwise stock build. |
| GUI build patching mechanism | `build-opencode-gui.ps1` 177, `upstream-patches` 420 | ~600 | EXCESS-COMPLEXITY | Patch pipeline is the true upgrade-sensitive surface. | Reduce patch set to 0001/0002/0003/0005 or eliminate through non-opaque virtual hosting. |

### 2.5 Corporate frontend/backend reusable pieces

| Component | Path / evidence | Approx LOC | Bucket | Justification | Minimal replacement |
|---|---|---:|---|---|---|
| `OpenCodeConversationContext.jsx` | `WEB-itinvent/frontend/src/components/chat/OpenCodeConversationContext.jsx` 289 | 289 | REUSE-AS-IS | Corporate context assembly is product functionality, not OpenCode infrastructure. | Reuse as context source for MCP/tools or UI overlay. |
| `OpenCodeMyFilesPicker.jsx` | `WEB-itinvent/frontend/src/components/chat/OpenCodeMyFilesPicker.jsx` 96 | 96 | REUSE-AS-IS | Corporate file attachment picker remains useful. | Reuse through corporate UI/MCP attachment flow. |
| Route/menu/permission wiring | `App.jsx`, `navigationConfig.jsx`, `MainLayout.jsx` | small | REUSE-AS-IS | Standard product integration. | Keep. |
| Existing server `ai_chat` tool ecosystem | `WEB-itinvent/backend/ai_chat/tools/*` | large existing | REUSE-AS-IS | Already implements corporate operations, RBAC, draft/confirm and audit. | Do not rewrite; expose via MCP. |
| Existing server `ai_sandbox` runtime | `WEB-itinvent/backend/ai_sandbox/*` | large existing | REUSE-AS-IS | Browser/Android architecture docs explicitly reuse server runtime; it is not part of desktop mediator rewrite. | Keep as separate server runtime; do not count as desktop integration code. |
| Mobile `ChatOpenCodePanel` | `mobile-hub/src/components/chat/ChatOpenCodePanel.tsx` | small/medium | REUSE-AS-IS | Mobile continues using server-side runtime. | Keep unchanged. |
| OC4 local document MCP worker | `C:\Project\HUB-IT-oc4-docmcp\desktop\Hub.AgentTools` aggregate 2,902; security contract `README.md:13-46` | 2,902 | REUSE-AS-IS | Constrained .NET document MCP is exactly the desired corporate adaptation outside the sandbox. | Port unchanged into integration/minimal branch after broker stdio/MCP wiring. |
| OC4 tests | `desktop/Hub.AgentTools.Tests` aggregate 1,522 | 1,522 | REUSE-AS-IS | Valuable adversarial parser/workspace harness. | Port unchanged. |
| OpenCode desktop test harness | `desktop/Hub.Desktop.Tests/OpenCode*.cs` aggregate 4,945 plus `AgentIsolationTests.cs` 1,042 | ~6,000 | REUSE-AS-IS | Tests cover the necessary security boundary. | Keep security/lifecycle/process tests; delete or rewrite tests that lock in duplicate validators/mock protocol details. |
| Frontend bridge tests | `opencodeFrameBridge.test.js` 712; `AiAgent.test.jsx` 278 | 990 | EXCESS-COMPLEXITY | Valuable now, but they cement the over-engineered bridge contract. | Replace with smaller lifecycle/security tests for final transport. |
| GUI upstream patch review / API matrix | `desktop/opencode-gui/OPENCODE_API_SURFACE_MATRIX.md`, `OPENCODE_UPSTREAM_PATCH_REVIEW.md` | docs | REUSE-AS-IS | High-quality evidence base directly guides mediation and patch removal. | Keep as living upgrade/security docs. |

## 3. What stock OpenCode v2.4.2 config can control natively

Evidence is from pinned upstream source and docs.

| Capability | Native support | Evidence |
|---|---|---|
| Ordered agent tool permissions | Yes. Root `permissions` is `Permission.Ruleset`; rules have `action`, `resource`, `effect` = `allow/deny/ask`. Last matching rule wins; default is `ask`. | `packages/schema/src/config.ts:62-64`; `packages/schema/src/permission.ts:56-66`; `packages/core/src/permission/policy.ts:74-105` |
| Per-agent permissions and definitions | Yes. `agents` record supports model, request overlays, system prompt, description, mode `subagent/primary/all`, hidden, color, steps, disabled, permissions. | `packages/schema/src/config.ts:68-70`; `packages/schema/src/config/agent.ts:11-26`; loading/merging in `packages/core/src/config/plugin/agent.ts:74-105` |
| Default model and default agent | Yes. | `packages/schema/src/config.ts:33-38`; docs `services/site/src/docs/content/config.mdx:139-160` |
| Provider definitions and model restrictions | Yes, partially. Custom providers/models can be declared; `policies` can allow/deny provider use. There is no separate simple `enabled_providers` v2 field; use `provider.use`. | `packages/schema/src/config.ts:119-120`; `packages/schema/src/config/provider.ts:75-122`; docs `policies.mdx` matches at `:83-110` |
| Hard-deny tool behavior beyond agent rules | Yes. `policies` supports `tool.use` with resource `<action>:<value>`; it hard-denies permission checks. | `packages/schema/src/config/policy.ts:8-27`; enforcement `packages/core/src/config/plugin/policy.ts:99-114`; docs matches `policies.mdx:112-150` |
| MCP server definitions | Yes. Local MCP command/cwd/environment/disabled/timeouts/pool; remote MCP url/headers/OAuth/disabled/timeouts/pool. | `packages/schema/src/mcp.ts:26-43` and `:57-72`; root hook `packages/schema/src/config.ts:89-91` |
| MCP/skill/plugin/websearch restrictions | Yes. `mcp.use`, `skill.use`, `plugin.use`, `websearch.use` policy actions. | `packages/schema/src/config/policy.ts:15-27`; transforms in `packages/core/src/config/plugin/policy.ts:76-98` |
| Skills discovery paths | Yes. `skills` array supplies additional paths/URLs. | `packages/schema/src/config.ts:95-97` |
| Commands/instructions/references | Yes. | `packages/schema/src/config.ts:98-106` |
| Plugins | Yes, enablement/external package declarations. Corporate lockdown can set empty plugins and deny `plugin.use`. | `packages/schema/src/config.ts:110-112`; `packages/schema/src/config/plugin.ts:6-14` |
| Automations/share/update/snapshots | Yes. | `packages/schema/src/config.ts:39-44`, `:58-60`, `:71-73` |
| Subagent depth | Yes. `experimental.subagent_depth`, default 1. | `packages/schema/src/config/experimental.ts:60-62` |
| Config layering/managed precedence | Yes. System/global/direct/project layering; managed settings highest. But docs explicitly warn settings alone cannot stop added providers/MCP/agents/plugins — policies are needed. | `packages/core/src/config/discovery.ts:13-32`, `:70-179`; `packages/core/src/config.ts:318-405`; docs `config.mdx:29-110` |
| Simple `tools` enable/disable section | **No.** v2.4.2 schema has no root `tools` enable/disable map. It has `tool_output` only. Tool restriction is through `permissions` and `policies`. | `packages/schema/src/config.ts:86-88` is `tool_output`; no `tools` field in `:26-121` |

Critical limitation: stock config controls **agent tool use and catalogs**, not the entire authenticated HTTP API. Direct routes such as `/api/shell`, credential/config reads, permission replies, forms and cross-session mutation still require broker mediation. Therefore corporate lockdown can be mostly declarative, but cannot eliminate the API broker.

## 4. LOC budget

### Current integration production-code volume

Approximate, excluding tests, generated artifacts, upstream source, whole pre-existing `ai_chat/ai_sandbox`, mobile app, and OC4:

| Area | Approx LOC |
|---|---:|
| `desktop/Hub.AgentIsolation` all production files | 7,012 |
| `desktop/Hub.Desktop/OpenCode` | 2,727 |
| OpenCode portions of DesktopBridgeHost/Protocol | ~600 |
| GUI additive package | 1,605 |
| GUI patches + build script | ~600 |
| Shim patch + build tooling | ~1,565 |
| Frontend bridge/page/context/picker | 1,732 |
| Backend `assistant_gateway` | 622 |
| **Total current integration-specific production code** | **~16,000** |

Test/harness volume additionally includes ~6,000 desktop OpenCode/isolation test LOC, ~990 frontend bridge/page tests, plus backend gateway tests and OC4 tests.

### Projected minimal architecture

| Area | Projected LOC |
|---|---:|
| Keep AppContainer/Job/sealed runtime primitives | ~2,600–3,000 |
| Artifact pin/build validation consolidated | ~500–800 |
| Thin pipe transport + additive shim | ~700–1,000 total |
| Single broker lifecycle/API policy/projection layer | ~1,000–1,500 |
| Exact egress policy/executor/handler reused | ~710 |
| Host lifecycle/user binding + minimal desktop bridge or virtual-host glue | ~600–1,000 |
| Stock-config generation from server profile | ~150–300 |
| Stock GUI packaging with at most 4 small patches | ~150–400 additive/patch input |
| React route shell/context/picker reused | ~700 |
| Backend assistant gateway reused | ~622 |
| **Projected integration-specific production code** | **~7,000–9,400** |

Expected reduction: roughly **40–55%** of current integration-specific production LOC, before counting reusable OC4/backend tool code. More importantly, upgrade-sensitive GUI patch surface drops from ten patches plus custom entry/bridge to at most four small opaque-origin/project patches, or near-zero patches if virtual-hosted non-opaque stock GUI proves viable.

## 5. Top deletion / simplification candidates by LOC

| Rank | Candidate | Current LOC | Projected saving |
|---:|---|---:|---:|
| 1 | Unified API policy: delete duplicate `OpenCodeRelayRequestValidator.cs` + `OpenCodeApiEndpointPolicy.cs` split | 2,058 | ~1,200–1,500 after replacement by one mediated policy/projection layer |
| 2 | Browser transport duplication: `hub-bridge.ts` + `opencodeFrameBridge.js` | 1,865 | ~1,500–1,800 if stock GUI uses direct virtual-hosted broker; otherwise still large reduction |
| 3 | Full pipe protocol stack: JS shim + broker core/API/egress state machines + frame infrastructure | ~4,060 | ~1,800–2,500 by thinning to single-purpose framed transport |
| 4 | Production mock/diagnostic removal: `hub-mock.ts`, shim mock fallback, mock-port composition, patches 0008/0009 and trace calls | ~650–750 | nearly all from production; retain only test fixtures |
| 5 | Remove/replace upstream patches 0004/0006/0007/0010 and associated gate/location logic | est. 250–350 patch/input LOC plus host complexity | most of patch LOC and, more importantly, most upgrade risk |

## 6. Recommended minimal target shape

1. Keep OS isolation, artifact pinning, exact egress, grant injection, lifecycle ownership.
2. Keep backend assistant gateway and AiToolRegistry unchanged; implement only a thin MCP adapter.
3. Generate one explicit stock OpenCode config from server profile:
   - provider `hub` OpenAI-compatible endpoint;
   - corporate model aliases;
   - `permissions` deny shell/edit/webfetch/websearch/external_directory as required;
   - `policies` deny all plugins/MCP/skills/integrations/providers except approved corporate entries;
   - corporate agents and `experimental.subagent_depth`;
   - remote MCP `hub` and broker-controlled document MCP.
4. Replace duplicate validators with one broker API layer that does both admission and safe projections.
5. Reduce pipe shim and broker to a single-purpose streaming transport; remove mock fallback and init-config merge.
6. Remove production patches 0004/0006/0007/0008/0009/0010. Test 0001/0002/0003/0005 as the only remaining GUI patches.
7. Investigate virtual-host/static stock GUI loading; if proven, delete `hub-entry`/`hub-bridge`/React frame bridge rather than slimming them.
8. Move all mock/tracing/CDP behavior into a separate diagnostic build.
