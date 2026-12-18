# P27 - Late enrichment and split WebSocket readers

A late full `chat.message.updated` for the first of two incoming messages took
React's sidebar count from 2 to 3 before the next server summary. The handler
now checks persisted thread identity before merging. Enrichment still applies;
an unseen update arriving before create counts once in the tested scenario.
Regression reproduced (1 failed, 3 passed); five isolated Vitest suites passed
49/49 after the fix. This checks a transient state, not a browser timing result.

## Reader experiment (lab only)

`p26_delivery.py --socket --split-readers` keeps P26 counter code, one writer,
the same isolated PostgreSQL cluster, four independent authors and the same
1,000 recipients. Each run has fresh server processes and a fresh conversation.
A: one reader, B: two readers, round-robin, 500 connections per process. All use
Windows Proactor in the lab, not the selector configured by start_chat_server.py.
This isn't a deployment test, a proxy test or a change to the live topology.

Four warmup sends then 20 paced at 20/s. Each value below is one run's p95 in
ms. Reader columns use the larger per-node p95 (not a pooled percentile).
Wire ACK starts after the author gate; text and badge include author wait and
finish at the last client. Loop = lateness of a 20 ms timer in the active window.

| Run | Wire ACK | Text | Badge | Relay | Loop | Queue | SQL calls | Reader RSS MiB after disconnect |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A1 | 750.49 | 2574.38 | 5057.89 | 339.38 | 196.96 | 191.24 | 1856 | 311.6 |
| B1 | 898.82 | 2503.58 | 5122.30 | 255.74 | 64.67 | 74.12 | 2007 | 494.6 |
| B2 | 752.53 | 2533.62 | 5236.50 | 249.13 | 74.08 | 80.45 | 2011 | 492.9 |
| A2 | 897.19 | 2625.66 | 5106.82 | 432.34 | 186.80 | 257.70 | 1863 | 312.7 |

Text p95 fell 2.8% and 3.5%; badges worsened 1.3% and 2.5%. No consistent
wire ACK gain. The split reduced reader lag but increased summed process CPU
and memory and SQL call count. B2 SQL execution time was an outlier at 5.22 s
with 16 relation-lock samples; this does not establish the reason for the
outlier. No production change recommended on these short samples. Next isolate
writer wait, particularly the gap between ACK and the final inbox refresh.

All four passed strict order, IDs and bodies, retry without extra creates,
final previews and counters including mentions, job and push-row checks. No
regressing badges, overflows or slow-client disconnects. 80,000 measured plus
16,000 warmup deliveries, 96 jobs and 96,288 push rows; no external pushes.
The export validator independently checks both readers' connection counts.
All fixture processes stopped. See `p27_readers.json` for p50/p95/p99 and
per-node samples summarized by stage.

From repository root with local PostgreSQL 16 and the isolated lab dependencies:

    python -I -B chat-rust-experiment/p26_delivery.py --socket --split-readers
    python -I -B chat-rust-experiment/p27_report.py .codex_tmp/group-ab-capacity-p27-6_oz3pu7

Use the fixture name printed by the first command for a new capture. The report
script creates the export exclusively; preserve any prior export before a rerun.
