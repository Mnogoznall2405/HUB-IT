# HUB Assistant — Context Architecture (baseline audit at fcaa2990e)

Status: audit v1, static-analysis based. Empirical wire measurements land with the baseline harness. Date: 2026-12-08.

## 1. The decision chain as it exists today

```
user message (webui in desktop WebView2 / iframe GUI)
  → opencode agent loop (bundled upstream v2.4.5-line, pipe-shim mediation)
  → system prompt assembly  [WHAT THE MODEL SEES — §2]
  → tool schemas (MCP hub remote + docs local)  [§3]
  → model call via broker-mediated exact-URI egress → server LLM gateway → DeepSeek
  → tool calls: hub MCP POST /api/v1/assistant/mcp (grant-injected host-side) | docs MCP local Hub.AgentTools.exe
  → results re-injected into session; compaction per upstream rules
  → response rendered; output/ artifacts as download cards
```

Security scaffolding (must not weaken): exact-URI egress policy per endpoint, broker-injected grant (sandbox never holds credentials), shell/edit denied, subagents depth 1, MCP pinned to two servers, image normalization caps, vision gated per-alias server-side.

## 2. What the model actually sees — persistent layer

| Layer | Content today | Size class |
|---|---|---|
| Upstream opencode base prompt | stock coding-agent instructions (large, English, partially irrelevant to corporate assistant) | unverified — measure |
| Agent `build` prompt | one ~500-char C# string: docs tools usage, output/ naming, validate document, card rendering, no absolute paths | ~0.5k chars |
| Agent `plan` prompt | EMPTY | — |
| AGENTS.md-style workspace instructions | none seeded (workspace seeding mechanism unverified — audit Q2) | 0 |
| Employee/user context | NOTHING — no name, role, department, permissions | 0 |
| Runtime skills (10 hub-*.md) | present in payload but `skill.use` deny-all in compiled policy — presumably unreachable (verify semantics, audit Q1) | 0 effective |
| Memory | none — sessions ephemeral | 0 |

## 3. Tool surface

- **hub MCP (remote)**: 67 pure-read tools exposed of 100 registered; actions deliberately gated behind a confirm flow outside MCP v1. Catalog with RBAC documented in MCP_TOOL_CATALOG.md. Descriptions server-authored per tool — quality unassessed per-tool (V2 target). Presumed eager full-schema injection — token cost per request unmeasured (audit Q3; expected tens of thousands of tokens — measure).
- **docs MCP (local)**: document read/create/edit in workspace; OCR path exists (brokered); vision alias gated.
- **web**: exa websearch + webfetch — ask-or-deny per grant/profile; quota+audit server-side (migration 0188).
- eval_questions.json shows server-side tool-group routing expectations exist for a DIFFERENT (server ai_chat) path — clarify relationship: server ai_chat tools vs MCP-exposed subset are the same registry, exposure filtered (audit note).

## 4. Gaps ranked by expected impact (pre-research, audit judgment)

| # | Gap | Evidence | Expected impact |
|---|---|---|---|
| G1 | No user/employee context anywhere | config factory | high — wrong tone, no personalization, can't resolve "my/mine" |
| G2 | Minimal behavioral guidance — no verification discipline, no tool-selection heuristics, no corporate identity | build prompt content | high |
| G3 | Skills infrastructure shipped but denied | policies block | high if upstream supports progressive disclosure properly |
| G4 | No memory across sessions | session lifecycle | high for continuity tasks, medium otherwise |
| G5 | Stock upstream base prompt aimed at coding agent — mismatch noise, wasted tokens, wrong priors | bundle analysis | medium-high; hard to change without patching — research needed on instructions precedence |
| G6 | All tool schemas eager — cost/latency; possible selection confusion at 67 tools | presumed, measure first | medium |
| G7 | plan agent unconfigured | config | unknown — possibly unused upstream feature in our flow |
| G8 | No result-verification scaffolding beyond one sentence | build prompt | medium-high for document quality |

## 5. Context-cost unknowns to measure in baseline

- C1: total system+tools token count per first request (capture at gateway or provider usage)
- C2: cache behavior across turns through the brokered gateway (provider-side caching? alignment?)
- C3: compaction trigger points in real sessions; cost of re-reads after compaction
- C4: share of tool-schema tokens vs conversation tokens in typical tasks

## 6. Non-negotiable invariants for any redesign

1. Permission checks stay server-side per tool call; context never becomes authorization.
2. Employee context comes from trusted server data, minimized per need, PII-scoped as in directory.py patterns.
3. Skills/instructions must not be able to widen egress, grants, or policy.
4. Anything injected into context is measurable: token cost tracked per layer.
