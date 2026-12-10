# Benchmark results — sanitized artifact policy

Raw benchmark wire captures (`*.jsonl` episode transcripts with request/response
bodies) are **not committed** to the repository. They are runtime evidence:
large, reproducible by re-running the harness, and potentially containing
unfiltered corporate data echoes from tool results.

## What was removed (release review MINOR-1, 2026-12-10)

516 raw capture files from the V0/V1 instrument program (2026-12-05…2026-12-09),
including the `_quarantine_balance402/` set whose runs were invalidated by
upstream balance exhaustion mid-episode. Aggregate outcomes of those runs are
recorded in sanitized form in:

- `documentation/hub-assistant/HUB_ASSISTANT_INTELLIGENCE_EVIDENCE_LEDGER.md` —
  per-phase before/after results, failure attribution and cost economics;
- `documentation/hub-assistant/FINAL_INTELLIGENCE_REPORT.md` — the release-gate
  final comparison.

## Where new captures go

The harness writes new captures here by default (`runner.py --capture`).
The directory contents (except this README) are gitignored. Keep raw captures
in a local evidence directory outside the repository when they need to be
retained; commit only sanitized aggregates that omit message bodies, tool
payloads and any user-identifying fields.
