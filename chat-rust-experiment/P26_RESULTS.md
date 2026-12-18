# P26 - Reader latency and redundant unread writes

Isolated Windows / Python 3.12 / PostgreSQL 16. A = P25 delivery module, B =
conditional recipient updates. No protocol, schema, broker or runtime configuration
changes. Keep B for evaluation, not a deployment recommendation: the SQL and
badge results improved but reader tail latency regressed.

## Measurement boundary

P25 took server metrics after the readers had disconnected. Its loop metric
spans the process lifetime and the sender samples retain only the last 256.
Do not equate those p95s with the active window or infer causality from similar
numbers. P26 starts an authenticated lab-only probe after four warmup sends,
before the paced sends, and stops it after all client state converges, before
HTTP retry and teardown. Window includes boundary requests and harness work.
Tick lag is lateness of a 20 ms timer, not the production monitor's interval.

The separate diagnostic run recorded 58,000 reader writes: 20,000 creates,
20,000 enriched updates and 9,000 each of sidebar and unread summaries.
Two generation-2 collections took 550 ms total (287 ms max). Thread samples
often hit Windows socket send, but GIL sampling is biased; this is not CPU
attribution. Updates carry fields absent from lean creates. Do not drop them.
No GC setting or socket backpressure change was made.

## PostgreSQL

`chat_delivery_state.py` already computes absolute unread from the current tip.
Overlapping jobs may see the same tip. On databases with UPDATE RETURNING,
write only changed counts. When the result is incomplete, check which rows exist
before creating any missing ones. Mention recount and sender read advancement
are separate. The result count still includes unchanged recipients. An unchanged
ordinary recipient no longer gets an older timestamp from a late delivery.
Older SQLite without RETURNING retains its original path.

`p26_counters.json`: ABBA, independent rooms, one sender and 1,000 recipients,
24 jobs per case. One missing recipient state and a mention on every even job.
Checked all 1,001 rows and read cursors after each transaction. Time includes
commit, not validation. Two runs per arm, 48 jobs per scenario; nearest-rank p95.

| Tip progression | Job median A / B ms | Job p95 A / B ms | Recipient rows written A / B |
| --- | ---: | ---: | ---: |
| Every message | 36.09 / 36.47 | 83.34 / 84.96 | 47,998 / 47,998 |
| Four jobs see each tip | 34.42 / 15.14 | 79.92 / 36.01 | 47,998 / 11,998 |

For groups of four, recipient UPDATE WAL dropped from 31,541,747 to 9,061,915
bytes. State-only SELECT calls rose from 48 to 86, including validation. The
initial export transposed ms and rows labels; the saved file and exporter are
corrected against `p17_matrix.sql_stats`. No observations were discarded.

## Socket comparison

`p26_socket.json`: ABBA, fresh room and writer/reader processes each run, same
isolated cluster and users, pre-existing unread totals accounted for. Four
independent authors, 1,000 readers, 20 paced messages at 20/s per run. Times
are individual run p95s in ms, not averages of percentiles. Wire ACK excludes
author wait; text and badge include it and wait for the last reader.

| Run | Wire ACK | Text | Badge | Relay dispatch | Tick lag | Queue | Send |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A1 | 934.63 | 2544.38 | 5612.21 | 472.90 | 181.29 | 212.11 | 0.118 |
| B1 | 784.68 | 2576.10 | 4880.30 | 494.51 | 199.50 | 235.79 | 0.113 |
| B2 | 925.41 | 2829.15 | 5233.98 | 545.76 | 222.57 | 224.18 | 0.121 |
| A2 | 860.21 | 2568.98 | 5937.26 | 408.54 | 168.69 | 202.45 | 0.121 |

Badge p95 improved 13.0% and 11.8%; text worsened 1.2% and 10.1%. No
consistent wire ACK gain. Reader window CPU summed over two runs per arm fell
12.42 to 10.53 s, but relay, timer and queue p95 rose in both pairs. Fewer
intermediate snapshots do not imply faster foreground delivery. Short samples
are not sustained capacity or production evidence.

State-only UPDATE bucket including warmup: 46,138 to 10,030 rows, 995.65 to
197.76 ms, 31,988,217 to 7,630,904 WAL bytes. Excludes statements referencing
other tables, such as mention recount. State-only SELECT calls rose 121 to 153.
Cluster WAL delta for the paced phase through job completion, excluding warmup
and retry: 72,924,304 to 52,954,488 bytes. This is not just the UPDATE bucket.

All four passed strict message ID/body/sequence, no duplicates or loss, HTTP
retry, final sidebar and badge including mentions, no badge regressions, no
queue overflow or slow-client disconnect. 80,000 timed deliveries plus 16,000
warmup deliveries, 96 delivery jobs, 96,288 push rows, no external push.
48 isolated Python checks passed after reproducing the stale timestamp failure.

## Reproduction

Only on a disposable local fixture with sufficient free space. From the repo
root, use the stopped, hash-checked P25 control copy (not in source control):

    python -I -B chat-rust-experiment/p17_matrix.py --independent --profile --sizes 1000 --rates 20 --reader-probe sample
    python -I -B chat-rust-experiment/p26_delivery.py .codex_tmp/group-ab-capacity-cwtlt8lm
    python -I -B chat-rust-experiment/p26_delivery.py .codex_tmp/group-ab-capacity-cwtlt8lm --socket

For rollback restore only the P26 conditional update hunk; no data migration.
All P26 clusters stopped. Existing lab directories were retained.
