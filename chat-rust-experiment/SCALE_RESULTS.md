# 50 and 200 recipients, four concurrent senders (2026-12-11)

In every completed pair the Rust prototype had lower p95 time to the last subscribed client. The larger gap is worth investigating, but neither a language-only speedup nor a drop-in replacement is demonstrated.

| Recipients | Complete pairs | Timed sends per arm in pairs | HTTP ACK p95, Python / Rust | Last peer p95, Python / Rust | First-to-last receipt span p95, Python / Rust |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 50 | 3 | 192 | 54.71 / 27.36 ms | 88.20 / 27.25 ms | 27.81 / 5.86 ms |
| 200 | 2 | 128 | 327.85 / 75.55 ms | 448.42 / 73.37 ms | 290.39 / 36.16 ms |

Nearest-rank p95 pooled over the **same pairs**: rounds 1–6 at 50 and rounds 7–10 at 200. Round 11 (Python) failed on the 20th recipient handshake with HTTP 401; the failing branch was session activity/ownership validation. No sends were attempted in that round. Round 12 (Rust) succeeded; included in the evidence and all-completions summary, excluded from the paired 200 comparison. Including it gives Rust last-peer p95 **74.40 ms** rather than 73.37 ms. No retries or replacement rounds were used to hide the setup failure. Its root cause has not been established.

**Correctness.** Eleven timed rounds, 704 logical sends, 83,200 timed recipient receipts. All measured messages matched the committed ID, content and sequence on every socket. No missing or duplicate created events, out-of-order streams or disconnects in those rounds. All had one matching committed delivery-state intent per message and passed the four-sender idempotent replay test. In every measured burst all four HTTP requests overlapped; maximum absolute launch deviation was 18.3 ms.

**Resources.** Across completed rounds, median of each round's median server working set was 215.5 vs 22.2 MiB at 50 clients and 230.8 vs 46.3 MiB at 200 (Python vs Rust). Median app-process CPU ms per measured send was 66.4 vs 11.7 and 182.9 vs 28.3, respectively. At 200, the median summed PostgreSQL statement execution time per send was 15.9 vs 7.4 ms. SQL time is summed server work over the measured interval, not total time waiting for DB transactions and not a stage to subtract from p95.

**What differs.** This compares actual send paths with equal traffic, not equal feature sets. In Python round 10 the chat-write log recorded a 276.3 ms `INSERT INTO chat.chat_push_outbox` statement. The Python notification path enqueues push jobs even with no external push transport running; the recovered Rust send path persists a delivery-state intent but does not implement that push queue. A single slow statement cannot explain the whole gap. The first-to-last span includes the load driver dispatching sockets on the same machine; it is not an isolated serialization or fanout CPU benchmark. Before deciding what to migrate, compare with matching push obligations and investigate the 401 independently.

**Evidence.** `scale-evidence/round-01.json.gz` through `round-12.json.gz` preserve all outcomes; `scale-evidence/summary.json` contains all-completion pooled and per-round metrics and the 12 capture hashes. Recompute the all-completion summary without starting services: `python -I -B chat-rust-experiment/summarize_scale.py chat-rust-experiment/scale-evidence`. Setup, limits and observation windows: `SCALE_METHOD.md`. Test-cluster `pg_stat_statements` reported no evictions during the measured intervals. The lab PostgreSQL stopped; no existing backend, DB or production configuration was changed.

The binary and copied Python backend source fingerprint match the earlier eight-peer experiment: Rust SHA-256 `9e95da8c63081dfd8c555a2ddc9cee5920002190b88df3bc6587e22c195ee377`, 656-file Python backend fingerprint `73797af5be3dceb996b93b851f31079641643e0740a9f6118a033ec833aeb56c`. The raw eight-peer results have not been modified.
