# 200 recipients with push-outbox parity

The Rust group-text prototype still delivered to the last of 200 live sockets sooner in **all three pairs**, after both implementations produced the same intended push jobs. The pooled p95 difference was **261.58 ms**. The sender did **not** get a faster p95 acknowledgement.

| Metric (pooled unless noted) | Python | Rust |
| --- | ---: | ---: |
| HTTP ACK p50 / p95 / p99, ms | 60.60 / 79.60 / 130.75 | 47.00 / 82.42 / 126.19 |
| Last recipient p50 / p95 / p99, ms | 154.88 / 339.69 / 356.10 | 40.51 / 78.11 / 133.26 |
| First-to-last receipt span p95, ms | 258.18 | 32.39 |
| Server working set, median of round medians, MiB | 229.6 | 48.1 |
| Server CPU ms/send, median of rounds | 170.4 | 30.3 |
| Summed DB statement execution ms/send, median of rounds | 16.1 | 46.8 |

**Passed:** 3/3 pairs, 192 timed sends and 38,400 verified WebSocket receipts **per engine**. No missing, duplicate, out-of-order or incorrect created events; every retry returned the original message ID. Each measured send ultimately had one matching delivery-state intent and 203 queued push jobs: one for every group member other than the sender (200 listeners plus three other senders). That is 38,976 checked push jobs per engine excluding warmup. At the end of the measured client waves, before replay, 37,149 of those Python jobs and 37,758 Rust jobs were already persisted. The final gate checks exact rows, not merely totals. No external sender consumed them.

| Pair (execution order) | Python last-peer p95 | Rust last-peer p95 |
| --- | ---: | ---: |
| 1 (Python, Rust) | 332.25 ms | 56.34 ms |
| 2 (Rust, Python) | 340.93 ms | 57.70 ms |
| 3 (Python, Rust) | 175.12 ms | 95.56 ms |

**Policy check:** on both engines a viewer with empty custom permissions could read and write its group; an authenticated nonmember received HTTP 403. This is the actual Python base permission policy, not evidence that Rust enforces every Python permission. Distinct contract sends also verified notification suppression, mentioned muted/archived users, former members, preview contents, duplicate-send suppression, and opt-out precedence. Each arm queued precisely the 14 expected rows across those two messages.

**Interpretation:** the largest observed improvement is in receipt across a connected group, not sender confirmation. Lower app-process CPU and memory do not imply savings at every tier: summed SQL statement time was higher for Rust in this workload and is not critical-path time. The original 6.1x figure was from different runs without equivalent push work; this matched run yielded **4.35x** on last-peer p95. The difference between the two ratios is not an estimate of the cost of push. This is a single-node test at 5 messages/sec, not device push delivery, crash recovery, a saturation test, or proof of whole-product equivalence. The group-text profile is explicitly test-only.

**Reproduce:** see [method](PUSH_METHOD.md), [summary](push-evidence/summary.json), [conditions and fingerprints](push-evidence/manifest.json), [contract results](push-evidence/contracts.json), and `push-evidence/round-01.json.gz` through `round-06.json.gz`. All rounds passed the schedule gate (maximum absolute launch deviation 25.89 ms). The Python source fingerprint matches the prior capture. Rust was built offline to a separate release target; the original binary and captures were not replaced. The isolated cluster stopped after completion.
