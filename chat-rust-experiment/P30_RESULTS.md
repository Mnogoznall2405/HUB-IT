# P30 - One action-card snapshot per message fan-out

`get_messages_for_users` now releases the chat read connection before
serialization and fetching the action card. For messages with no reply or
forward, presence and directory work also run outside the chat transaction.
Referenced previews still need the original session. No cross-call cache,
schema changes, new services, public protocol changes or omitted WS updates.

Before: a simulated action transition returned pending to the author and
confirmed to the other viewers in the same call. After: both views receive the
same status, the next call sees the transition, and the lookup holds no chat
read connection. The regression failed before the change; 87 isolated backend
tests passed after it. The separate PostgreSQL experiment used ordinary text
with a mention, not a real AI action, and verified two card lookups vs one.

## Paired results

One local PostgreSQL 16 cluster, new conversation and two Python processes
per run, four authors, four warmups then 20 sends at 20/s. Both arms use the
P29 short Hub transaction. `p30_views.json` retains all 16 runs. Orders:
50 ABBA, 200 BAAB, 1000 ABBABAAB. The generator missed the 50 ms pacing limit
once (57.91 ms, B in pair 3 at 1000). The runner exited nonzero. The entire
pair was excluded from timing, not from delivery validation. No other exclusions.

Nearest-rank p95 in ms from pooled raw samples, A before / B after.
40 sends per arm at 50 and 200 readers, 60 at 1000. ACK includes the author's
queue. Text and badge finish at the last reader. These short bursts do not
measure sustained capacity. p99 is the sample maximum at these sizes.

| Readers | Read connection held | Enrich | Server ACK | ACK | Text | Badge |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 50 | 137 / 47 | 140 / 94 | 89 / 85 | 181 / 145 | 238 / 208 | 951 / 832 |
| 200 | 131 / 57 | 138 / 96 | 83 / 75 | 86 / 83 | 158 / 159 | 1113 / 1068 |
| 1000 | 548 / 318 | 619 / 496 | 648 / 582 | 1368 / 1132 | 2395 / 1970 | 4564 / 4896 |

At 1000 readers, text p50/p95/p99 was 1237/2395/2715 vs 1164/1970/2183.
Text p95 improved in every accepted pair; badge p95 got worse in two of
three. Reader 20 ms timer lag p95 was 218/142, 204/244, 201/197 by pair.
Outbound queue p95 was 288/281, 380/221, 388/391. Full GC pause totals
per reader process varied between 265 and 537 ms. No consistent loop gain.

The candidate's 4896 ms badge p95 corresponds to pair 1, sequence 21:
server ACK at +805 ms, job entered at +2302 ms, synchronous state work began
at +4066 ms and ended at +4294 ms. The last reader caught up at +4896 ms.
For sequence 24 in the three accepted B runs, job entry to state work took
2397, 1343, 1259 ms. The probe cannot separate slot acquisition from thread
scheduling. Snapshots can cover multiple jobs; a job's own publication time
is not necessarily the first matching badge. This identifies a long wait,
not the cause of the regression. Next separate claim, slot and executor waits.

At 1000, timed SQL calls totaled 5941 vs 5701; summed statement time 12894
vs 12426 ms. The lock sampler saw 6 transaction-ID waits on each side, plus
4 relation and 1 tuple waits on B. Chat reads were unchanged: six SQL calls
and 3019 bound values per enrichment, including three member-ID lists.
No claim of a query-plan improvement. The next SQL candidate is a separate
comparison of bound arrays vs expanded lists, not included here.

All 16 runs passed message ID, body, order, retry, final sidebar, unread and
mention checks: 180000 measured creates, 36000 warmups, 180000 update frames,
217152 push rows, 384 reported Hub mentions. No reader queue overflows,
slow-client disconnects or badge regressions. No external pushes. The lab
was stopped; production and existing fixtures were not modified.

## Reproduction

From the repository root, using the local untracked pre-change source copy:

    python -I -B chat-rust-experiment/p30_enrichment.py .codex_tmp/group-ab-capacity-5hntv55m
    python -I -B chat-rust-experiment/p30_report.py .codex_tmp/group-ab-capacity-p30-75km6hsy

Use the printed fixture name for a new capture. The export uses exclusive
create. Rollback is confined to the message-view method in the thread store.
