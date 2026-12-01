# OpenCode Response Projection Spec (pinned upstream v2.4.2)

**Status:** research complete, ready for implementation
**Upstream evidence base:** `C:\Project\opencode-upstream` (stock OpenCode v2.4.2)
**Broker code:** `C:\Project\HUB-IT-oc-integration\desktop\Hub.AgentIsolation\`

## 0. Summary

The broker currently synthesizes empty catalog responses for `/api/config`, `/api/vcs`, `/api/command`, `/api/integration`, `/api/mcp`, `/api/mcp/resource`, `/api/reference`, `/api/skill`, `/api/shell`, `/api/form` (`TryCreateProjectedApiResponse` in `OpenCodePipeBroker.Api.cs:328-387`) but forwards `/api/provider`, `/api/model`, `/api/model/default`, `/api/agent`, `/api/event`, and the `/api/session` family **byte-for-byte verbatim** (`HandleApiResponseFrame`, `OpenCodePipeBroker.Api.cs:96-238` — response frames are re-published untouched; no response rewriting exists anywhere in the broker today).

Verified in upstream: the raw payloads carry (a) provider/model **merged settings overlays including `apiKey`, `baseURL`, custom headers and bodies** — the apiKey leak path is real and exact field paths are documented below; (b) a server-wide unfiltered event bus including terminal command lines, absolute host paths, shell internals and plugin RPC traffic; (c) agent system prompts and request overlays. The stock GUI consumes only a narrow, fully enumerable subset of all of this. This spec defines the minimal projection per endpoint, field by field, with upstream evidence and breakage risk per field.

## 1. `/api/provider` (GET list) — and why `/api/provider/{id}` is moot

Note: single-provider GET `/api/provider/{id}` is **already denied** by the broker allowlist — `IsEndpointAllowed` (`OpenCodeApiPolicy.cs:969-1001`) matches only the exact `/api/provider` path for GET. The projection below applies to the list response only.

### Wire shape (upstream evidence)

Response: `{ location: { directory }, data: ProviderInfo[] }`.
`ProviderInfo` schema — `packages/schema/src/provider.ts:119-131`:

```
id, canonical?, integrationID?, name, activation ("auto"|"enabled"|"disabled"),
package, compatibility?, settings?, headers?, body?
```

`settings` is `Schema.StructWithRest(..., [Schema.Record(Schema.String, Schema.Any)])` (`provider.ts:91-104`) — an **open record**: every provider-specific option the user's config or a plugin writes lands here verbatim, including `apiKey`, `baseURL`, `region`, `authToken`, etc.

### Proof that secrets reach the wire

- `packages/core/src/plugin/provider/opencode.ts:484-488`: the stock OpenCode provider plugin does `provider.settings = { ...provider.settings, apiKey: "public" }` — a plugin transform writing `apiKey` **into the served catalog object**. Same file line 498 reads `item.provider.settings?.apiKey` back out of the catalog.
- `packages/core/src/provider.ts:232-234` (`nativeSettings`): "The provider options: every settings key OpenCode doesn't read itself" — confirming arbitrary keys ride in `settings`.
- `headers`/`body` overlays (`provider.ts:106-110`) are verbatim config passthroughs; `headers` is where a config puts `Authorization`/`x-api-key` style static credentials.
- `Model.Info` items served by `/api/model` are even more exposed: `packages/core/src/model.ts:217-222` merges **provider-level** settings/headers/body into every model: `settings: Provider.mergeOverlay(Provider.modelSettings(provider?.settings), ...)`, `headers: Provider.mergeHeaders(provider?.headers, model.headers)`, `body: Provider.mergeOverlay(provider?.body, model.body)`. `modelSettings` (`provider.ts:237-239`) strips only the few keys OpenCode reads itself (`timeout`, `compaction`, `cache`, `transport`, `encoding`, `tls`…) — **`apiKey` is not among them and propagates into every model of the provider**.
- `packages/core/src/model-resolver.ts:368-369` (`prepareRuntimeModel` strips a *empty-string* `apiKey` before constructing the runtime model) and `:582` prove `model.settings.apiKey` exists as a catalog field in practice.
- Important precision on the earlier finding: the **credential-store-resolved** key is applied only at model-construction time (`model-resolver.ts:304-310, 420-441`) and is *not* written back into the served catalog in stock upstream. What `/api/model` and `/api/provider` serve is the **config-and-plugin-resolved overlay**: whatever `opencode.json` provider/model `settings`/`headers`/`body` carry (HUB's placeholder apiKey included) plus anything any provider plugin injected (the `apiKey:"public"` precedent proves plugins write here). Exact leak field paths:
  - `GET /api/provider` → `data[i].settings.apiKey`, `data[i].settings.baseURL`, `data[i].headers`, `data[i].body`
  - `GET /api/model` → `data[i].settings.apiKey` (merged provider+model), `data[i].headers` (merged), `data[i].body` (merged), and per-variant `data[i].variants[j].settings|headers|body`

### What the stock GUI actually consumes

The **only** consumer of the wire shape is `normalizeProviderList` in `packages/app/src/runtime/server/global-sync/utils.ts:43-146`. Per provider it reads exactly:

| Field | Use | Evidence |
|---|---|---|
| `id` | map key, `connected[]` | utils.ts:58,129 |
| `canonical` | copied to GUI Provider | utils.ts:60 |
| `integrationID` | copied; matched against integrations in connect flows | utils.ts:61; `app/src/providers/connect/controller.ts:97` |
| `name` | display | utils.ts:62 |
| `settings` | copied verbatim to `Provider.options` | utils.ts:65 |

Per model (see §2). **Never read:** `activation`, `package`, `compatibility`, `headers`, `body`. `connected` is computed as *every listed provider* (utils.ts:129) — `activation` plays no role.

Downstream audit of `Provider.options` (= `settings` copy): grep over `packages/app/src` for `model.options`, `provider.options`, `.options.temperature`, `.options[`, `.headers` finds **no consumer** — the `options`/`headers` fields on the normalized types (`app/src/runtime/server/types.ts:102-103,119`) are v1-compat vestiges passed along unread. The only `.options` hits are unrelated UI form-field options.

### Projection spec — `/api/provider`

Keep the envelope: `{ location: { directory }, data: [...] }` (the GUI keys catalog cache by `location.directory` — `packages/client/src/solid/data.ts:1614-1634`; the policy already constrains it to the isolated directory).

Per provider object:

| Field | Decision | Justification / breakage risk |
|---|---|---|
| `id` | KEEP | Required — map key; dropping breaks everything |
| `name` | KEEP | Required — display |
| `canonical` | KEEP-if-present | Harmless string id; copied into GUI type |
| `integrationID` | KEEP-if-present | Needed by connect/account UI matching; harmless id |
| `activation` | DROP or pass-through | Never read. Recommend DROP for minimalism; zero breakage either way |
| `package` | DROP | Never read for providers (it IS read for models, see §2) |
| `compatibility` | DROP | Never read for providers |
| `settings` | **STRIP ENTIRELY** | Leak vector (`apiKey`, `baseURL`). Normalize uses `provider.settings ?? {}` (utils.ts:65) — absent key is safely handled. Breakage risk: **none found**; verify per test plan T9 |
| `headers` | **STRIP ENTIRELY** | Leak vector (static auth headers). Never read. Same safe-omit reasoning |
| `body` | **STRIP ENTIRELY** | Leak vector. Never read |

Optional hardening (recommended): filter `data[]` to providers that own at least one `ApprovedModels` entry from `OpenCodeApiPolicyOptions` — the GUI's connected/default model logic then cannot surface a model the prompt policy would reject. Not required for correctness; the composer handles empty catalogs with a "model required" toast (`composer/model.ts:320-325`).

## 2. `/api/model` (GET list) and `/api/model/default`

### Wire shape

`{ location, data: ModelInfo[] }`; `/api/model/default` → `{ location, data: ModelInfo | null }`.
`ModelInfo` — `packages/schema/src/model.ts:130-158`:

```
id, modelID, providerID, canonical?, type?, family?, name, compatibility?, package?,
settings?, headers?, body?, capabilities{tools,freeform?,input[],output[],temperature?},
variants[{id, settings?, headers?, body?}], experimental{speed{base,id,faster}?}?,
time{released}, cost[{tier?,input,output,cache{read,write}}],
status("alpha"|"beta"|"deprecated"|"active"), enabled, limit{context,input?,output}
```

### What the stock GUI consumes

All consumption funnels through `normalizeProviderList` (utils.ts:70-124) plus downstream readers. Exact consumed set:

| Field | Use | Evidence |
|---|---|---|
| `id`, `providerID` | identity keys | utils.ts:75-77 |
| `modelID` | `api.id` (the provider-API id) | utils.ts:79 |
| `package` | `api.npm` (provider icon/package) | utils.ts:81 |
| `name` | display; `(latest)` suffix parsing | utils.ts:83; `models.tsx:107-111` |
| `family` | grouping into families for latest-model computation | utils.ts:84; `models.tsx:24-34` |
| `status` | `deprecated` filtered out; copied | utils.ts:73,118 |
| `capabilities.input[]`/`output[]` | modality icons/attachment capability (`includes("text"/"image"/"audio"/"video"/"pdf")`) | utils.ts:91-106; `details.tsx:32-43` |
| `capabilities.tools` | tool-use capability icon | utils.ts:92; `details.tsx:129` |
| `compatibility.reasoningField` | reasoning capability detection (presence only) | utils.ts:88-90 |
| `variants[].id` | variant picker keys — **only the keys** | utils.ts:122; `variant.ts:11-14` ("Only the presence of variants matters here"); `selection.ts:83,315,327` (`Object.keys(...)`) |
| `cost` | first non-tiered (or first) entry: input/output/cache.read/cache.write; free-model detection | utils.ts:74,109-116; `models.tsx:19-20` |
| `limit` | context size display, copied whole | utils.ts:117; `details.tsx:70` |
| `time.released` | release recency/newest-per-family | utils.ts:121; `models.tsx:64-83` |
| `experimental.speed` | speed variant feature (`base`,`id`,`faster`) | utils.ts:123; `models.tsx:118-151` |

**Copied but never read downstream:** `settings` → `options` (utils.ts:119), `headers` → `headers` (utils.ts:120), `variants[].settings` values (utils.ts:122 — keys matter, values unread).
**Never read at all:** `canonical` (model-level), `type` (server already filters to chat for the default query — `core/src/model.ts:244-253`), `enabled` (server `available()` returns only enabled — `model.ts:259`; the GUI never reads the flag), `body`, `compatibility` beyond `reasoningField`, `capabilities.freeform`, `capabilities.temperature` (hardcoded `false` in normalize, utils.ts:86), `cost[].tier` beyond selecting the base tier, per-variant `headers`/`body`.

### Projection spec — per model

KEEP verbatim: `id`, `modelID`, `providerID`, `name`, `family?`, `status`, `capabilities` (may pass whole — no secret content; or narrow to `tools,input,output`), `compatibility` narrowed to `{ reasoningField? }` only, `package?`, `cost`, `limit`, `time`, `experimental.speed?`, `enabled`.

STRIP: `settings` (leak: apiKey/baseURL), `headers` (leak), `body` (leak), `type` (unread; optional either way), `canonical` (unread; optional).
Variants: keep array with `{ id }` per variant — **strip `settings`/`headers`/`body` from every variant**. Presence of the key in the `variants` record is all the GUI reads; `variant.settings ?? {}` (utils.ts:122) makes empty/absent values safe.
`/api/model/default`: same projection applied to the single object (or `null`).

Breakage risk if a kept field is dropped: `variants` keys missing → variant picker empty (user can't pick effort levels); `compatibility.reasoningField` missing → reasoning icon/behavior detection degrades; `experimental.speed` missing → speed picker disappears; `cost` missing → free/paid logic misclassifies (`isFreeModel` treats absent cost as free, models.tsx:19-20) and cost display breaks; `time.released` missing/0 → model never counts as "recent" and visibility defaults shift (models.tsx:191-194 — actually *unparseable* dates stay visible, so dropping is cosmetic-degrading, not breaking). None of these is a hard crash; the only hard-required fields are `id`, `providerID`, `modelID`, `name`, `status`, `capabilities.input/output/tools`, `variants` (array, may be empty), `cost` (array, may be empty), `limit`, `time`.

Optional hardening (recommended): filter `data[]` to entries whose `{providerID}/{id}` (+ any variant) intersects `ApprovedModels`. Directly aligns the pickable catalog with the prompt-admission policy.

## 3. `/api/agent` (GET list)

### Wire shape

`{ location, data: AgentInfo[] }`; `AgentInfo` — `packages/schema/src/agent.ts:22-44`:

```
id, name, model?{id,providerID,variant?}, request{settings,headers,body} (REQUIRED, Provider.Request shape),
system?, instructions?, description?, mode("subagent"|"primary"|"all"), hidden, color?, steps?, permissions[]
```

### What the stock GUI consumes

Only `normalizeAgentList` (`utils.ts:17-41`) touches the wire shape. It reads: `id` (→`name`), `description`, `mode`, `hidden`, `request.settings.temperature`/`topP` (copied out), `color`, `permissions` (mapped), `model{providerID,id}` + `variant`, `system` (→`prompt`), `request.settings` (→`options`), `steps`.

Downstream consumers of the normalized agents:

- **Agent list for switching**: `selection.tsx:324-328` — filter `mode !== "subagent" && !item.hidden`; composer dropdown uses `.name` only (`composer/model.ts:508-518`); agent cycling uses names.
- **@-mentions**: `composer/model.ts:247-255` — filter `!agent.hidden && agent.mode !== "primary"`; uses `name` only.
- **Configured model/variant per agent**: `variant.ts:48-61` reads `agent.model` and `agent.variant`.
- **`color`**: copied; used for agent tinted UI where present — harmless, keep.
- **`description`**: copied; displayed in agent pickers — keep.
- **Never consumed downstream:** `temperature`, `topP`, `prompt` (= `system`), `options` (= `request.settings`), `permission` (mapped but no reader found in `packages/app/src` — enforcement is server-side), `steps`, `native`. These are v1-compat carryovers. (`instructions` isn't even copied by normalize.)

CRITICAL SHAPE NOTE: `normalizeAgentList` dereferences `agent.request.settings.temperature` **without optional chaining** (utils.ts:25-28). `request` and `request.settings` must therefore exist as objects. Projection must **rewrite** `request` to `{ settings: {}, headers: {}, body: {} }` rather than dropping the key — dropping `request` crashes the GUI with a TypeError.

### Projection spec — per agent

| Field | Decision | Justification / breakage risk |
|---|---|---|
| `id` | KEEP | identity |
| `name` | KEEP | display/schema-required |
| `mode` | KEEP | primary/subagent filtering — dropping breaks mode filter (`undefined !== "subagent"` would wrongly pass) |
| `hidden` | KEEP | hidden-flag handling — dropping makes hidden agents visible (both filters treat undefined as visible) |
| `description` | KEEP-if-present | display; harmless |
| `color` | KEEP-if-present | display; harmless |
| `model` | KEEP-if-present | per-agent configured model/variant resolution |
| `request` | **REWRITE to `{settings:{},headers:{},body:{}}`** | Leak vector (settings is the same open overlay; can carry apiKey/baseURL/headers). Hard requirement: object must exist (see above). Breakage if rewritten as empty: temperature/topP extraction yields `undefined` — verified no downstream consumer |
| `system` | **STRIP** | System-prompt internals; never displayed. Breakage: none (copied to `prompt` but unread) |
| `instructions` | **STRIP** | Same class of prompt internals; not even copied |
| `steps` | STRIP-or-keep | unread; harmless either way — recommend strip for minimalism |
| `permissions` | STRIP-or-keep-empty-array | no GUI consumer found; enforcement is server-side. Residual risk: if some UI path reads `agent.permission` expecting v1 shape, it sees `[]` — no crash (it's `.map`ped in normalize; `permissions` must remain an **array** if kept — safest is `[]` rather than absent because the schema marks it required and normalize calls `.map` on it — **dropping the key crashes** utils.ts:30). **Verdict: rewrite to `[]`** |

Optional hardening: filter `data[]` to `ApprovedAgents` — NOT recommended broadly: subagent-mode agents are filtered out of pickers anyway, and the session transcript renders agent ids from event payloads, not the catalog. Filtering the list to exactly `ApprovedAgents` is safe and is the simplest correct hardening: the GUI then only ever offers policy-approved agents.

## 4. `/api/event` (SSE stream)

### Architecture facts (verified)

- `/api/event` is a **server-wide broadcast**: `packages/server/src/event-feed.ts:48-70` — every bus event matching `isOpenCodeEvent` is offered to every subscriber; the optional `types` query filter is the only server-side narrowing. **No per-session or per-location scoping exists server-side.**
- The stock GUI subscribes **without any `types` filter** — `packages/client/src/solid/connection.ts:97` (`api.event.subscribe({ signal, onActivity })`), and its reconnect logic **hard-requires the first frame to be `server.connected`** (`connection.ts:106-107`).
- Client-side filtering: by event **type** in each subscriber (`shared-events.ts:82-84`) and by `location.directory` only in the per-directory wrapper (`app/src/runtime/server/client.tsx:34,40`). The global data layer (`client/src/solid/data.ts`) processes events for **all sessions of all locations** — guards are only "is this session/message already in my store" (e.g. `data.ts:621`, `:908`). `session.created` for **any** session triggers a full fetch of that session (`data.ts:891-903`) — internal/system sessions therefore do leak into the GUI today.
- Full public event manifest — `packages/protocol/src/groups/event.ts:80-86` over `packages/schema/src/event-manifest.ts:76-87`; exact wire type list confirmed in generated client `types.ts:4590-4691`.

### Event classification

Legend — **FWD** = forward verbatim (needed, session-scoped, no meaningful leak); **REWRITE** = forward with field stripping; **DROP** = never forward.

**Core streaming/lifecycle — FWD (GUI hard-required):**

| Event type | Why required (evidence) |
|---|---|
| `server.connected` | Connection handshake hard requirement (`connection.ts:106`); triggers rehydration (`data.ts:822-862`) |
| `session.created` | Session discovery/hydration (`data.ts:891`) |
| `session.deleted` | Deletion propagation (`data.ts:904`, `notification.tsx:452`) |
| `session.renamed` / `archived` / `unarchived` / `viewed` / `permissions` / `metadata.updated` / `moved` | Session info maintenance (`data.ts:952-1004,1360-1364`) |
| `session.agent.selected` / `session.model.selected` | Transcript agent/model rows + selection reconcile (`data.ts:914-951`; `selection.tsx:553-554`) |
| `session.usage.updated` | Cost/token display (`data.ts:907`) |
| `session.inbox.enqueued` / `.delivered` / `.cancelled` / `.delivery.changed` | Prompt queue/steer lifecycle (`data.ts:1027-1068`; `handoff.ts:76-81`) — REQUIRED for queue correctness |
| `session.execution.started` / `.succeeded` / `.failed` / `.interrupted` | Busy/idle status derivation — the GUI's *only* running-state source (`data.ts:1301-1359`) — and idle transcript markers |
| `session.step.started` / `.first-token` / `.streamed` / `.ended` / `.failed` | Assistant message lifecycle, error display, retry UI, cost/tokens (`data.ts:1117-1194`; error consumers `session/composer/region.tsx:255`, `usage-exceeded-dialogs.tsx:139`, `go-limit-tray.tsx:58`, `free-limit-panel.tsx:28`) |
| `session.text.started` / `.delta` / `.ended` | Streaming text render (`data.ts:1195-1209`) |
| `session.reasoning.started` / `.delta` / `.ended` | Reasoning render (`data.ts:1274-1295`) |
| `session.tool.input.started` / `.delta` / `.ended` / `session.tool.called` / `.progress` / `.success` / `.failed` | Tool call streaming/render (`data.ts:1210-1273`) |
| `session.retry.scheduled` | Retry countdown UI (`data.ts:1296-1300`) |
| `session.compaction.started` / `.delta` / `.ended` / `.failed` | Compaction rows (`data.ts:1308-1319,1390-1450`) — auto-compaction can fire regardless of policy |
| `session.instructions.updated` / `session.synthetic` | System/synthetic transcript rows (`data.ts:1069-1092`) |
| `session.skill.activated` | Skill transcript rows — note: skills are empty-catalog in-slice, but the event is session-scoped and harmless; FWD-or-DROP, recommend FWD for forward-compat |

Leak content within the FWD set, accepted by design: tool inputs/outputs include whatever the model does **inside the user's own session** — that content IS the product. Paths in tool payloads are workspace-relative (`Step.Ended.files` is `RelativePath` — `session-event.ts:383`).

**Permission/form interaction — FWD:**

| Event type | Notes |
|---|---|
| `permission.asked` / `permission.replied` | Needed for permission dock state (`data.ts:1451-1460`; `auto-approve.ts:42-45`; `requests/model.ts:51`). Resources can embed command strings — but they describe the *user's own* pending action, and the GUI cannot render correct state without them. In the HUB slice permission **writes** are denied, so these can only inform display; still correct to forward |
| `form.created` / `form.replied` / `form.cancelled` | Question/elicitation docks (`data.ts:1461-1464,1523-1529`; `question-controller.ts:93-94`; `elicitation-controller.ts:104-105`; `websearch.ts:68`). Payload = form title/fields text (`schema/form.ts:136-140`) — session-scoped, low sensitivity |

**Catalog invalidation — FWD (payload-empty or id-only, zero leak):**

`provider.updated`, `model.updated`, `agent.updated` — all carry `data: {}` (`schema/provider.ts:29`, `model.ts:14`, `agent.ts:11`); they only trigger catalog re-fetch (`data.ts:1503-1511`). Required so catalog caches refresh if the host reconfigures the runtime.

**Conditional — REWRITE or DROP:**

| Event type | Classification | Rationale |
|---|---|---|
| `session.shell.started` / `session.shell.ended` | **DROP** | Payload embeds full `Shell.Info`: `command`, **`cwd` (absolute host path)**, **`file` (absolute capture-path)**, `pid`, `shell` (`schema/shell.ts:41-55`). GUI consumes them for shell transcript rows (`data.ts:1093-1116`), but in the relay slice shell creation endpoints are outside the allowlist, so these cannot fire legitimately; dropping is noise-free. If a future slice enables shell, REWRITE instead: strip `cwd`→basename or isolated-relative, drop `file`/`pid` |
| `experimental.job.updated` | **FWD** (documented tradeoff) | Required for subagent activity capsule/tracking (`data.ts:864-887`; `requests/model.ts:179`). `Job.Shell.command` leaks command lines and `Job.Image/Video.path` leak paths (`schema/job.ts:34-64`) — but shell/image/video jobs cannot originate in-slice; subagent jobs (`childSessionID`, `agent`, `description`) are needed and user-derived. Optional rewrite: for `kind=="shell"` blank the `command` — moot in-slice |
| `project.updated` | FWD-or-DROP, recommend **FWD** | Project list maintenance (`data.ts:888-890`). Carries `canonical` absolute path — but the isolated working directory is already exposed to the GUI by design (it supplies it in every catalog query) |
| `session.forked` | DROP-or-FWD | Not handled by `data.ts` at all; fork endpoints outside slice. Harmless either way — recommend DROP for minimalism |
| `session.revert.staged` / `.cleared` / `.committed` | DROP-or-FWD | Revert endpoints are outside the relay allowlist, so these cannot fire in-slice; `handoff.ts:82` and `data.ts:1365-1389` consume them when present. Recommend FWD (session-scoped, no extra leak) so a future revert-enabled slice needs no projection change; DROP is equally safe today |

**DROP — pure noise/leak, no GUI consumer in the relay slice:**

| Event type | Leak / noise rationale |
|---|---|
| `pty.created` / `.updated` / `.exited` / `.deleted` | Terminal internals: `command`, `args`, **`cwd` absolute**, `pid` (`types.ts:876-885`). PTY endpoints denied in-slice |
| `persistent-pty.added` / `.removed` / `.updated` | Same class + per-session terminal state |
| `shell.created` / `.exited` / `.deleted` | Background-shell panel data: full `Shell.Info` leak as above. No shell endpoints in-slice |
| `filesystem.changed` | File-watch invalidation for the file browser (`workspaces/files/model.tsx:324`) — `/api/fs` family is denied in-slice, so the watcher can never serve a purpose; payload is a workspace file path |
| `worktree.updated` / `worktree.resolved` | Worktree adoption machinery (`data.ts:1005-1026`; `sync.tsx:156`) — isolated runtime has no worktrees |
| `artifact.updated` | Artifact endpoints denied |
| `experimental.push.updated` | Mobile push infrastructure; no desktop GUI consumer |
| `experimental.mcp.event`, `mcp.status.changed`, `mcp.resources.changed` | MCP server internals; MCP catalog is projected empty in-slice. (`mcp.status.changed`/`resources.changed` would only trigger re-fetch of empty projections — `data.ts:1575-1583`) |
| `config.updated`, `websearch.updated`, `reference.updated`, `command.updated`, `skill.updated`, `integration.updated`, `credential.updated`, `credential.switched` | Each merely triggers re-fetch of a catalog that is either empty-projected (config/command/skill/integration/reference) or static in-slice (credential: payload is ids only but meaningless here — `data.ts:1467-1497`). DROP all as noise. Exception rationale: `integration.updated`/`credential.*` also invalidate **model/provider** caches — but static in-slice runtime config means nothing ever changes; if the host adds runtime reconfiguration later, these three can move to FWD at zero risk since payloads carry no secrets |
| `installation.updated` / `installation.update-available` | Version/update UX; HUB host owns updates |
| `tui.prompt.append` / `tui.command.execute` / `tui.toast.show` / `tui.session.select` | TUI-only control events |
| `location.shutdown` / `models-dev.refreshed` | No GUI consumer in-slice |
| `session.status` / `session.idle` | TUI-compat shims (`event-manifest.ts:79-80` comment). GUI derives status from `session.execution.*`; only the out-of-slice voice feature reads `session.idle` (`voice/call.ts:62`). DROP — but note in test plan T7 |
| `rpc.*` (wildcard) | Plugin RPC events — arbitrary plugin payload shapes (`event.ts:14-21`). Plugin endpoints denied in-slice; pure leak surface |
| `vcs.branch.updated` | Triggers vcs re-fetch which is empty-projected; noise |
| `lsp.updated`, legacy v1 events (`message.updated` etc.) | Not in the server wire manifest at all (`event-manifest.ts:76-87` excludes them) — listed for completeness |

### Cross-session scoping analysis (the critical question)

- **The GUI cannot and does not scope its subscription** — one shared unfiltered stream per server (`client.tsx:109-141`), demuxed client-side by type and (only for per-directory consumers) by `location.directory`.
- Within one brokered runtime instance there is exactly one user, so cross-*user* leakage cannot exist. What CAN leak into the GUI: (a) **internal/system sessions** — e.g. title-generation or compaction side-sessions if the runtime creates any, and **subagent child sessions** spawned by the task tool. Their `session.created` + full event stream flow into the GUI, and `data.ts:891-903` actively fetches every created session's info. Subagent sessions are legitimate GUI content (the activity capsule links into them); truly internal sessions would be noise but carry their prompt/token content in events. (b) Events carrying host paths/pids/commands — handled by the DROP table above.
- **Projection design:** the type-allowlist above is the primary defense. Optional phase-2 hardening: session-family filtering — the broker already witnesses every relay-created session id (`OpenCodeValidatedEndpointKind.CreateSession`) and can learn subagent children from `session.created` events whose `parentID` chains to a relay session; events for sessions outside the family would be dropped. Not required for confidentiality in the single-user runtime; recommended only if internal sessions prove noisy. Effort: +120-180 LOC. **Do not implement session filtering without also forwarding the filtered `session.created` for children — the GUI's family/cost logic (`data.ts:1648-1664,1722-1730`) depends on parent linkage.**

### SSE rewrite mechanics note

The projection must be a **streaming line filter**, not a buffering one: pass `:`-prefixed heartbeat/comment lines verbatim (`event-feed.ts:23` — 15 s heartbeat; the client idle watchdog depends on them, `connection.ts:86-92`); for each `data: {json}` frame parse the single JSON object, decide by `type`, forward (or drop) **preserving the exact `data: ...\n\n` framing**. Events are one-frame-per-line JSON — `frame()` at `event-feed.ts:29-31`. Multi-line data never occurs because `JSON.stringify` emits no raw newlines.

## 5. `/api/session` family — sensitive-field review

`SessionInfo` (`types.ts:2460-2477`; schema `session-event.ts` / `session.ts`): `id`, `parentID`, `fork`, `projectID`, `agent`, `model`, `cost`, `tokens`, `outcome`, `time`, `title`, `subpath`, `metadata`, `permissions`, `revert`, `location{directory}`.

- `location.directory` — the absolute isolated working directory. **Not a new exposure**: the GUI itself supplies this value in every catalog query (`location[directory]`) and the policy already constrains it to the isolated directory (`OpenCodeApiPolicy.cs:928-946`). Within the trust model it is not sensitive — but note it also appears inside every event's `location` and every catalog response envelope; consistent pass-through is correct.
- `location.project.canonical` in `/api/location` responses (`LocationPublicInfo`, `types.ts:424-427`) — same isolated tree in-slice; acceptable.
- `metadata` — "Host-supplied annotations resolved at creation" (`session-event.ts:52-53`). Arbitrary record; the relay already bounds inbound metadata to ≤2 KB at creation (`OpenCodeApiPolicy.cs:431-441`). Server-added keys could carry internals. Risk is low; recommend pass-through in v1 of the projection, flagged for audit. GUI usage: transcript message `metadata` propagation only.
- `permissions` — ruleset display; session-scoped, keep.
- `subpath` — relative path, harmless.
- Message payloads (`/api/session/{id}/message`): full user/assistant/tool content — the product itself; no projection possible. Tool `input` records may embed absolute paths the model chose (inside the isolated workspace — acceptable) and command lines for bash-type tools — **visible to the user by design**; this is inherent to any GUI that renders tool use and is not a projection-solvable leak.
- Idle/system internals: none observed in session responses.

**Verdict: no field-level projection needed for the session family in this slice** beyond what the request policy already constrains. Revisit if `metadata` proves to carry host internals in practice (audit item T10).

## 6. Implementation notes

### Where it plugs in

There is **no response-rewriting stage in the broker today** — this is the central new infrastructure. Two candidate placements:

1. **Host-side broker (recommended)** — same trust zone as `OpenCodeApiPolicy`/`TryCreateProjectedApiResponse` (`OpenCodePipeBroker.Api.cs`). Implement a response-projection stage keyed off the *validated request* (method+path are known before forwarding):
   - For bounded JSON GETs (`/api/provider`, `/api/model`, `/api/model/default`, `/api/agent`): buffer the full body (already bounded by `OpenCodePipeBrokerOptions.MaxApiResponseBodyBytes` — verify the configured maximum covers a few hundred KB; a full models.dev catalog excerpt can reach low hundreds of KB), parse with `System.Text.Json` (`JsonDocument`, consistent with existing policy code), project per §1-§3, re-serialize, fix up `content-length`/framing in `OpenCodeApiResponseMetadata`, and serve through the same channel shape `TryCreateProjectedApiResponse` uses (lines 368-386) — i.e. the projection layer sits *behind* the forwarded fetch as a post-processing step before frames reach `OpenCodeApiStream` consumers.
   - For `/api/event` (infinite SSE): a streaming transform over the `OpenCodeApiStream` body channel — re-chunk bytes into lines, apply §4 filtering per `data:` frame, pass heartbeats/verbatim bytes otherwise. Must handle frames split across chunk boundaries (small line-assembler state machine).
   - Implementation shape suggestion: wrap `StartApiRequestAsync`'s returned stream in a decorating `OpenCodeApiStream` whose body reader applies the projection — keeps `HandleApiResponseFrame` untouched and contains all new logic in one new file, e.g. `OpenCodeApiResponseProjection.cs`, plus a small dispatch addition near `TryCreateProjectedApiResponse` (`OpenCodePipeBroker.Api.cs:336-342`).
2. Shim-side (isolated process) — rejected: policy belongs in the host; the shim should stay a dumb relay. Also the shim sees raw OpenCode responses before the broker validates them, widening the trust surface for parser bugs.

### Estimated LOC

| Component | Estimate |
|---|---|
| `OpenCodeApiResponseProjection.cs` — dispatch, stream decoration, JSON buffering helpers | ~120-160 |
| Provider/model/agent projectors (§1-§3) incl. variant + agent-request rewrites | ~150-200 |
| SSE line assembler + type-allowlist filter for `/api/event` | ~150-220 |
| Response metadata fix-up (content-length, chunked framing) | ~30-50 |
| Unit tests (projection correctness, golden upstream payloads, SSE frame splitting, CRLF/chunk-boundary cases) | ~300-400 |
| **Total** | **~750-1000 LOC** (of which ~450-630 product code) |

The per-endpoint projectors should be **keep-list rewrites** (build output objects field-by-field as in the tables, never delete-list) so that any new upstream field is dropped by default — same philosophy as the existing request body validators (`TryValidateCreateSessionBody`, `OpenCodeApiPolicy.cs:329-449`).

## 7. Test plan — stock-GUI behaviors to verify after projection

Against the real stock GUI pointed at a brokered runtime:

1. **T1 Streaming render**: send a prompt; verify token-by-token text rendering, reasoning blocks, tool call streaming (input delta → running → completed), and final cost/tokens display. Exercises `session.step.*`, `session.text.*`, `session.reasoning.*`, `session.tool.*` FWD correctness.
2. **T2 Retry**: force a provider failure (bad key in host config); verify the retry countdown banner (`session.retry.scheduled`) and the error card rendering (`session.step.failed` → `assistant.error` display; `session-error.tsx`).
3. **T3 Cancel/interrupt**: interrupt a running turn; verify busy→idle transition, `interrupted` idle marker row, and composer re-enable (`session.execution.interrupted`).
4. **T4 Permission display**: configure the runtime to require approval for some tool action; verify the permission dock appears with correct action/resource text (`permission.asked`). Confirm the reply failure mode is graceful (writes are policy-denied — expected: error toast, not a hang or crash).
5. **T5 Model/agent selection UX**: open the model picker — names, families, cost, modality icons, context sizes, variant list (effort levels), speed entries all render; select a model+variant and confirm the composer chip updates and the prompt is admitted. Exercises `/api/model`+`/api/provider` projection completeness (esp. `variants` keys, `compatibility.reasoningField`, `experimental.speed`, `time.released`, `cost`). Cycle agents (build/plan); `@` mention list shows agents per mode/hidden rules.
6. **T6 Session list/sidebar**: session titles, recency ordering, busy indicators, unread/idle states, archive/unarchive. Exercises session lifecycle event FWD and `/api/session` pass-through.
7. **T7 Regression check for dropped events**: confirm no console errors or stalled UI from dropped `session.idle`/`session.status` (expected: nothing — GUI derives status from execution events); no terminal/background shell UI expectations (out of slice); no file-watcher refresh (out of slice).
8. **T8 Reconnect resilience**: suspend/resume or restart the runtime; verify `server.connected` rehydration restores sessions, busy states, catalogs — projection must forward `server.connected` first-frame verbatim and must not corrupt SSE framing after the rewrite (watch for missing heartbeats — idle watchdog aborts at 45 s, `connection.ts:33`).
9. **T9 Secret-scan verification**: capture the GUI-side bytes of `/api/provider`, `/api/model`, `/api/agent` and the event stream during a full session; assert absence of the configured apiKey placeholder string, `baseURL` values, static auth header values, agent system-prompt text, absolute host paths outside the isolated directory, and pid/command-line strings.
10. **T10 Audit `session.metadata`**: inspect live session info responses for host-injected metadata keys; decide pass/strip with evidence (currently pass-through per §5).
11. **T11 Subagent flow** (if task tool enabled): trigger a subagent; verify the activity capsule, child session opening, and family cost aggregation — exercises `experimental.job.updated` FWD and cross-session event necessity.
12. **T12 Queue/steer**: with a turn running, send a steer and a queued follow-up; verify ordering and pending-row behavior (`session.inbox.*` events).

## 8. Appendix — upstream evidence index

| Claim | File:lines |
|---|---|
| Provider.Info open settings record | `packages/schema/src/provider.ts:91-131` |
| Plugin writes apiKey into served provider settings | `packages/core/src/plugin/provider/opencode.ts:484-498` |
| Provider overlays merged into every served model | `packages/core/src/model.ts:209-223`; `provider.ts:228-239` |
| apiKey present in catalog model settings | `packages/core/src/model-resolver.ts:368-369,582` |
| Credential-resolved key applied only at construction (not catalog) | `packages/core/src/model-resolver.ts:304-310,420-441` |
| GUI provider/model consumption (only) | `packages/app/src/runtime/server/global-sync/utils.ts:43-146` |
| GUI agent consumption + unguarded `request.settings` dereference | `utils.ts:17-41` |
| Agent list filtering by mode/hidden | `packages/app/src/providers/models/selection.tsx:324-328`; `composer/model.ts:247-255` |
| Variant keys-only consumption | `providers/models/variant.ts:11-14`; `composer/selection.ts:83,315,327` |
| Event bus unfiltered broadcast | `packages/server/src/event-feed.ts:48-83`; `handlers/event.ts` |
| Wire event manifest | `packages/schema/src/event-manifest.ts:76-87`; generated `types.ts:4590-4691` |
| GUI unfiltered subscription + server.connected hard requirement | `packages/client/src/solid/connection.ts:97,106-107` |
| Client-side-only filtering (type, directory) | `client/src/shared-events.ts:82-84`; `app/src/runtime/server/client.tsx:30-45` |
| GUI event handlers (per-type consumption) | `packages/client/src/solid/data.ts:820-1584` |
| Shell.Info absolute-path/pid/command leak shape | `packages/schema/src/shell.ts:41-55` |
| Job leak shapes | `packages/schema/src/job.ts:34-79` |
| Permission/form payload shapes | `packages/schema/src/permission.ts:26-54`; `form.ts:136-140,173-176` |
| SessionInfo shape | `packages/client/src/promise/generated/types.ts:2460-2477` |
| Broker current projection + verbatim forwarding | `OpenCodePipeBroker.Api.cs:328-387` (synthesis), `:96-238` (verbatim frames) |
