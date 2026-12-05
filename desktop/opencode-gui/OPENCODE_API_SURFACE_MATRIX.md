# OPENCODE_API_SURFACE_MATRIX.md — OpenCode upstream v2.4.2 API surface audit

Target: pinned upstream v2.4.2 / commit `fc31a485317970bcf6be7b431a9830aaef875731`.
Research date: 2026-11-30. This is a condensed preservation of the full audit draft;
the complete evidence-cited version is in session history archive
(`history_6559ad25db7245dd.md` continuation thread).

## 1. Executive conclusions

The upstream HTTP API is **not safe to expose directly** as a multi-user or brokered GUI backend:

1. **Several ordinary authenticated GET endpoints disclose secrets verbatim.**
   - Worst offender: `GET /api/credential` returns stored plaintext OAuth access/refresh tokens and API keys (`server/src/handlers/credential.ts:78-87` copies `item.value` into list entries).
   - `GET /api/config` returns fully resolved provider configuration with no sanitization; `{env:...}`/`{file:...}` indirections are resolved in core.
   - `GET /api/provider`, `GET /api/model`, `GET /api/agent` can carry arbitrary provider `settings`/`headers`/`body` overlays, including secret-capable fields (`schema/src/agent.ts:22-44`, `schema/src/model.ts:59-76,130-158`). **There is no upstream concept of per-user identity or session ownership.** One shared server password + HMAC cookies; every authenticated client can read/mutate/interrupt/approve/delete/export/inject into every session. Ownership must be broker-enforced. **Multiple direct/indirect arbitrary-code-execution surfaces**: `POST /api/shell` (direct, bypasses session permissions), PTY families, `PUT /api/experimental/mcp/:server` (arbitrary command/env), `POST /api/experimental/automation` (unattended shell/JS), `POST /api/rpc/...` (arbitrary plugin dispatch), `POST /api/worktree` + `PATCH /api/project/:id` (stored setup-script execution), `POST /api/plugin/update` (supply chain). **`GET /api/event` is a total information frontier** — session, permission, form (incl. raw answers), PTY, job, MCP events; cannot be exposed unfiltered. **Debug/machine-link must not cross the trust boundary**: `POST /api/debug/heap-dump` explicitly captures credentials/prompts/file contents into a caller-chosen directory; machine-link WebSockets bypass the server password by design (SSH-like pairing model).

## 2. Key per-endpoint findings

| Endpoint | Category | Notes |
|---|---|---|
| `GET /api/credential` | **RED** | plaintext bulk secret exfiltration |
| `POST /api/credential/*` | **RED** | secret ingestion/mutation |
| `GET /api/config` | **RED** | resolved plaintext secrets |
| `PATCH /api/experimental/config` | **RED** | shell selection mutation |
| `GET /api/provider[/:id]` | **RED raw** | secret-capable overlays — needs sanitized projection |
| `GET /api/model[/default]` | **RED raw** | open-ended settings/headers/body — needs projection |
| `GET /api/agent[/:id]` | **RED raw** | request overlays + system instructions — needs projection |
| `POST /api/shell` | **RED** | direct execution bypassing session permissions |
| `POST /api/session/:id/shell` | **RED** | permission-mediated but still shell execution |
| `GET /api/shell` | ORANGE | command lines/cwd/pids disclosure |
| PTY + persistent-PTY families | **RED** create/connect; ORANGE list/meta | interactive terminal control; ticket auth bypasses password |
| `PUT /api/experimental/mcp/:server` | **RED** | arbitrary local command spawn / secret-bearing remote config |
| `POST /api/mcp/:server/connect` | **RED** | spawns configured server |
| `GET /api/mcp` | YELLOW | names/status only, no config |
| `POST /api/experimental/client-mcp/connect-token` + WS | **RED** | client-hosted tool injection bridge |
| `POST /api/experimental/automation` (create/PATCH/trigger) | **RED** | unattended shell/JS/prompt execution |
| `POST /api/rpc/:rpcID/:method` | **RED** | arbitrary plugin capability dispatch |
| `POST /api/debug/heap-dump` | **RED** | memory-secret capture + caller-chosen path |
| machine/pairing (`/api/machine/*`, `/api/pair`, `/auth/connect/:code`) | **RED**/operator-plane | password-exempt trust model |
| `POST /api/plugin/update` | **RED** | package-manager supply-chain mutation |
| `POST /api/plugin/check`, `GET /api/plugin/gui` | ORANGE | registry access / executable JS + plugin options |
| `PATCH /api/project/:projectID` | **RED** | stored indirect command execution |
| `POST /api/worktree` | **RED** | runs project setup scripts |
| `GET /api/worktree`, `POST /api/worktree/refresh` | YELLOW | metadata / rescans |
| `POST /api/experimental/fs/write` | **RED** | not confined to location — arbitrary fs write |
| `GET /api/fs/read|list|find` | ORANGE/YELLOW | in-location file content/metadata |
| `PATCH /api/session/:id` | **RED** | can alter session permission policy |
| `POST /api/session/:id/command` | **RED** | user-defined commands trigger powerful tool flows |
| `POST /api/session/:id/environment` | **RED** | env injection into future commands |
| `POST /api/session/:id/permission/:rid/reply` | **RED** | authorization gate control; `always` persists broad rules |
| `GET /api/session/:id/form/:formID` | **RED** | terminal state includes raw answers (10-min retention) |
| `POST .../form/:formID/reply` | **RED** | secret ingestion/human-decision control |
| `GET /api/session/:id/form`, `GET /api/form` | ORANGE | pending-form visibility |
| `GET /api/session/:id/permission` | ORANGE | pending permission request visibility |
| `POST /api/session/:id/permission` | ORANGE | probing/request creation |
| `GET /api/experimental/job` | ORANGE | shell command lines + cross-session IDs; needs owner-filtered projection stripping commands |
| `POST /api/experimental/job/:id/cancel` | ORANGE | interferes with running work |
| `GET /api/event` | **RED raw** | must be per-session filtered/redacted projection |
| `GET /api/session/:id/log` | **RED raw** | same |
| `GET /api/skill` + skill files | ORANGE | absolute paths + full prompt content |
| `GET /api/integration` | ORANGE | command arrays; no secret values (those are in credential API) |
| integration key/external/oauth-complete/command connect | **RED** | secret ingestion / command execution |
| `POST /api/session` / session CRUD/prompt/compact/revert/fork/move/inbox/interrupt/generate/background | ORANGE | ownership enforcement required; model spend/transcript mutation |
| `POST /api/session/:id/switch-model|switch-agent` | ORANGE | cost/capability/policy consequences |
| `POST /api/session/:id/view`, `.../wait`, `.../stats` | YELLOW | minor state/resource impact |
| `GET /api/info` | YELLOW | host/path metadata |
| `GET /api/location`, `GET /api/project` (list) | YELLOW/ORANGE | paths + command metadata |
| `POST /api/location/reload` | ORANGE | disruptive service reload |
| generate/voice/websearch families | ORANGE | provider cost/data egress |
| artifacts/media/blobs | ORANGE | ownership-filtered content serving |
| `GET /api/vcs*` reads | YELLOW | workspace-scoped state |

GREEN (safe after auth+scoping): only narrow metadata reads — vcs base/branch, fs unwatch, artifact providers. Almost nothing is unconditionally GREEN.

## 3. GUI bootstrap/session sync dependencies (why mediation is required, not denial)

- Bootstrap: `location.get` -> `project.list` -> global sync of sessions/providers/integrations/credentials/machines/artifacts/automation; SSE `/api/event` drives invalidation (`bootstrap.ts:40-95`, `connection.ts:76-110`).
- Session screen primes: session.get, session.list children, message.list, inbox, permission list, form list, job list (session-filtered), diff/revert/view/stats (`data.ts:1773-2412`).
- **A compatible broker needs per-session filtered projections for events, jobs, forms, permissions, messages, inbox, diffs — plain path-blocking breaks the GUI** (confirmed empirically: denying `/view`+`/form`+`/permission`+`/experimental/job` caused perpetual busy state, fixed in commit `e6a270c4`).

## 4. Priority mediated projections (required before production)

1. **Credential service — replace entirely**: expose only id/provider/label/method/active/status; never value/access/refresh/key; write-only ingestion. **Config/provider/model/agent — sanitized projections**: strip settings/headers/body/tls/keys; expose display names, capabilities, cost/context, enabled/default flags. **Shell/PTY/automation/MCP/RPC — block by default**; if shell becomes a feature, separate broker capability with ownership+confirmation, mapped only to session-mediated shell, never `POST /api/shell`. **Events — per-session filtered broker**: drop machine/config/credential/plugin/debug events; redact commands, form answers, permission resources, tool IO, off-workspace paths. **Forms/permissions — ownership + answer protection**: scope to owner; never expose settled answers; interactive audited replies; broker-review `always`. **Jobs — mandatory owned-session filter**: strip shell command lines. **Integrations/skills — redacted projections**: no command arrays, no absolute paths, no full skill content. **Debug/machine/pairing — operator plane only**, never user GUI.

## 5. Reconciliation with current integration state (commit e6a270c4)

- The lifecycle-mediating endpoints added in `e6a270c4` (`GET` permission/form, `POST /view`, `GET /api/form`, `GET /api/experimental/job`) are acceptable **in the current dev topology**: single-user desktop, per-user isolated runtime in AppContainer, shell execution denied (so no shell-command disclosure in jobs). Cross-session visibility is limited to the user's own sessions.
- **Before production** the same endpoints need: broker-enforced session ownership (not yet implemented — the runtime has no user concept) and job response projection stripping command lines.
- `GET /api/agent|model|provider` currently pass raw — safe today only because the dev shim config contains no secrets. **Blocker for production**: implement sanitized projections before any real provider credentials exist in runtime config.
- `GET /api/config` correctly remains denied; the mediation target is a sanitized projection (replaces patch 0010's workaround).

## 6. Residual verification work

- Not every GUI call site is line-cited; usage families confirmed by grep.
- Plugin RPC internals are open-ended by design (that openness is the issue).
- Skill-file confinement not traversal-proven.
- Artifact provider network effects depend on configuration.
