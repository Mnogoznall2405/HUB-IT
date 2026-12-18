# P32 - WS creation order on a single writer

The sequence lock orders database writes, not the return of worker threads.
A stalled command can therefore enqueue its `chat.message.created` after the
next one. The P31 incident showed the inversion in the relay already; the
controlled test below isolates a mechanism, not the only possible cause.

For fresh WS text-path sends, reserve a place just before commit while the
conversation row is locked. Wait only after returning from the worker, without
holding the DB transaction. Release on enqueue, failure or cancellation, before
socket ACK and background processing. Only active requests are retained.
No new SQL, schema, transport, wire fields or pool settings. This orders local
enqueue, not independent HTTP/scheduled sends, writers in different processes,
or asynchronous transport retries. No durability guarantee for a cancelled send.

## Evidence

Local PostgreSQL, four independent WS authors and a second Python reader node.
Each run: four warmups, 20 measured sends paced at 20/s, one idempotent HTTP
retry. A is P31 with arrays, B adds the guard. Both files contain hashes.

- Forced ABBA, 50 readers: hold the return of committed sequence 5 until 6
  returns, not until 6 publishes. A delivered 6,5 on all 50 sockets twice.
  B delivered 5,6 on all 50 twice. Verified before and after retry.
- Unforced ABBABAAB, 1000 readers: all four B runs passed. A in pair 3
  reordered 21 ahead of 20 in the relay and on every reader. A in pair 4
  exceeded the 50 ms pacing limit (117.71 ms). The overall strict load gate
  failed; neither pair contributes to timing. No losses, duplicate creates,
  changed bodies, counter regressions, queue overflows or slow-client drops.
- B across both series: 82000 measured creates plus 16400 warmups, 98832
  verified local push rows. Both clusters stopped. No external pushes.

Nearest-rank pooled milliseconds, two fully accepted pairs at 1000 readers
(40 sends per arm; p99 is the maximum). No sustained capacity claim.

| Metric | Before p50 / p95 / p99 | After p50 / p95 / p99 |
| --- | ---: | ---: |
| Server ACK | 274 / 504 / 584 | 294 / 481 / 588 |
| ACK incl. author queue | 461 / 997 / 1112 | 475 / 904 / 1101 |
| Text to last reader | 1461 / 2062 / 2289 | 1598 / 2169 / 2249 |
| Badge to last reader | 3155 / 3402 / 3551 | 3057 / 3475 / 3722 |
| Conversation lock held | 32 / 68 / 203 | 32 / 69 / 204 |

Text p95 rose in both accepted pairs. Reader timer lag p95 rose 163 to 226
and 304 to 423 ms; outbound queue p95 rose 310 to 469 and 297 to 422 ms.
SQL calls 3462 to 3600, summed execution 2065 to 5331 ms. A wider trace in
B2 attributed 4062 ms to a members/state join. Three transaction-ID wait
samples per arm, one relation wait on A. No evidence that the guard caused
the SQL spike. Separate the join and reader stalls before any rollout.

The regression first failed on the unguarded WS path. The isolated recovery,
send, fan-out and PostgreSQL transport suites passed 90 tests. Then the
existing enqueue timer was moved before the wait; both PostgreSQL series
used this final ordering. Nine deferred P31 service checks also passed.

## Reproduce

Use the untracked `.codex_tmp/p29-backend/p31array` control copy:

    python -I -B chat-rust-experiment/p32_order.py
    python -I -B chat-rust-experiment/p32_order.py --load

The reporter retains failed controls and returns nonzero for any unforced
failure. `--report-load <stopped-lab>` exports an existing capture. Output
uses exclusive creation. Roll back the WS turn and its optional reservation
callback together; the database and client protocol do not need changes.
