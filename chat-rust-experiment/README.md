# Single-node group delivery experiment

Current main Python results: [delayed delivery, two nodes and two tabs](MAIN_RESULTS.md).
Hybrid decision and evidence: [isolated performance comparisons](ROUTE_RESULTS.md#final-checks).
The main Python backend includes the shared membership overview and monotonic sender cursor.
Rust routing, transactional group references and the paired control remain **test-fixture patches**, not a runtime switch.

Latest: [public Python API routing, mixed HTTP/WS ordering, rollback and Python-only controls](ROUTE_RESULTS.md), [cross-process delivery including sidebar, badges and worker failover](BADGE_RESULTS.md), [whole-chat before/after results and migration decision](FAST_RESULTS.md), [method and reproduction](FAST_METHOD.md), [raw paired run](fast-evidence/paired.json).

This is a working copy of `../recovered-chat-rust-v2`, not a production backend. The frozen originals and recovery hashes stay in that directory. The server executable is for a loopback test database only.

## What is measured

One authenticated sender POSTs a 64-byte plain-text body to a new group. Eight different authenticated users subscribe over eight TCP WebSockets. One client clock measures time from immediately before the POST to the HTTP response and, separately, to the last client receiving `chat.message.created`. This is network receipt, **not rendering in the UI**. The driver checks the authenticated subscribe acknowledgement, message ID, body, sequence and arrival order on every socket. It retries the last accepted send with the same client ID outside the timed interval, checks for additional events over 750 ms, and verifies the full sequence and one durable delivery intent per message in PostgreSQL.

Predeclared workload: one application process, one machine, 5 messages/sec, 5 warmups + 50 measured sends per round, six rounds in Python/Rust, Rust/Python, Python/Rust order. Every round starts a fresh application process and uses a distinct empty room in the same seeded database. A round is invalid if arrival order/content differs, HTTP/WS/DB checks fail, or the driver is over 50 ms behind schedule after warmup. Percentiles use nearest rank. CPU time is for the application process only, not PostgreSQL or clients; RSS is Windows working set sampled after delivery, not peak allocation. At this volume p99 is only indicative.

The driver schedules each measured POST on the same fixed timeline regardless of whether the previous response or recipient event has arrived. An earlier closed-loop pilot was rejected when waiting for the previous delivery made the driver itself 58.8 ms late; its timings are excluded.

Python uses the repository's actual chat HTTP/WS router, credentials/session checks, service, local realtime transport and PostgreSQL writes. Rust uses its recovered Axum/Tokio implementations. Both use single-node fanout, signed test access tokens, durable commits, app-level post-send processing and no periodic outbox worker, external push service, or cross-node relay. The Python legacy ordinary HUB notification writer is disabled for the narrow comparison. The implementations are **not** feature-equivalent: secondary metadata, SQL, process initialization, caches and libraries can have different costs. Do not interpret a difference as the effect of language alone.

## Reproduce on this host

1. Build `chat-rust` with Cargo/MSVC in release mode, with `CARGO_TARGET_DIR` set to the absolute path of `../.codex_tmp/chat-rust-experiment-target`; target `-p chatd-server --bin chatd-server`. This does not start any service.
2. From the repo root run `python -I -B chat-rust-experiment/group_ab.py`. Use `--smoke python` or `--smoke rust` for correctness only; two timed sends are not a performance sample.
3. The driver prints its unique lab directory under `.codex_tmp`. `results.json` contains only validated rounds, with individual timestamps expressed as durations. A nonzero exit or fewer than six completed rounds is **not** a successful A/B.

The driver does not accept a DB URL or a running application. It creates a disposable SCRAM PostgreSQL 16 cluster on a high loopback port, checks its data directory, `fsync` and `synchronous_commit`, upgrades an empty database via Alembic, and stops the cluster it started. A fresh migration is missing the nullable `app.users.avatar_url` column required by both implementations; the lab adds the ORM-defined column to its own fixture only. No production schema changes are implied. Copied Python sources run without the project's `.env` or data, with synthetic sessions and no SQL Server access. Lab directories are retained for diagnosis.

This workload does not measure saturation, thousands of idle clients, mobile reconnect, failover, push notifications, UI rendering, or production traffic. A faster result here does not establish migration readiness.

Follow-up: [four senders with 50 and 200 recipients](SCALE_RESULTS.md), [method](SCALE_METHOD.md) and [machine-readable results](scale-evidence/summary.json).

Latest: [200 recipients with matched persisted push jobs](PUSH_RESULTS.md), [method and reproduction](PUSH_METHOD.md), [raw-data summary](push-evidence/summary.json). This uses a separate binary/target and checks the actual Python viewer permission baseline.

**Whole-chat decision:** [functional acceptance, writer bursts, crash/rollback and DB outage results](ACCEPTANCE_RESULTS.md), [test plan](ACCEPTANCE.md), [machine-readable evidence](acceptance-evidence/summary.json).
