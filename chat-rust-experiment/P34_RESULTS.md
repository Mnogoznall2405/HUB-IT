# P34 - WebSocket reader bursts and queue entries

Decision: keep the immutable durable queue entry for memory savings. Do not
change timeout semantics, scheduling, GC settings, sender tasks, queue sizes,
protocol or relay. Not a production rollout recommendation.

## Workload

Three independent ABBABAAB series against the same P33 control. Disposable
PostgreSQL 16, Windows / Python 3.12, one writer, one reader process, 1000
reader sockets, four independent WS authors. Four warmups then 20 sends
at 20/s and an idempotent HTTP retry. The lab uses Proactor, not the
Windows selector in start_chat_server.py. No external push or deployment.
The P33 statistics refresh schedule is identical within each pair. These
are short runs on one machine, not production capacity measurements.

All 24 runs passed delivery, order, repeat, jobs and final sidebar/badge
checks. 480000 measured creates, 480000 updates, 96000 warmup creates and
577728 push rows. No overflow, send timeout or slow-consumer disconnect.
Only 20 runs contribute to timing: the scheduling gate returned nonzero
in the first and third series (A2 90.30 ms and A4 79.55 ms vs 50 ms).
Both affected pairs are excluded, including their candidate halves.

## Reader experiments

Reader metrics are medians of accepted run p95s, not pooled percentiles.
Client latency uses pooled nearest rank, measured to the last reader from
the scheduled send including author wait. Each comparison has its own A.

| Variant | Pairs | Queue ms A/B | Relay ms A/B | Timer lag ms A/B | Text ms A/B | Badge ms A/B |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Yield after a large remote broadcast | 3 | 523/125 | 650/3277 | 254/461 | 2375/4048 | 3342/5310 |
| Arm send deadlines on suspension | 4 | 443/240 | 628/387 | 256/243 | 2157/1950 | 3303/3574 |
| Share immutable queue entry | 3 | 388/444 | 594/531 | 266/264 | 2212/2006 | 3252/3331 |

Yielding moved waiting upstream. Deferring timers hurt badge p95 in all
four pairs, increased median reader CPU time (3680 to 3984 ms), and would
need an older Python fallback. Neither experimental variant is enabled.
Across accepted controls, 105 of 116 delays above 100 ms on the 20 ms
probe did not overlap a generation-2 collection. GC alone cannot account
for the stalls. The fan-out probe counts targets until the next scheduled
callback, not bytes written or work completed. No reader lag fix claimed.

## Selected change

JSON and the logical dedupe key were already shared. The encoded string,
None marker, timestamp and length now form one immutable tuple per durable
broadcast to multiple connections. Queue wait now includes time since
fan-out started, not since each individual enqueue. Queue ownership,
volatile markers, coalescing, duplicate checks and overflow decisions
remain per connection. Unencoded fallback payloads are not shared.

`p34_backlog.py` loads the exact queue methods without application startup.
It holds 20 events in every queue without draining, replays the last event,
then checks every body, order and duplicate count. Bytes count distinct
live tuples, timestamps and length integers via sys.getsizeof. They exclude
strings, queue references, history, sockets and other process allocations.

| Readers | Distinct entries A/B | Entry bytes A/B |
| ---: | ---: | ---: |
| 1 | 20/20 | 2480/2480 |
| 50 | 1000/20 | 124000/2480 |
| 200 | 4000/20 | 496000/2480 |
| 1000 | 20000/20 | 2480000/2480 |

This is a backlog memory result, not a measured RSS reduction. In the
three paced pairs, text p95 improved in each pair, but ACK and final
badges did not. Pooled times in ms, 60 measured sends per arm, p99 = max.

| Metric | A p50 / p95 / p99 | B p50 / p95 / p99 |
| --- | ---: | ---: |
| Server ACK | 263 / 428 / 515 | 260 / 456 / 1131 |
| ACK with author queue | 496 / 829 / 970 | 502 / 927 / 1538 |
| Text | 1496 / 2212 / 2274 | 1193 / 2006 / 2131 |
| Badge | 2961 / 3252 / 3392 | 2970 / 3331 / 3672 |

Median large broadcast p95 was nearly flat (5.815 -> 5.769 ms), as was
median active reader CPU (3766 ms). SQL calls 5408 -> 5487, summed execution
3008 -> 2859 ms. Both arms had five transaction-ID and two relation lock
samples; B also had one tuple wait. Pair 1 B had two high server ACKs
(1131 and 907 ms vs recorded write-session times 475 and 117 ms). The
existing post-commit timer starts after worker return and preparation, so
these traces cannot isolate that gap. Investigate that boundary separately.

## Reproduction

Run with `python -I -B` from the repository root. Use `p34_reader.py`
without flags for the yield trial, `--lazy` for the timeout experiment or
`--frame` for the selected change. Supply the stopped lab path printed at
startup to `p34_report.py`. The scripts use the isolated P33 source copy
under `.codex_tmp/p29-backend/p33policy`. The exports are exclusive-create:
`p34_samples.json`, `p34batch_samples.json`, `p34frame_samples.json` and
`p34_backlog.json`. All three lab clusters stopped. The product source
matches the measured candidate hash. 97 isolated backend tests passed.
Rollback requires only reverting the shared frame in `realtime.py`.
