# P28 - Writer-side group message enrichment

Local Windows / Python 3.12 / PostgreSQL 16 only. No schema, public event,
production topology, retry, visibility, GC or connection pool changes.

`get_messages_for_users` now selects active member IDs instead of materializing
members, and only user_id, last_read_seq, last_read_at for states that have a
read timestamp. Null timestamps cannot yield a cursor-based receipt. The
separate exact message reads still count, including for a null cursor timestamp.
The serializer and sender-only receipt visibility are unchanged.

Diagnostic `p28_objects.json`: 20 sends in a group of 1,004 members produced
40,160 ORM loads of ChatMember and ChatConversationUserState in the enriched
message path on A, zero on B. This does not eliminate rows or SQL. The four
warmups and HTTP retry are separate. Per-object callbacks were disabled in
both arms of the latency comparison. A separate baseline trace showed 597 ms
p95 to acquire a write connection vs 8 ms from commit to ACK. Concurrent
read-side work was a candidate, not proof of write-pool contention by itself.

## Comparison

Two series ABBA and BAAB, one writer and one reader process, four independent
authors, 1,000 readers, 20 paced sends at 20/s after four warmups. Same P26
counter path in both arms. New room and processes per run, one isolated cluster
per series. Both runs of ABBA pair 2 missed the existing 50 ms scheduling gate
(51.15 and 80.89 ms). Their correctness checks passed, but the exporter excludes
the pair from all timing summaries. All runs retained in `p28_writer.json`.

Nearest-rank ms, pooled raw samples for three accepted pairs (60 sends per arm):

| Metric | A p50 / p95 / p99 | B p50 / p95 / p99 |
| --- | ---: | ---: |
| Server command to ACK | 535 / 960 / 1266 | 333 / 768 / 957 |
| ACK including author wait | 949 / 2279 / 2619 | 747 / 1527 / 1591 |
| Text to all | 1651 / 2771 / 3079 | 1583 / 2262 / 2407 |
| Unread to all | 4741 / 5564 / 5678 | 3933 / 5077 / 5233 |
| Message view enrichment | 556 / 773 / 1013 | 319 / 555 / 634 |
| Write connection acquisition | 319 / 805 / 1102 | 174 / 584 / 821 |
| Enqueue push jobs | 164 / 1111 / 1212 | 136 / 693 / 1093 |

Text and unread include the author's wait and end at the last client. Server
command time excludes the client wait and network. Wire ACK p95 by pair was
1120 to 703, 764 to 813, 941 to 782 ms, not a uniform improvement. Per-stage
percentiles overlap; do not add them. Push enqueue is not device delivery.

Reader 20 ms timer lag p95 got worse in all pairs: 192 to 263, 169 to 194,
191 to 231 ms. Queue p95 was mixed (192 to 402, 363 to 234, 287 to 256 ms).
SQL calls total 5663 to 5731, with variable execution times. No claim of a
better query plan, steady-state capacity or production gain. The residual
5-second badge tail and reader stalls still need attention.

75 isolated Python tests passed including author-only cursor/exact receipt and
nonmember checks. In the timed pairs: 120,000 measured deliveries, 24,000
warmups, 144,432 verified push rows with no external delivery. Strict ID, body,
sequence, duplicate retry, final badges, mentions and sidebar passed. No queue
overflows or slow-client disconnects. All labs stopped.

## Reproduce

Use the local stopped pre-change source copy (not tracked), from repository root:

    python -I -B chat-rust-experiment/p17_matrix.py --independent --profile --sizes 1000 --rates 20 --reader-probe window --writer-probe --count-objects
    python -I -B chat-rust-experiment/p26_delivery.py .codex_tmp/group-ab-capacity-w99joa3k --socket --writer
    python -I -B chat-rust-experiment/p26_delivery.py .codex_tmp/group-ab-capacity-w99joa3k --socket --writer --reverse
    python -I -B chat-rust-experiment/p28_report.py .codex_tmp/group-ab-capacity-p28-i0k2w8fy .codex_tmp/group-ab-capacity-p28-v1rp9q0h

Use newly printed paths for new runs. The report exporter uses exclusive create.
Rollback: restore the two query projections in the thread store only.
