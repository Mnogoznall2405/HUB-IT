# P25 - Publication order, client state and cold AI catalog

Local Windows test fixtures only. No deployment, schema change, external AI/push
call, transport change, Rust routing or production benchmark.

## Concurrent authors

The conversation sequence is assigned under a PostgreSQL row lock. Independent
senders can reach publication in a different order after commit. The relay
preserves its own insertion order within a conversation, not the sequence of
the original message transaction. No new mutex or delay was added to the ACK.

`p17_matrix.py --independent --profile --sizes 50 --rates 20 --force-overtake`
holds committed seq 5 until seq 6 has enqueued in the disposable writer.
The strict check **fails by design**: 50/50 streams reordered before and after
retry, 0 missing, duplicate, unexpected or altered messages. DB 5,6; relay
6,5; reader 6,5. The retry creates a second relay entry for seq 24, not a
second socket message. The comparison against unique relay sequences is
diagnostic only; the original strict ID/body/order check is unchanged.
This proves a mechanism, not the cause of the unclassified P24 incident.

Unforced runs with four independent senders, one writer and one reader node.
`--waves 32 --sizes 50 200` starts four commands together every 800 ms;
`--sizes 1000 --rates 20` schedules individual commands at 50 ms intervals.
All use `--independent --profile`. Four warmup messages per fixture. Time in ms.

| Readers | Measured sends | Wire ACK p95 | ACK incl. author wait p95 | All text p95 | All badges p95 | Reader relay lag p95 |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 50 | 128 | 51.64 | 51.65 | 102.51 | 390.70 | 21.2 |
| 200 | 128 | 67.66 | 67.67 | 162.03 | 575.33 | 33.5 |
| 1000 | 20 | 1035.46 | 2138.57 | 2510.91 | 5434.06 | 297.4 |

52,000 measured deliveries plus 5,000 warmup deliveries. All unforced cases
passed strict stream, retry, push row count, job and final UI-state checks.
No badge regressions, reader queue overflows or slow-consumer disconnects.
At 1000 readers, author wait p95 was 1620.52 ms, reader event-loop lag
p95 297 ms and queue wait p95 120.3 ms. Percentiles are not additive.
No throughput gain claimed. See `p25_order.json` for samples and percentiles.

## Clients

- React: keep the newer sidebar tip and unread state on an older create or
  own echo/ACK. Do not send a regressing live read marker for a late create.
  The failing marker sequence 6,5,4,7 became 6,7 without dropping any rows.
- Expo: keep ID, preview and sequence together; account for late creates
  filling observed gaps. Gap ranges are bounded to 64 per immutable row.
  An authoritative fresh snapshot replaces these hints. This is not durable
  deduplication across application restarts.
- `p20_ui.py p25 --overtake`: two browser authors and a third observer.
  Both runs saw wire 2,1, rendered DB order 1,2, correct latest preview and
  correct reopened thread. The prior build also passed after opening the
  conversations panel before inspecting it. Two initial probes with the
  panel closed were invalid. Final DOM alone can miss a transient rollback
  repaired by a subsequent server snapshot, hence the handler-level tests.
- Additional isolated browser scenarios: delayed history with one committed
  early send, mobile viewport, switching (64-95 ms), reconnect integration.
  No physical Android or Windows sleep test.

## AI catalog and initial entry

The list endpoint reads `ai_chat/bot_catalog.py` without loading execution
tools. `AiChatService` shares the catalog cache and invalidation. The shared
gateway loads the optional SDK only when building an inference client.
Cold imports with HTTP and Pydantic already present: 965/968 ms before,
174/175 ms after. The first actual model request may now pay for SDK import;
no external request was made.

`p20_ui.py p25 --history --cached --type-early` with `--p25-control` for A.
Same Vite assets, fresh backend and disposable database for each run.
Control requires the local P24 backend snapshot under `.codex_tmp/p19-backend/p24health`.
`p25_ui.json` is the intermediate catalog-only comparison (bots 1565.5 to
935 ms). `p25_final.json` is the final comparison including deferred SDK,
order ABBABAAB then BAAB, six fixtures per arm and two browser contexts per
fixture. One secondary request timeline per fixture, not two independent
samples. All outliers retained. Medians in ms:

| Metric | A (P24 backend) | B (P25 backend) |
| --- | ---: | ---: |
| Bot request | 1653 | 149 |
| Health start through bot completion | 2404.5 | 856 |
| Navigation through bot completion | 3810 | 2640 |
| Input frame | 946.5 | 1085.5 |
| First key | 1112.5 | 1140 |
| History response | 1420 | 1597 |
| History frame | 1511.5 | 1718 |
| Reload frame | 267 | 370 |

The bot request improved in every pair (B 113-495 ms vs A 1495-2426 ms).
Initial entry was **not** consistently faster. One B fixture took 3507 ms
to show input, before the catalog request started. In the reverse repeat
input medians were 1298 vs 1042 ms. Only 10/12 A and 8/12 B windows typed
before the history response. The first-entry variance remains unresolved.

## Verification

190 distinct Python checks (149 plus 43, including two repeated route tests),
163 Vitest checks and 52 Expo Jest checks passed. Expo type check passed.
Isolated Vite build passed with a large-chunk warning. Python test sandbox
reported a blocked socket bind, not a test failure. Browser integration passed
again after SDK deferral. No active lab processes or temporary PostgreSQL
PID files at the final check. Stopped fixture directories were retained.
