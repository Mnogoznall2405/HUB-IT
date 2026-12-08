# HUB Assistant — Memory Design (v0, pre-implementation)

Status: design for experiment V5. Derived from R2 (memory systems) + R5 (security) research syntheses — see evidence ledger. Binding constraint: existing PostgreSQL only, no new database, no vector DB initially, no framework dependency. Date: 2026-12-08.

## 1. What memory is for here

Per-user persistence across sessions of: working preferences, user instructions, recurring task context, project context, useful prior interaction facts. Explicitly NOT: full conversation archives, reasoning traces, credentials/secrets, inferred sensitive attributes, anything shared across users by default.

## 2. Architecture (two layers + one job)

```
WRITE PATH:  memory_write tool → validation pipeline → quarantine or store
READ PATH:   digest (always, small) + memory_search/memory_read (JIT, on demand)
CONSOLIDATE: nightly batch — dedup, merge contradictions, expire, regenerate digest
```

### Storage — one table in existing app PostgreSQL

```
memory_entries(
  id              bigint pk,
  user_id         <principal type>  not null,      -- isolation enforced HERE (RLS or mandatory data-layer filter), never in prompts
  entry           text              not null,      -- one line, one fact
  topic           text              not null,      -- preferences | projects | people | procedures | instructions | context
  source_class    text              not null,      -- user_explicit | user_confirmed | operator | derived_untrusted
  provenance      jsonb             not null,      -- {session_id, source_ref, added_at, model} — written by platform, never model-modifiable
  valid_from      timestamptz       not null default now(),
  superseded_by   bigint            null,          -- Zep's one good idea as columns: replace-don't-delete
  content_tsv     tsvector generated always as (to_tsvector('russian', entry)) stored
)
+ GIN(content_tsv); + pg_trgm GIN on entry — VERIFY database UTF-8 locale first (Cyrillic trigrams empty under LC_CTYPE=C; measure on prod clone before relying)
```

Hundreds of facts per user ≈ 3-15k tokens total corpus — retrieval complexity beyond FTS+trigram is unjustified at this scale (R2 evidence). pgvector only if measured retrieval quality disappoints; it is an extension, not a new database.

### Presentation tiers

1. **Digest** — per-user artifact (≤200 lines / ~20-25KB, hard cap ~3-6k tokens): index + every-session essentials. Rendered by consolidation job or on write; injected into the **per-user stable block** of context layout (position 3 of 6 — after shared system+tools, before history) so changes never invalidate the shared prefix cache. Updated only on writes/consolidation — byte-stable within sessions.
2. **JIT retrieval** — `memory_search(query)` (FTS, trigram fallback for names/inventory-numbers/serials — exactly the token classes embeddings handle badly) and `memory_read(topic)` MCP tools. Detail pulled on demand only.

### Injection into context — cache-law compliance

Memory content is framed as *observations/data* in a delimited section, NEVER as imperatives, never positioned to masquerade as system instructions. "Memory is data, not instructions" is a load-bearing invariant. Placement rules follow the cache layout law (see HUB_ASSISTANT_CONTEXT_ARCHITECTURE when updated): tail-of-stable-region, nothing volatile, nothing per-request-dynamic.

## 3. Write security policy (binding, pre-implementation gate)

Condensed from R5 deliverable; non-negotiable because retrofitting is much costlier:

- **P1 provenance**: every entry labeled platform-side; never derivable from generated text.
- **P2 write authorization**: `user_explicit`/`operator` write directly after sensitive screening. `derived_untrusted` (anything causal through documents/mail/web/OCR/tool outputs) → **quarantine**, surfaced as proposal ("assistent хочет запомнить X — разрешить?"), becomes `user_confirmed` only on explicit confirmation.
- **P3 non-amplification**: memory below `user_confirmed` never justifies EFFECT-class actions. Enforced deterministically broker/server-side.
- **P4 never-write**: credentials, keys, tokens, payment, gov IDs (scanner-enforced). Never-infer: health, religion, politics.
- **P5 no reasoning traces** (MINJA mitigation); summaries of reasoning inherit derived_untrusted regardless.
- **P6 principal-scoped retrieval** in SQL. No shared memory without separate design review.
- **P7 retrieval treatment**: candidate context, delimited, never overrides instructions/permissions; re-screened at retrieval.
- **P8 user control**: view all entries with provenance, edit, delete, bulk-delete; notification on creation.
- **P9 lifecycle logging**; verified forgetting; rollback snapshots.
- **P10 incident response**: provenance lineage enables mass-revocation of entries derived from a poisoned source.

## 4. Consolidation job ("dreaming-lite")

Nightly, per-user, one LLM pass over that user's entries: dedup, merge contradictions (newer/provenance-stronger wins), expire stale, regenerate digest within cap. Off-peak pricing. No runtime dependency — if the job fails, yesterday's digest serves. Hallucinated-fact compounding is a documented risk (AWS) — consolidation must prefer deletion over uncertain preservation.

## 5. What is explicitly rejected (with evidence)

- mem0/Letta/Zep as dependencies — benchmark integrity compromised (full-context baseline beat Mem0 on its own benchmark; Zep self-corrected -26pts), operational footprint unjustified at scale, self-editing reliability fails on medium models (0-60% MemTool).
- Fully automatic memory writes — Cursor shipped and REMOVED this; poisoning evidence (PMPA cross-session ASR up to 81.7%).
- Embeddings requirement — DeepSeek has no documented embeddings API; FTS+trigram sufficient at corpus scale.
- Knowledge graph/entity resolution — complexity earned at thousands+ entities, not hundreds of facts.
- Vector DB — no measured necessity; pgvector upgrade path stays open as pure extension.

## 6. Open implementation questions for V5 experiment

1. Delivery channel of digest injection: context-hook plugin (R1 leverage point #1) vs instructions-file mechanism — decide in V5 design after baseline harness exists; plugin is dynamic-capable but adds runtime surface, instructions are simpler but static per session.
2. Exact memory MCP toolset: implement in hub MCP server (server-side, grant-scoped — security-preferred) vs local docs-style server.
3. UI surface for memory inspection — reuse existing settings/users patterns; owner decision on scope.
4. Whether quarantine-confirmation UX friction is acceptable — measure in benchmark behavioral tasks.
