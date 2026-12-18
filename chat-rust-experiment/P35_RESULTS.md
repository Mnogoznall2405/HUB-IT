# P35 - ACK gaps and name-only mention resolution

The 654/788 ms residuals in P34 did not recur. A regular cost in the same
interval did: resolving @mentions for a 1004-member group built full profiles
for 1003 other members, even for cached users. In two diagnostic runs (40
messages) 470 of 773 summed residual milliseconds were in mention resolution,
including 356 ms in directory lookup. The largest residual was 41.82 ms.
This does **not** establish the cause of the original two outliers.

## Decision

Use only username and full name from the existing per-ID cache in app DB
mode. Keep the same TTL and invalidation, fall back to the original directory
method for misses and for file mode. No new cache, DB schema, permissions,
WS protocol, timeout or GC settings. Check normalized logins and full names
for every eligible member, including collisions, excluding the author.
No handles means no lookup. Mention-all authorization still comes first.
Both the sender and the durable delivery worker use the resolver.

## Controlled measurement

Local Windows Python 3.12 Proactor, PostgreSQL 16, separate writer and reader
processes. Four independent authors, 1000 subscribed readers, 20/s for one
second per run after four warmups. All messages contain one named mention.
P34 source plus lab-only writer timestamps in both arms. A is original,
B is name projection. ABBABAAB, new rooms, P33 statistics refresh schedule.
All eight runs passed pacing (max 41.22 ms < 50 ms); 80 measured sends per
arm, nearest rank on pooled message samples, p99 = max. No extrapolation to
plain text without mentions, cold caches, the deployed loop or production.

| Stage (ms) | A p50 / p95 / p99 | B p50 / p95 / p99 |
| --- | ---: | ---: |
| Before executor submission (approx.) | 0.05 / 0.08 / 0.10 | 0.05 / 0.07 / 164.74 |
| Submission to worker | 0.79 / 5.99 / 14.86 | 1.10 / 9.10 / 167.59 |
| Persistence entry through commit | 246.58 / 402.87 / 454.78 | 201.02 / 358.95 / 469.16 |
| Directory inside mention resolution | 7.57 / 13.99 / 197.60 | 1.13 / 1.29 / 1.44 |
| Mention resolution | 10.29 / 17.91 / 200.60 | 3.07 / 3.27 / 3.54 |
| Worker return to loop resume | 3.45 / 13.21 / 47.06 | 3.33 / 14.40 / 31.31 |
| Commit to publication wait | 16.58 / 29.56 / 202.38 | 7.55 / 18.39 / 35.35 |
| Publication turn wait | 0.01 / 0.01 / 0.01 | 0.01 / 0.01 / 0.04 |
| Critical enqueue after turn | 1.56 / 1.68 / 2.00 | 1.57 / 1.79 / 2.60 |
| Enqueue through ACK audit | 0.97 / 7.31 / 13.93 | 0.87 / 5.10 / 7.85 |
| Old residual | 18.36 / 34.50 / 203.54 | 9.51 / 26.98 / 185.92 |
| Server ACK | 266.58 / 441.86 / 476.82 | 217.46 / 425.61 / 483.32 |
| ACK including author queue | 477.31 / 911.97 / 1013.03 | 409.52 / 699.12 / 861.66 |
| Text to last reader | 1381.48 / 2053.31 / 2152.45 | 1249.23 / 2070.26 / 2216.38 |
| Last unread badge | 2923.65 / 3323.08 / 3635.56 | 2739.97 / 2948.89 / 3042.77 |

The old residual is total_until_ack minus send_received_to_db_commit minus
db_commit_to_sender_ack per message. It includes time *before* the write.
The last audit timer starts just before turn.wait(), not at DB commit.
The lab records actual commit_finished separately. Do not add nested timings
or percentiles. The command start estimate uses ACK audit time minus total;
audit overhead and rounding limit its precision. Thread CPU resolution was
too coarse to estimate sub-stage CPU, so those fields are not used.

All three residuals above 100 ms overlapped generation-2 collections:
162.9 ms during submission to worker (B1), 183.0 ms during mentions (A2),
164.7 ms before submission (B4). Overlap is not additive causal attribution.
The publication turn was not a bottleneck in these runs.

Mention and unread p95 improved in all four pairs, ACK including author
wait in three, server ACK in two. Text p95 worsened in three pairs. Reader
medians of per-run p95: 20 ms timer lag 258 -> 235 ms, queue 403 -> 472 ms,
relay 549 -> 581 ms. No evidence for a general reader improvement.
SQL calls 7257 -> 7223, summed execution 3797 -> 3750 ms. Sampled waits:
transaction ID 8 -> 7, relation 7 -> 5. No SQL text or plan changes intended.

160000 measured creates, 160000 updates, 32000 warmup creates, 192576 push
rows checked. No loss, duplicates, ordering failure, queue overflow or slow
disconnect; retry, final unread, mention and sidebar checks passed. No
external notifications. The two diagnostic runs are separate from A/B.

## Reproduction

From the root, `python -I -B chat-rust-experiment/p35_mentions.py --trace`
for baseline or omit `--trace` for A/B. Source reference is the isolated
P34 snapshot under `.codex_tmp/p29-backend/p34frame`. Feed the stopped
A/B directory to `python -I -B chat-rust-experiment/p35_report.py <lab>`.
Exporter is exclusive-create. Lab IDs: `group-ab-capacity-p35trace-5mzk503v`
and `group-ab-capacity-p35-p29nqm1a`. See `p35_samples.json` for sources,
timestamps, GC intervals, timing and accuracy checks. Both clusters stopped.
Rollback: revert the two product changes together; no data changes needed.

Isolation checks: the first backend run had 6 failures because mocked
directories reused user IDs preloaded during startup. Fixtures now isolate
both identity caches without changing expected recipients. Final: 39 passed,
one intermediate-release-only assertion skipped. Expiry, name changes,
duplicate names, author exclusion, retry, delivery recovery, mute, archive
and mention-all permissions are covered.

## Historical comparison, not a paired experiment

Compare accepted P28 A (60 commands) and P35 B (80) with the same paced
workload. Source: `p28_writer.json` and `p35_samples.json`, `pooled_ms`.
Different test dates, PostgreSQL statistics, source snapshots and probes.
Time to receipt, not browser paint; these captures predate the presence fix.

| Metric | P28 A p95 ms | P35 B p95 ms | Latency reduction |
| --- | ---: | ---: | ---: |
| Server ACK | 959.85 | 425.61 | 55.7% |
| ACK including author queue | 2279.18 | 699.12 | 69.3% |
| Last reader text | 2770.57 | 2070.26 | 25.3% |
| Last unread badge | 5563.93 | 2948.89 | 47.0% |

Do not multiply individual phase gains. Earlier browser cold-open measurements
in `P25_RESULTS.md` did not show a consistent improvement to first input or
history paint. No production or physical-device speedup is inferred.
