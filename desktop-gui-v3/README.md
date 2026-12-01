# HUB Assistant GUI v3 — minimal OpenCode v2.4.2 adaptation

Date: 2026-12-01. Scope: stock OpenCode `v2.4.2` (`fc31a485317970bcf6be7b431a9830aaef875731`) plus the smallest employee lockdown practical. This set is independent of `desktop/opencode-gui`; it does not use the legacy ten-patch pipeline.

## Result

- **5 patches, 15,815 bytes total**:
  - 0001–0004 are the four reviewed opaque-origin/single-project compatibility patches (5,146 bytes).
  - `0005-employee-lockdown-ui.patch` is the only corporate UI patch (10,669 bytes).
- Legacy pipeline: **10 patches, 19,508 bytes**. New set is **50% fewer patches and 3,693 bytes (18.9%) smaller**. More importantly, the six mediation/diagnostic patches 0004/0006/0007/0008/0009/0010 from the legacy review are absent.
- If the V3 virtual-host transport removes the opaque-origin requirement, 0001–0004 can be dropped, leaving **1 UI patch / 10,669 bytes** plus additive overlay files.
- Static validation: every patch passes `git apply --check` against the pinned pristine checkout (see below). TypeScript compile and runtime QA remain open.

## Hide inventory and mechanism

Mechanism classes: **A** stock config/mediation already enough; **B** overlay CSS; **C** minimal upstream patch.

| Surface | Stock source evidence | Stock gate? | Chosen mechanism |
|---|---|---|---|
| Model picker chip | `packages/app/src/composer/composer.tsx:75-86` passes `ComposerModelControl`; opens `DialogSelectModel` at `:109-113` | none | B: CSS hides whole `[data-slot="composer-controls"]` strip; C removes palette/slash/key access |
| Model choose/variant/speed commands | `packages/app/src/composer/commands.tsx:109-149` registers `model.choose`, `model.variant.cycle`, `model.speed.cycle`, usage | none | C: `employeeLockdown()` returns no composer command entries |
| Agent cycling / Build-Plan programmer agents | `commands.tsx:157-173`; agent list consumption filters `hidden` in `providers/models/selection.tsx:324-327`; schema flag in `packages/schema/src/config/agent.ts:17` | **yes for visual agent list** | A: `agents.<name>.hidden:true` in `config/opencode.employee.example.json`; C removes cycle commands |
| Provider selection dialog | `providers/connect/dialog.tsx:62-72` dialog root; picker fallback `:264-270`; provider list `:300-496` | policies can deny server-side, but do not remove UI | C removes `provider.connect` command; A mediated catalog/policies make server deny residual API use; settings page hidden by C |
| API-key form | `providers/connect/dialog.tsx:836-863` method list; `ApiAuthView` and `data-input="provider-api-key"` at `:975-1007` | no UI gate | C removes entry points; A broker/projection must deny credential APIs |
| OAuth/external account connection | same dialog; `connectMethods`/external form `:498-538`, external browser step `:634-673` | `integration.connect` policy exists (`packages/schema/src/config/policy.ts:8-27`) but is enforcement, not presentation | C removes entry points; A server-side policy deny |
| Custom providers/models/endpoints | config schema `packages/schema/src/config/provider.ts:113-122` (`providers`, custom `models`, settings); model visibility page `settings/models/models.tsx:43-52,98-121` | server config, no employee-safe UI gate | A server-generated sole `hub/auto` provider; C hides Models/Providers settings and direct routes |
| OpenCode/model server add-edit | `servers/connect/dialog.tsx:25-31,106-191`; first-run screen `servers/connect/screen.tsx:12-17,55-153`; Settings server panel `settings/shell.tsx:346-360` | none | C hides Servers nav, search entries and direct route; V3 broker supplies one canonical server |
| Settings Providers/Models/Extensions/Projects/Workspaces/Experimental | nav arrays in `settings/shell.tsx:45-66`; panels at `:297-342`; route parser `settings/route.ts:3-15,48-74` | experimental page itself can disappear only when feature unavailable; other pages no flag | C filters nav, direct routes and search index |
| Plugin install/update UI | `settings/providers/extensions.tsx:338-377` plugin tab/list/update | `plugins: []` prevents external server plugins but does not hide the page or built-ins | A `plugins: []`; C hides Extensions page/search; C removes pairing/updater builtin GUIs |
| MCP management UI | `settings/providers/extensions.tsx:202-335`; dialog `providers/connect/mcp-dialog.tsx:35-52` | `mcp.use` policy enforcement, not presentation | A mediated exact empty/whitelisted MCP catalog + C hides Extensions UI |
| Skills installation UI | `settings/providers/extensions.tsx:381-420` | `skill.use` policy enforcement, not presentation | A `skills: []` plus broker projection; C hides Extensions UI |
| Terminal plugin | static built-in registration `packages/gui-plugins/src/renderer.ts:8-9,43`; terminal panel contribution `terminal/renderer.tsx:225` | **no config gate for built-in GUI plugins** | C removes terminal from renderer built-ins |
| Shell prompt mode | add-menu item `composer/editor/editor.tsx:471-484,1059-1061`; commands `composer/model.ts:617-637` | none | C removes menu item and `prompt.mode.*` commands |
| Review / programmer diff panel | static registration `gui-plugins/src/renderer.ts:12-13,45`; panel contribution `review/renderer.tsx:180-204` | no built-in gate | C removes review built-in. Tool/file-change visualization in the transcript is not removed |
| Git/worktree selector | visibility resolution `new-session/workspace/controller.ts:42-44,132-137`; UI trigger `new-session/view.tsx:209-218,308-343`; branch API `:284-287` | **yes indirectly**: no Git project/VCS data means no trigger | A mediated fixed non-Git canonical project + empty `vcs` catalog (`{branch:{}}` per patch review); no extra patch |
| Worktree management/settings | `settings/workspaces/workspaces.tsx`; nav evidence `settings/shell.tsx:49,336-342` | none | C hides Workspaces/Projects settings and project routes |
| IDE-style file tree | file plugin browser/tree `gui-plugins/src/file/renderer.tsx:497-583`; tree provision `:661-674`; browser imports `file/browser.tsx:34,276` | no independent tree gate | B CSS collapse for annotated tree containers; **residual risk**: selectors are provisional because stock tree markup has no single stable public hide hook |
| Code editor panels | file viewer/editor surface in `gui-plugins/src/file/browser.tsx` and `file/view.tsx` | no product split between editor and preview | B/C partial: file preview preserved; editing affordances need runtime QA and, if visible, a follow-up micro-patch |
| Developer debug/diagnostics | debug built-in registration `gui-plugins/src/renderer.ts:6-7,42` | dev channel removes components lab (`shell/routes/routes.tsx:30-35`) but not debug plugin | C removes debug built-in; production build also has no `/components` route |
| Server pairing / SSH / WSL / updater | registrations in `gui-plugins/src/renderer.ts` lines for pairing/updater/ssh/wsl; WSL OS gate only `wsl/index.ts:5-7` | OS gate only, no corporate gate | C removes these built-in window entries |
| Arbitrary workspaces/projects | workspace selection dialog `workspaces/selection/dialog.tsx`; project pages above | single-project patch constrains embedded project state but arbitrary catalog UI remains stock | A canonical location projection/rejecting mediator + 0004 single embedded project; C hides management pages |
| Sharing | config schema `packages/schema/src/config.ts:42` (`share: manual/auto/disabled`) | **yes, server behavior** | A `share:"disabled"`; no share UI patch needed in this inventory pass |
| External plugin loading | config schema `packages/schema/src/config.ts:110-112`, plugin entry schema `config/plugin.ts` | **yes for server plugins** | A `plugins: []`; built-ins need C because `gui-plugins/src/renderer.ts` statically composes them |

## Preserve inventory — confirmed stock surfaces

| Required surface | Stock evidence |
|---|---|
| Dialogue history/list, archive-aware search | session list/sidebar `shell/titlebar/recent-sessions.tsx:90-116`; search loader including archived matches `shell/commands/session-search.tsx:34-63` |
| New dialogue | route `/new-session` in `shell/routes/routes.tsx:77`; draft implementation `new-session/view.tsx:91-130` |
| Command/session search | hidden palette command registered in `shell/shell.tsx:172-199`; `DialogSessionSearch` above |
| Pin/hide/rename primitives | pins persistence/actions `recent-sessions.tsx:35-52`; tab rename machines `shell/titlebar/tab-rename-machine.ts` |
| Streaming/timeline | timeline renderer `packages/session-ui/src/timeline/session-timeline.tsx`; row renderer `session-timeline-row.tsx:103` |
| Markdown and tables | composer imports markdown context `composer/editor/editor.tsx:33`; session markdown context `packages/session-ui/src/context/markdown` |
| Attachments | composer attachment rendering `composer/editor/editor.tsx:32-42,285-294,813-944`; open/download logic `session/composer/region.tsx:113-144` |
| Plan/todo display | `SessionTodoPill` and `sessionTodos` imports `session/composer/region.tsx:45-46`; experimental config read `:499-509`; stock `experimental.todo` schema `packages/schema/src/config/flag.ts:10-12` |
| Task/tool progress and subagents | activity derivation `session/composer/region.tsx:464-493`; `SubagentBar` import `:51` |
| Intermediate tool visualization/errors | timeline row imports `SessionError` and outcome states `session-timeline-row.tsx:59,93,156` |
| Created documents/file preview | file plugin preview tabs `gui-plugins/src/file/renderer.tsx:467-495,542-583`; Office viewer `microsoft-office/renderer.tsx:18` |
| Copy | timeline copy logic `session-timeline-row.tsx:320-335`; clipboard helper `packages/session-ui/src/copy.ts` |
| Regenerate/fork/undo | timeline actions wiring `session/composer/region.tsx:244-249,415-421`; commands `session/commands/use-session-commands.tsx:60-98` |
| Cancel/stop | prompt stop command `composer/model.ts:638-650`; inbox cancellation `session/composer/region.tsx:300-305` |
| Confirmation/error handling | provider removal is only one example `settings/providers/providers.tsx:303-327`; global `ErrorBoundary` `app.tsx:82-97`; timeline `SessionError` above |

## Files in this overlay

- `upstream-patches/v2.4.2/0001..0004`: reviewed embedded-runtime compatibility patches, byte-identical to their legacy counterparts except renumbering 0005→0004.
- `upstream-patches/v2.4.2/0005-employee-lockdown-ui.patch`: adds `runtime/employee-lockdown.ts`; gates composer/provider/model/shell commands; removes terminal/review/debug/pairing/updater/ssh/wsl window built-ins; hides and redirects dangerous settings sections; suppresses their settings-search entries.
- `upstream-package/v2.4.2/packages/app/hub.html`: HUB Assistant title/icon, theme preload, CSS overlay.
- `upstream-package/v2.4.2/packages/app/src/hub-entry.tsx`: sets `__HUB_ASSISTANT_EMPLOYEE__`, uses one HUB server (`hubServer` query parameter or current origin), no service worker/mock/diagnostics.
- `upstream-package/v2.4.2/packages/app/public/oc-theme-preload.js`: reused opaque-origin-safe theme preload concept.
- `upstream-package/v2.4.2/packages/app/public/hub-assistant.css`: visual hides and branding hooks.
- `upstream-package/v2.4.2/packages/app/public/hub-assistant.svg`: placeholder logo.
- `config/opencode.employee.example.json`: declarative lockdown template (`plugins:[]`, `skills:[]`, hidden agents, disabled share/update/automations, sole `hub/auto` model, `experimental.todo:true`).
- `artifact-manifest.json`, `build-hub-assistant-gui.ps1`: LF-sensitive byte hashes and a throwaway-worktree build skeleton mirroring the legacy conventions.

## Static validation performed

```text
0001-use-platform-storage-on-web.patch       git apply --check exit 0
0002-tolerate-opaque-origin-storage.patch    git apply --check exit 0
0003-tolerate-opaque-origin-web-locks.patch  git apply --check exit 0
0004-use-single-embedded-project.patch       git apply --check exit 0
0005-employee-lockdown-ui.patch              git apply --check exit 0
```

All checks ran read-only in `C:\Project\opencode-upstream` at `fc31a485317970bcf6be7b431a9830aaef875731`.

## Remaining runtime verification

1. Run `build-hub-assistant-gui.ps1 -PrepareOnly`, then a full Bun install/build; `git apply --check` does not prove TypeScript typechecking or bundling.
2. Verify the conditional TypeScript inference in Settings navigation and command arrays with `bun typecheck` / Vite build.
3. Open the built GUI in WebView2 and test: composer submit/stream/cancel/retry; attachments; session search/new/rename/pin/archive; todo plan; subagent/progress display; markdown/tables/images; document preview; copy/regenerate/error/question confirmations.
4. Confirm no access path remains to provider/API key/MCP/plugin/skills/server/worktree/terminal/review UI through keyboard, slash commands, deep links, command palette, direct URLs, or plugin-contributed menus.
5. Verify file tree/editor separation manually; the CSS tree selectors are intentionally conservative and may need one follow-up upstream micro-patch once the running DOM is inspected.
6. Verify light/dark themes, Windows scaling 100/125/150/200%, narrow/wide windows, long transcripts, and capture QA screenshots as required by `UI_UX_REQUIREMENTS.md`.
7. Server-side remains mandatory: broker projection/policy must deny credential/provider/integration/shell/fs APIs and supply only the canonical location/config. GUI hiding is not a security boundary.
