# P29 - Time spent waiting for chat connections

Local Windows, PostgreSQL 16, one Python writer and one reader, PostgreSQL
relay. The lab has four write and four read connections per process, no
overflow. No changes to capacity, driver ping, ACK, durable push or protocol.
This is not a production measurement.

## Attribution

Two initial writer probes attributed 3,825 of 4,090 ms and 4,423 of 4,827 ms
of aggregate send connection acquisition to the QueuePool queue (94% and 92%).
Pre-ping took 263 and 402 ms total. Overlapping waits are not elapsed run time.
In the second trace, `_require_membership` was called by `_create_chat_notifications`
on 20 separate write checkouts. These held connections for a combined 5.73 s
versus 2.49 s for the message writes. The original Hub-only path held a chat
connection through preferences, directory, planning and the Hub insert.

P29 keeps the same pool and releases the chat connection after membership and
policy reads when push belongs to the delivery job. Only four policy fields
are selected. When this operation itself must enqueue push, the original
transaction still spans the push write. No change to mute, mention, archive or
membership checks. To roll back, restore the original recipient lookup and
transaction scope in chat_notification_orchestrator.py.

## Alternatives and acceptance

Each variant ran against the same P28 source hash for the orchestrator, in
ABBA then BAAB order, with a fresh PostgreSQL fixture per series. Each run:
four independent senders, four warmups, 20 measured sends paced at 20/s,
1,000 connected readers and one HTTP retry. No comparisons between series
with different baselines. Percentiles use nearest rank on pooled per-send
samples from complete pairs, not averages of run percentiles.

- `p29_pool.json`: short read transaction on the **read** pool, four valid
  pairs. Author-inclusive ACK p95 fell 1390 to 1100 ms, but the read queue
  for message enrichment rose from 64 to 666 ms and text p99 from 2397 to
  2693 ms. Not selected.
- `p29_short.json`: short transaction on the **original** pool, two valid
  pairs. Excluded entire pairs ABBA1 (B missed pacing by 53.15 ms) and BAAB2
  (A by 61.55 ms); existing pacing tolerance is 50 ms. Both are retained.
  Both timed pairs ran B before A, so run-order effects remain possible.

Selected variant, 40 sends per arm, ms:

| Metric | Before p50 / p95 / p99 | After p50 / p95 / p99 |
| --- | ---: | ---: |
| Send queue only | 186 / 482 / 1014 | 80 / 212 / 526 |
| Send connection acquisition | 195 / 484 / 1021 | 122 / 236 / 551 |
| Hub connection held | 220 / 424 / 468 | 116 / 301 / 359 |
| Server command to ACK | 350 / 876 / 1133 | 322 / 591 / 794 |
| ACK including author queue | 757 / 1923 / 1979 | 479 / 1256 / 1472 |
| Text to all | 1770 / 2652 / 2695 | 1340 / 2392 / 2781 |
| Unread to all | 3914 / 4567 / 4863 | 3672 / 4358 / 4463 |
| Enrichment | 298 / 556 / 820 | 433 / 758 / 911 |

The strongest evidence is the reduction in send queue time in both pairs
(482 to 174 and 438 to 212 ms p95). Wire ACK p95, excluding client queueing,
was mixed (1009 to 773 and 619 to 688 ms). Text p95 was also mixed (2694 to
2503 and 1974 to 2107 ms). Reader timer lag p95 was 278 to 153 and 256 to
286 ms; outbound queue p95 was 365 to 348 and 281 to 355 ms. Enrichment
regressed in both pairs, including more read queue wait. Do not infer a
stable end-to-end gain. With 40 samples p99 is the maximum.

Timed SQL calls: 3670 to 3562, summed statement time 1969 to 2135 ms.
The 100 ms lock sampler saw transaction-ID waits in both arms, plus a tuple
and a relation wait in B. No demonstrated SQL-wide speedup. Post-run
EXPLAIN (ANALYZE, BUFFERS) on both local fixtures: same Index Scan on 1,004
states, estimated width 133 to 14 bytes, same buffer hits (53 or 60), no
shared reads. These are isolated warm query plans, not request latencies.

All 16 comparison runs passed delivery checks (320,000 measured deliveries,
64,000 warmups, no missing or duplicate creates, no order or badge regressions,
no queue overflow or slow-client disconnect). Checked 385,152 push rows and
384 reported Hub mentions including warmups, not external device delivery.
Fixture processes stopped. The service regression checks that preferences
see no checked-out chat connections and the mention still reaches Hub.

## Reproduce

Use the local pre-change source copy (not tracked) and the lab dependencies.
The pool probe uses SQLAlchemy 2.0.48 internals only inside copied lab servers.

    python -I -B chat-rust-experiment/p17_matrix.py --independent --profile --sizes 1000 --rates 20 --reader-probe window --writer-probe --pool-probe
    python -I -B chat-rust-experiment/p26_delivery.py .codex_tmp/group-ab-capacity-t_9jm3qs --socket --pool --short
    python -I -B chat-rust-experiment/p26_delivery.py .codex_tmp/group-ab-capacity-t_9jm3qs --socket --pool --short --reverse
    python -I -B chat-rust-experiment/p29_report.py .codex_tmp/group-ab-capacity-p29-mlis4vyp .codex_tmp/group-ab-capacity-p29-vhsh4pk2

Omit `--short` in both runs to compare the rejected read-pool variant. Use
newly printed paths for new captures. The exporter creates files exclusively.
