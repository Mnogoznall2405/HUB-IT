# HUB Assistant Intelligence Improvement Program

Status: active. Owner directive 2026-12-08. This document is the program spine; evidence lives in HUB_ASSISTANT_INTELLIGENCE_EVIDENCE_LEDGER.md.

## Objective

Turn the assistant from a generic chatbot with tools into a corporate assistant that understands the employee and their work context, independently completes complex multi-step tasks, uses the right tools, and verifies result quality. Primary metric: **Task Success Rate on an independent holdout of realistic corporate tasks**.

## Hard constraints (binding)

- OpenCode remains the agent runtime. No rewritten agent loop, no second orchestrator, no parallel tool system outside MCP.
- Use native extension points: skills, plugin hooks, instructions, sessions, todo, compaction. Minimize upstream patches.
- No weakening of AppContainer, RBAC, approval gates, broker isolation, egress policy.
- No new database without proven need — existing PostgreSQL first. No dedicated vector DB / knowledge graph without measured necessity.
- No unjustified growth of memory, tokens, or LLM request counts.
- Merge and production deploy require separate owner permission. Small independent PRs. Do not mix with other in-flight programs.

## Program phases

| Phase | Content | Status |
|---|---|---|
| 0a | Architecture audit — map actual request→context→tools→verification chain at main HEAD | in progress |
| 0b | Independent research (5 researchers, 10 directions) | launched 2026-12-08 |
| 0c | Reproducible baseline benchmark V0 (dev + holdout) | not started |
| 1..8 | Controlled experiments V1..V8, sequential, evidence-gated | not started |

## Experiment ladder (owner-specified)

- V0 — current assistant (baseline)
- V1 — improved system instructions
- V2 — improved MCP tool descriptions/schemas
- V3 — improved corporate skills
- V4 — dynamic work context
- V5 — personal memory + retrieval
- V6 — planning + error recovery
- V7 — result verification
- V8 — combination of only proven-effective changes

Each variant: same benchmark, compared to predecessor and V0, regressions recorded, holdout check, abandonment if no durable improvement. Research may falsify a variant's usefulness — record and move on.

## Key audit findings so far (baseline V0 architecture)

Source: `desktop/Hub.Desktop/OpenCode/OpenCodeAssistantRuntime.cs` at fcaa2990e — the compiled opencode configuration.

1. **System prompt is a single hardcoded ~500-char C# string** covering only docs-tool mechanics (input/, output/, validate, no absolute paths). No corporate identity, no employee context, no behavioral or verification discipline, no tool-selection guidance.
2. **Skills ship in runtime but are policy-denied**: `artifacts/runtime/skills/hub-*.md` — 10 corporate skills (excel, word, pdf, templates, correspondence, review, decks, web-research, office-documents, formatting) exist in the kit, yet compiled config carries `skill.use deny *`. Either dead payload or semantics need verification against upstream policy engine (researcher R1 assigned).
3. **Zero user context**: nothing about the employee (name, role, department) reaches the model, although server-side profile/RBAC data exists.
4. **No memory across sessions**: workspace and database are ephemeral per session.
5. **plan agent has no prompt** — planning-capable agent registered but unconfigured; unknown whether reachable in practice.
6. **MCP surface**: hub (remote corporate, 67 pure-read tools of 100 registered; actions via separate confirm flow) + docs (local document MCP). All schemas presumed eagerly loaded — cost per request unverified.
7. Permissions: shell/edit denied, webfetch/websearch ask-or-deny, subagents/questions allowed. Egress exact-URI with broker-injected grant — solid, must not weaken.

## Existing assets to build on (verified)

- `WEB-itinvent/backend/assistant_gateway/MCP_TOOL_CATALOG.md` — 100-tool catalog with effect classes, RBAC, tests; documents duplicates and known gaps.
- `MCP_SKILLS_KB_ARCHITECTURE.md` — KB-as-template-store design using existing FTS tools; no implementation yet.
- KB READ tools: `kb.categories.list`, `kb.articles.search`, `kb.articles.get` (FTS-indexed).
- Server-side assistant gateway: model aliases auto/fast/reasoning/vision, grant TTL machinery, web quota/audit (migration 0188), pg_trgm KB retrieval indexes (0186).
- Runtime `skills/` payload — 10 draft corporate skills (English, mixed quality, unverified against upstream skill semantics).

## Open audit questions

- Q1: exact semantics of `policies` vs `permissions` in opencode — does `skill.use deny` actually block the runtime skills, and how are file-based skills discovered/loaded in v2.4.5? (R1)
- Q2: how is the per-session workspace seeded — where do input/ attachments land, is there any instructions file injection path today?
- Q3: MCP schema sync cost — how many tokens of tool schemas go into every request today? (measure in baseline)
- Q4: token/cache behavior through the broker-mediated gateway — does prompt caching apply at provider side, and what breaks alignment?
- Q5: what user/profile data is already available server-side via existing READ tools vs what needs a new context channel?
