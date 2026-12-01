# read_pages adapter — design for integration with Hub.AgentIsolation

Status: DESIGN ONLY — not implemented, no production wiring. Requires review before coding.

## Existing contracts (verified in `desktop/Hub.AgentIsolation`)

- `IsolatedProcessLaunchOptions` + `IsolatedProcess`: broker launches sandboxed child processes.
- `AgentIsolationLimits`: `ActiveProcessLimit`, `ProcessMemoryLimitBytes`, `JobMemoryLimitBytes`,
  per-process/job user-time limits — worker fit must be validated against these.
- `OpenCodePipeBroker*`: named-pipe JSON-RPC-ish protocol between host and isolated child.
- No `read_pages` or document-reading contract exists anywhere in the codebase (verified by
  exhaustive search) — this adapter is greenfield within existing broker patterns, NOT a second
  MCP or parallel authorization system.

## Proposed contract

Tool name: `read_pages` (agent-visible, mediated by the existing tool broker authorization).

Request (host -> worker, one invocation per document or bounded batch):
```
hub-documents-worker --pdf <path> --models <dir> --out <jsonl> [--dpi N] [--maxpages N]
```
The worker protocol is deliberately single-invocation: each document gets a fresh process,
which fits Job Object lifecycle (process exit = resource reclaim guaranteed by OS).

Response: JSONL, one object per page: page number, method (native/ocr/mixed/skipped-*),
text (untrusted data), lines with PDF-space coordinates, table grid if detected, warnings,
timings. Exit codes: 0 ok, 2 bad args, 3 input limits exceeded, 4 processing failure.

## Isolation profile

- Launch: `IsolatedProcess` with `AgentIsolationLimits` — memory limit JobMemoryLimitBytes
  should be set after measurement; current evidence: sustained floor ~290 MB, peaks 713 MB
  on orientation-probing pages (see SESSION_STATE). Recommend initial limit 1 GB with
  sequential mode; re-measure before tightening.
- Network: none required — worker is fully offline; AppContainer network isolation applies.
- Filesystem: read access to the target document and model directory only; write to its own
  temp/output paths.
- Document text is untrusted data: it is serialized into JSONL and returned to the agent as
  data. The host must never evaluate it as instructions (prompt-injection guard is the
  host-side broker's responsibility, unchanged from existing policy).

## Backward compatibility

No existing contract is modified: `read_pages` is additive. Documents that the pipeline
cannot process return structured errors (exit 3/4 + stderr), never partial silent output.
Pages skipped for resource reasons carry method `skipped-pixel-limit` etc. with warnings —
the agent sees coverage explicitly rather than silent gaps.

## Open questions before implementation

1. Broker channel: reuse OpenCodePipeBroker JSON-RPC vs plain stdout — decide with the
   integration owner; worker already supports both (stdout JSONL today).
2. Batch vs per-page processes: per-document invocation amortizes model load (~1-2 s cold
   start); per-page maximizes isolation granularity. Evidence needed: cold start measurement.
3. Memory limit final value — depends on peak-spike mitigation work.
4. Model deployment path: models (13 MB total per MANIFEST.json) must ship with the worker
   or be provisioned read-only; hashes verified against MANIFEST.json at startup.
