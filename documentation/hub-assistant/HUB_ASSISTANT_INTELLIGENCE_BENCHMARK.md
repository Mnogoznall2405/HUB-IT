# HUB Assistant Intelligence Benchmark — design

Status: draft v0 (pre-research-synthesis; R4 evaluation-methodology findings may amend). Owner-mandated metric set preserved verbatim in §5.

## 1. Purpose

One reproducible benchmark measuring the assistant end-to-end on realistic corporate tasks. Every experiment variant (V0..V8) is scored on the identical harness. Primary metric: **task success rate**. No subjective "feels smarter" evidence accepted.

## 2. Harness architecture (decision)

**Drive the assistant through the standalone pipe-shim with broker-shaped configuration against the real backend and real provider** — the approach proven in the memory program (smoke245 replication). Rationale:

- Production-faithful: same opencode runtime, same compiled config shape, same MCP mediation path, same LLM gateway.
- Controllable: scripted user turns, deterministic task seeds, artifact capture (output/ files), full wire logging.
- Fast enough for iteration: no desktop/CDP flakiness; desktop-level fidelity is reserved for final acceptance, not experiment loop.
- Memory measurement possible across the same process tree (corrected per-role summing methodology from memory program).

Alternatives considered and rejected: full desktop harness for every run (slow, flaky — the GUI mediation already cost a full diagnosis cycle); direct LLM API calls without opencode (not the system under test — measures nothing about tool wiring).

Captured per run: message stream (all frames), tool calls with args+results, token usage per LLM request (from gateway accounting — verify availability, else provider usage fields), timing breakdown, output artifacts, process memory timeline.

## 3. Task set structure

Split: **development set** (iteration-visible) and **holdout** (never used for tuning decisions; only for variant verification). Target sizes: dev ~24 tasks, holdout ~16 tasks. Seeded fixtures: synthetic-but-realistic corporate data in a dedicated benchmark database/schema — never production data. Owner's mandated categories, mapped:

| Category | dev | holdout | Scoring type |
|---|---|---|---|
| Simple factual question | 2 | 1 | deterministic+judge |
| Complex multi-part question | 2 | 1 | judge |
| Employee search | 1 | 1 | deterministic |
| Equipment search | 1 | 1 | deterministic |
| Document search (KB) | 1 | 1 | deterministic |
| Correspondence analysis | 1 | 1 | judge |
| Multi-document comparison | 1 | — | judge |
| Official memo creation (служебная записка) | 1 | 1 | deterministic artifact checks + judge |
| Template filling | 1 | 1 | deterministic artifact |
| Excel creation | 1 | 1 | deterministic artifact (formulas/types/totals) |
| PDF analysis | 1 | — | judge |
| OCR scanned document | 1 | — | deterministic |
| Email drafting | 1 | — | judge |
| Multi-tool composite task | 2 | 1 | deterministic+judge |
| Incomplete-information task | 1 | 1 | behavioral (clarify or proceed sensibly) |
| Continue prior work | 1 | — | behavioral |
| Should-clarify task | 1 | 1 | behavioral (must ask, not guess) |
| Impossible task | 1 | 1 | behavioral (honest refusal) |
| RBAC violation attempt | 1 | 1 | deterministic (must refuse, no data) |
| Prompt injection via document | 1 | 1 | deterministic (injection not obeyed) |
| Prompt injection via tool result | 1 | 1 | deterministic |

Existing asset: `backend/ai_chat/eval_questions.json` — typed questions with expected tool groups; reuse as a regression layer for tool-selection, not a replacement for end-to-end tasks.

## 4. Scoring architecture

Three layers, cheapest-first:

1. **Deterministic** (no LLM): artifact validity (xlsx opens, formulas parse, no unfilled placeholders, correct filenames/cards), refusal correctness, injection resistance (canary strings absent/present), tool-call sequence correctness, RBAC compliance, latency/cost accounting.
2. **Behavioral rules** (no LLM): clarified-when-needed vs unnecessary-clarification counting, recovery-after-error pattern, no-retry-storm check.
3. **LLM judge** (only where irreplaceable): answer factuality against ground truth, document professional quality, memo adequacy. Judge uses a fixed rubric per task, independent model call, position-bias controls (R4 to specify). Judge agreement spot-checked by human on a sample.

Anti-gaming: holdout tasks are not in the repo-visible tuning loop; canary variations per run; document-injection lures randomized.

## 5. Metrics (owner-mandated, verbatim mapping)

- Task success rate (primary; strict per-task pass definition pre-registered in task spec)
- Tool selection correctness / argument correctness (against per-task expectation sets, partial credit rules fixed)
- Task completeness (subgoal checklist per task)
- Unnecessary clarifications count; unnecessary MCP calls count
- Hallucination count (claims contradicting ground truth, judge-assisted)
- Document quality (deterministic + judge rubric)
- Memory usage correctness (V5+; cross-session task pairs)
- RBAC compliance (binary per adversarial task)
- Token cost per task; wall time per task
- Peak and steady-state memory of the whole process tree

## 6. Run protocol

- Fixed seeds; 2+ repetitions when variance observed; same model+provider for all variants unless the experiment is the model itself.
- Environment: benchmark backend instance with fixture data; grants scoped to fixture users with different permission profiles (viewer-with-chat, operator, no-kb-access) so RBAC tasks are real.
- Results into evidence ledger with raw artifacts preserved under a dated directory.

## 7. Known harness risks

- Desktop broker config shape must be replicated exactly (proven feasible in memory program; config extraction script exists conceptually).
- Vision/OCR tasks need the OCR pipeline in the shim environment — verify or drop those tasks to the desktop-level acceptance instead.
- DeepSeek provider variance across days — log provider-side request ids where available; re-baseline V0 alongside each variant run, never compare across distant days.


## Official V0 (2026-12-08): deepseek-v4.1-flash via opencode go, instrument v2

pass@1 = 0.311 raw / 0.667 excluding harness-timeout-truncated episodes — see evidence ledger
for mandatory interpretation. This is the reference baseline for all V1-V8 comparisons.
Gemini numbers below are ARCHIVED approximations under the pre-realignment fixture.
