# P33 - Push policy selection and post-ACK admission

Decision: keep the PostgreSQL policy lookup for its worst-case improvement;
do not transfer a held slot from claim to delivery. Local fixtures only. No
deployment, migration, new service, pool increase or API/WS changes. P32
publication order is present in both arms. No live push delivery.

## Reproducing the spike

The P31/P32 slow `chat_members` + `chat_conversation_user_state` intervals
coincided with large increases in push SQL, not badge SQL. P33 isolates
the statement inside `enqueue_delivery_push` using cursor timings and
separate `pg_stat_statements` deltas, excluding warmup. No raw SQL values
or user data in the captures. The historical runs did not capture plans.

In the plan fixture, a new room after ANALYZE had 1003 eligible members
vs one estimated. The inner scan used the conversation-only index 1003
times, discarding 503503 pairs. After refreshing statistics PostgreSQL
used a hash join. Median elapsed ms including fetch (8 per arm, reversed
order, unprepared); all returned the same eligible users and policy,
including missing state, timed mute, archive, left member and nonmember.

| Lookup | New | Analyzed |
| --- | ---: | ---: |
| Original LEFT JOIN, expanded IN | 102.90 | 5.68 |
| Same join with ANY | 100.53 | 3.95 |
| LEFT JOIN LATERAL, ANY | 5.58 | 5.90 |
| UNION ALL, merge in Python | 7.30 | 7.06 |

The selected option probes the existing unique conversation/user key.
LIMIT 1 preserves that uniqueness and prevents flattening the subquery.
The left join retains missing states. The active membership and original
audience filters remain mandatory. SQLite retains its original join.

## Full path

Two separate eight-run ABBABAAB series. 1000 WS readers, four independent
authors, 20 sends/s, four warmups and 20 measured messages per run, same
two Python nodes and PostgreSQL. First four runs refresh statistics before
creating each room. Last four also refresh immediately after warmup. Runs
within a pair use the same procedure. This controls statistics age, not the
exact plan of every live query. Tables grow with each run. Pooled nearest
rank, milliseconds. Small samples: p99 here is the maximum.

SQL series: exclude pair 4 (A pacing lag 107.13 ms > 50). Three accepted
pairs, 60 messages per arm, two new-room pairs and only one analyzed pair.

| Stage | A p50 / p95 / p99 | B p50 / p95 / p99 |
| --- | ---: | ---: |
| Policy cursor | 222 / 325 / 347 | 9 / 26 / 196 |
| Push enqueue | 386 / 727 / 826 | 96 / 570 / 852 |
| Server ACK | 270 / 482 / 593 | 286 / 444 / 476 |
| ACK including author queue | 487 / 957 / 1097 | 496 / 902 / 950 |
| Text to last reader | 1251 / 2059 / 2222 | 1606 / 2030 / 2150 |
| Last badge | 3014 / 3455 / 3990 | 2979 / 3379 / 3426 |

- New rooms: policy execution 8823.78 -> 128.92 ms summed over 40 reads
  per arm, binds 1005 -> 3 per call. Push enqueue p95 780 -> 610 ms;
  last badge p95 3788 -> 3298 ms. No uniform text or ACK improvement.
- Analyzed pair: policy execution 23.59 -> 77.13 ms over 20 reads per arm.
  Last badge p95 3149 -> 3399 ms, push p95 420 -> 497 ms. Do not extrapolate
  the pooled improvement to a workload dominated by known rooms.
- All accepted SQL windows: 5501 -> 5387 calls, 11569 -> 2690 ms summed
  execution. Lock samples both arms: three transaction ID and one relation.
  Reader timer p95 rose in all pairs (249/344, 284/316, 222/366), as did
  reader queue p95 (331/358, 308/373, 322/445). Investigate reader work
  separately before rollout. No overall throughput improvement claimed.

## Rejected admission experiment

Both arms use the new query. Exclude pairs 1 and 3 for B lag 52.75 and
62.02 ms. In the two accepted pairs, single-slot admission reduced p95
combined wait 1801 -> 1614 ms only for immediate claims, which fell from
37/40 to 23/40. The other jobs were not counted as zero. State p95 rose
315 -> 439 ms. Badge p95 rose in both pairs; pooled 3164 -> 3526 ms
(+11.4%). Push p95 499 -> 565 ms. Text p95 2047 -> 1980 ms. No product
change to the limiter. Full distributions and per-run reader metrics in JSON.

## Checks and artifacts

All 16 passed strict delivery, ordering, retry, badge and job checks, including
the timing exclusions. 320000 measured creates, 64000 warmups, 320000 updates,
385152 push rows. No queue overflow or slow-client disconnects. The scripts
returned nonzero for pacing in each series; ten runs contribute to timing.
41 isolated tests passed for recovery, retries and notification policy.
All three clusters stopped. Revert the orchestrator lookup/imports to roll
back; no data changes are needed.

`p33_plans.py` -> `p33_plans.json`; `p33_delivery.py` with or without
`--gate` -> local captures; `p33_report.py <stopped-lab>` -> `p33_gate.json`
or `p33_policy.json`. Run with `python -I -B`. Keep the pinned P31 source
copy for the control. Outputs are exclusive-create. The gate run requires
the selected policy source; reports validate both source hashes.
