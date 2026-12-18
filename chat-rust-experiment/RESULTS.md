# Group delivery: measured results (2026-12-11)

For the subsequent whole-chat comparison, database fixes and rollback results, see [FAST_RESULTS.md](FAST_RESULTS.md). This file preserves the original eight-recipient experiment.

The reconstructed Rust server won this single-node text-send scenario in all three pairs. The absolute difference in pooled p95 time to the last of eight peers was **16.1 ms**. This is a reason to test the prototype at larger fanout, not to replace the production backend.

| Metric | Python | Rust |
| --- | ---: | ---: |
| HTTP ACK p50 / p95 / p99, ms | 11.90 / 22.92 / 89.68 | 6.21 / 7.71 / 9.94 |
| Last peer p50 / p95 / p99, ms | 12.56 / 23.64 / 94.83 | 6.02 / 7.55 / 9.82 |
| Server working set p50, MiB | 211.4 | 14.2 |
| Median of run-level server CPU ms/send | 58.1 | 8.8 |
| Timed sends / expected and verified recipient events | 150 / 1,200 | 150 / 1,200 |

Pooled nearest-rank percentiles exclude warmup and retry. At 150 sends per arm p99 is particularly sensitive to individual stalls. Peer receipt can precede HTTP ACK: the client observes two independent network paths. This is not a negative latency, nor proof of UI paint time. CPU and memory exclude PostgreSQL and clients; Python imports more product functionality than this Rust slice implements.

| Round | Engine | ACK p95 (ms) | Last-peer p95 (ms) |
| --- | --- | ---: | ---: |
| 1 | Python | 20.82 | 21.92 |
| 2 | Rust | 8.15 | 7.66 |
| 3 | Rust | 7.65 | 7.55 |
| 4 | Python | 15.25 | 15.82 |
| 5 | Python | 31.98 | 32.88 |
| 6 | Rust | 7.33 | 6.99 |

All rounds passed the 50 ms scheduling gate (maximum lateness 15.9 ms for Python, 10.8 ms for Rust). Including warmup, each arm verified 165 distinct committed messages, one matching delivery intent per message, and 1,320 recipient events with matching IDs, content and sequence. The replay in each round returned the same message ID without an extra row or delivery during the observation window. The disposable DB was stopped. The earlier closed-loop pilot did not finish; its results are not pooled here.

## Evidence and scope

- `results.json`: frozen raw observations from the completed run, SHA-256 `2730e8a8b6c1199903a652834052a500b7971db73d7e935b20255a542072e81e`. Method and reproduction instructions: `README.md`.
- Windows Server 2022, PostgreSQL 16.6 with fsync and synchronous commit enabled; Python 3.12.10, FastAPI 0.129.0, SQLAlchemy 2.0.48, psycopg 3.3.8, Uvicorn 0.54.0. The repository's working copy, not a clean checkout, was the source (HEAD `fbf007217b6cb7fa1dd5dd794c3a815c65894e60`). Fingerprint of the 656 copied backend `.py`, `.sql`, `.ini` files: `73797af5be3dceb996b93b851f31079641643e0740a9f6118a033ec833aeb56c` (sorted relative path, NUL, binary SHA-256).
- Rust offline release build SHA-256 `9e95da8c63081dfd8c555a2ddc9cee5920002190b88df3bc6587e22c195ee377`. The working copy contains reconstructed core, metrics, test-only entrypoint, and compatibility changes in auth, realtime fanout and post-commit scheduling. It is not the historical binary. The realtime library suite passed 25 tests; the full archive's test suite and production feature parity are not certified.
- This compares two application paths end to end, not languages or isolated WebSocket performance. No evidence yet of saturation throughput, multi-node parity, actual production latency, or how much a fanout-only replacement would save. The next discriminating test is larger groups and multiple concurrent senders with separate DB, serialization and fanout timings; include an optimized Python baseline before proposing a cutover.
