# P31 - Post-ACK admission and PostgreSQL arrays

Local comparison, same P30 control, four authors at 20/s, 1000 readers,
one writer and one reader process. No deployment. No changes to pool limits,
outbox ownership, ACK or WS protocol. The two experiments are independent.

## Expanded parameters vs integer arrays

`p31_samples.json`: ABBABAAB. Pair 4 excluded from timing because A missed
the 50 ms pacing limit (122.3 ms); the series exited nonzero. All eight
passed strict delivery, order, retry, badge, mention and job checks: 160000
measured creates, 32000 warmups, 160000 update frames, 192576 push rows.
No queue overflow, slow client disconnect or external push. Pooled nearest
rank across 60 measured sends per arm; p99 is the maximum. Times in ms.

| Metric | A p50 / p95 / p99 | B p50 / p95 / p99 |
| --- | ---: | ---: |
| Enrichment | 291 / 463 / 520 | 219 / 416 / 475 |
| Read connection held | 165 / 324 / 383 | 103 / 290 / 328 |
| Server ACK | 328 / 641 / 715 | 284 / 476 / 703 |
| ACK with author queue | 608 / 1139 / 1425 | 462 / 1052 / 1091 |
| Last text | 1567 / 1907 / 2000 | 1494 / 1946 / 2098 |
| Last badge | 3392 / 4041 / 4151 | 3142 / 3501 / 4091 |

Only the three user filters in get_messages_for_users changed. Six chat
queries, 3019 to 10 bind parameters, not fewer IDs. Same plan nodes and rows
on a post-run EXPLAIN ANALYZE BUFFERS: bitmap heap scan for 1004 members,
index scans for four cursor rows and zero exact reads. PostgreSQL returned
identical rows. Four SQLite filter cases passed in memory; full service
suite deferred due to disk space. Reverting the three filters and helper
restores the control. Not a demonstrated system-wide improvement:

- Reader timer p95 worsened in all pairs (266/349, 299/384, 263/384).
  Queue p95: 365/419, 314/337, 271/442. Text p95 improved in two pairs.
- SQL calls 5343/5494; summed execution 2741/8966 ms. B2 had a 6724 ms
  aggregate in the wider SQL trace for a members/state join, not one of
  the three single-table queries. Lock samples: transaction ID 4/5,
  relation 2/2. No causal attribution for the spike.

## Where the time went

52 of 60 control jobs were claimed by the immediate path. Its p95 wait
before claim was 1721 ms; actual claim work 240 ms; wait to re-enter the
same semaphore 1552 ms; dispatch to state thread 2.84 ms. Combined wait
measured per job p95 2328 ms, not the sum of percentiles. The other eight
jobs were handled outside this path, not counted as zero waits.

## Rejected single-slot trial

`group-ab-capacity-p31gate-7e7yx9pl/p31gate.json` under `.codex_tmp`.
The disk reserve stopped the series after ABB. A and first B passed.
Second B failed strict order without forced overtaking. DB sequences 1..24;
relay and all 1000 readers saw 12,15,16,13,14,17 and 19,21,20,22.
No missing, duplicated or altered messages. Retry did not restore order.
All 24 jobs delivered and all final sidebars and counters matched. This
is consistent with the post-commit publication race from P25; the trace
does not prove that the one-slot change caused it. No speed verdict.
Do not promote the gate variant. Both fixtures stopped.

Use `python -I -B chat-rust-experiment/p31_queues.py` or add `--gate`
with the untracked P30 control copy retained. Run `p31_report.py` on a
complete stopped fixture only; the exporter exclusively creates its output.
