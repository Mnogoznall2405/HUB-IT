# Whole-chat performance campaign

This is a disposable single-host Windows/PostgreSQL 16 lab. Do not point it at a service or database. `group_ab.py` creates its own loopback cluster, requires durable commits, copies backend sources and starts only fixture children. `lab_python.py` denies external services, dotenv and ODBC. No production schema or configuration changes are needed for these experiments.

## Variants

- `base`: unmodified Python snapshot and frozen Rust acceptance binary.
- `fast`: copied Python plus `fast-python.patch`; Rust batches mention and state inserts and joins post-lock access reads, but still holds the conversation `FOR UPDATE` lock during delivery. This is a control, not the recommended combination for simultaneous reads and writes.
- `lane`: adds `lane-python.patch` and `CHAT_RUST_LAB_DELIVERY_LANE=1`. Both workers serialize *delivery* with the same transaction advisory lock. The conversation row uses `FOR KEY SHARE`; sequence writes need not wait for push/state work. The lock is transaction-scoped; ID hash collisions can serialize unrelated rooms, not mix their data. PostgreSQL commit, per-room ordering, send admission timeout, membership checks and outbox retries stay in place.
- `hybrid` with `fast`/`lane`: all public HTTP/WS is Python. A Rust worker competes for durable delivery jobs; the Python dispatcher still runs for other event families. Do not assume all jobs ran on Rust. Controlled handoffs with an inactive writer separately establish that each worker can process the other's durable jobs.
- `bridge`: opt-in Rust group-text writer and Python PostgreSQL relay consumer. The composed benchmark sends through Rust and receives through Python. Distinct from routing whole sessions arbitrarily between two backends. See results for actual coverage and limitations.

## Reproduction

Use the existing offline Rust/MSVC toolchain. Under the experiment's Cargo workspace build `cargo build --release --locked --offline -p chatd-server --bin chatd-server`. The historical binaries live under `.codex_tmp/{chat-rust-accept-target,chat-rust-fast-target,chat-rust-lane-target,chat-rust-bridge-target}/release`; evidence includes their SHA-256. Later code has opt-in gates: building today's source without flags is not a byte-for-byte reproduction of the original baseline. Do not overwrite earlier artifacts.

From the repository root:

```powershell
python -I -B chat-rust-experiment/paired_fast.py
python -I -B chat-rust-experiment/fast_matrix.py read lane python --repeat 2
python -I -B chat-rust-experiment/fast_matrix.py write lane rust --repeat 2
python -I -B chat-rust-experiment/fast_matrix.py live lane rust --repeat 2
python -I -B chat-rust-experiment/fast_matrix.py steady fast python --repeat 2
python -I -B chat-rust-experiment/fast_matrix.py ws lane rust --repeat 1
python -I -B chat-rust-experiment/fast_matrix.py contract lane hybrid --repeat 1
python -I -B chat-rust-experiment/fast_matrix.py multi lane hybrid --repeat 1
python -I -B chat-rust-experiment/fast_matrix.py multi bridge hybrid --repeat 1
python -I -B chat-rust-experiment/fast_matrix.py relay-access bridge hybrid --repeat 1
python -I -B chat-rust-experiment/fast_matrix.py live bridge hybrid --repeat 2
python -I -B chat-rust-experiment/fast_matrix.py recovery lane python --repeat 1
python -I -B chat-rust-experiment/fast_matrix.py replay lane python --repeat 1
python -I -B chat-rust-experiment/fast_matrix.py legacy fast python --repeat 1
python -I -B chat-rust-experiment/fast_matrix.py survey fast python --repeat 1
python -I -B chat-rust-experiment/fast_matrix.py profile lane rust --repeat 1
python -I -B chat-rust-experiment/fast_matrix.py plans base python --repeat 1
python -I -B chat-rust-experiment/acceptance_python_gate.py --fast
python -I -B chat-rust-experiment/summarize_fast.py
```

`outage` stops and restarts **only the just-created fixture PostgreSQL**. `native-all` uses Cargo's previously saved `test-binaries.json` for that target; native integration tests are run with the fixture URL set, not silently skipped. The Python reference gate runs on copied sources with external access denied. A failed correctness gate is not a passing performance run. Expected negative controls (`multi lane`, undrained `legacy`) also exit nonzero.

## What the numbers mean

- `paired_fast.py`: same cluster and identities, fresh processes/rooms, forward and reverse arm order. Separate timestamps for HTTP ACK and receipt at the last WebSocket. All latency percentiles use nearest rank on individual samples, never averages of p95s.
- Live baseline: 4 concurrent authors, fixed **5 total messages/s**, 50 or 200 connected receivers and four authors, 8 warmup messages, 32 measured messages/round. Each socket is compared with committed IDs, bodies and sequence, not HTTP launch order. All push row contents and recipient sets (including the other three authors) are checked. Reject rounds that miss the offered schedule or have bad receipts. `steady` is a separate **30-second** offered-load test at 20/s, 600 timed messages/round; it is not a long soak.
- Bursts: 32 or 200 concurrent authors with a synchronized start; each sends once. Same member cardinality for one vs many rooms; no sender retries during admission. Check stored payloads, exact ACK IDs, contiguous sequences, one durable intent and exact push destinations. Once jobs settle, independently recompute **every member's** cursor, unread and mention count from history. Do not compare accepted-only latencies for a rejecting arm to another arm that accepted everything.
- Reads: 300 conversations, 20 folders, one 5,000-message history. For each route: 3 warmup + 30 measured requests, same viewer. The cold cursor reads a middle page, not a cached latest page. Mixed hydration includes an actual receipt on the viewer's own message. Sidebar and unread may use existing application caches.
- Surface survey: enumerates mounted routes and probes eligible GETs on a small functional fixture. Successful response/timing is not behavioral parity. Denials, disabled integrations, missing asset fixtures and non-GET routes are listed, not counted as functional successes. Functional HTTP/WS, upload/complete/byte-for-byte download and entitlement checks are separate.
- SQL counts come from `pg_stat_statements`; totals are summed statement execution time, **not** lock duration or end-to-end latency. PostgreSQL wait events are sampled only in the diagnostic run, not the principal timings. Query plans include actual buffers and row counts on the fixture, not production estimates. No proposed migration, global parameter tuning, larger write timeout, new index, or disabled constraint.
- Recovery: process kill after ACK, reconnect with history and fresh live events, stale-claim recovery and duplicate resend. An additional forced pending-job handoff verifies exact push title, content, membership, mutes, mentions and opt-outs. The legacy rollback control stops ingress; the positive arm drains candidate jobs and verifies push rows before starting stock Python.
- `freeze_fast.py` copies only workload outputs by explicit fixture name, verifies shutdown, and refuses to replace a different result. No fixture DB, credentials, environment or server logs are published. The manifest and compressed raw timestamp files permit independent verification.
