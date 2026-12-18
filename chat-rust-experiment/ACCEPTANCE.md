# Decision gates: entire HUB-IT chat backend

Scope: replacing the chat backend behind the existing web/WebView2 and Expo clients, **not** porting unrelated HUB-IT services. Python is the reference for observable behavior, not a mandated internal design. This is an experimental decision gate, not a release approval. See `ACCEPTANCE_RESULTS.md` for measured outcomes.

## Rules set before the workload

- A missing required route, incorrect access decision, lost acknowledged message, incorrect durable recipient, or incompatible recovery is enough to reject a full replacement. No weighted average may cancel it out. A found route is not a passing contract.
- Each engine gets unique rooms and an authenticated synthetic directory. Fresh disposable local PostgreSQL only, with `fsync` and `synchronous_commit`; no project `.env`, providers, IIS, shared DB, production processes or credentials. The Python reference regression suite instead uses its own copied SQLite fixtures. Don't combine its results with the live PostgreSQL tests.
- Exercise the actual mounted Python HTTP surface from OpenAPI plus WS registrations in mounted routers. Inventory by **method + path**, including source module. Do not count `/health/ready` as the public chat health contract. Static dispatch/registration indicates presence, not compatible payloads, error mappings, events, jobs or ACL. Integrations mounted outside this router are extra obligations.
- Independent user workflows keep running on a failure. Separate absence, behavior failure, reference/harness problems, untested release conditions and accepted performance. Red command exits for required parity failures are intentional.
- Writer bursts: 8, 32 and 200 **different authenticated authors**, one simultaneous request each, no speculative retries. Compare writing to one room vs. one room per author. All rooms at a given width have *the same members*, so push obligations do not shrink on the separate-room path. Two rounds per topology/width/engine, engine order P/R/R/P. These are short, cold-client admission/spike tests, not a sustained capacity number. A success requires every HTTP ACK, correct committed ID/body/author/client ID/sequence, contiguous per-room ordering, exactly one delivery intent and the exact set of push recipients. Preserve unsuccessful bursts, don't rank their successful latencies against complete runs.
- App failure/recovery: begin with 32 subscribed sockets; all must receive an anchor message. Terminate **only the newly spawned app process** immediately after the second ACK, keep PG running, start exactly one replacement with the same data. Reconnect all 32 in parallel; read the delta after the anchor, retry the last client ID and send a new live message. Assert every cursor, live message, sequence, durable intent and recipient job. Run P->P, R->R, R->P (rollback) and P->R. This doesn't guarantee the kill hit a specific worker instruction. Only delivery-state pollers are enabled; no external push dispatcher.
- DB outage: validate the cluster directory and port, stop that fixture PG with its app still running, attempt one write, restore PG without restarting the app, then retry the same client ID. An ACK while PG is down, a lost earlier ACK, or duplicate durable effects rejects the test. Record actual failure status; a denial is not necessarily an ideal availability/error contract.
- Recovery diagnostics: keep first-wave HTTP statuses. Retry a transient 429/503 once; never count an initial failed request as successful on the first try. After reconnect, allow the final pre-crash message to appear once on the live stream as well as in history (identical ID/sequence/body), followed by exactly the new message. Record raw live sequence shapes. `--expired-claim` simulates the stale interval by aging only abandoned `processing` rows in the test room while neither writer is running; it does not force delivery, requeue rows or change the timeout in the service. An unexpired claim missing in a short window is not permanent loss.
- Follow-up to the failing shared-room burst: `admission` isolates one configuration knob on Rust, 200 authors in one room. Run 2000/10000/10000/2000 ms write-admission timeouts with the same SQL, durability, credentials, feature set and push oracle; capture error detail and latency. This sensitivity check is separate from the original A/B and never changes its verdict.

## Gate map

| Area | Current executable coverage | Additional gate before a full switch |
| --- | --- | --- |
| User-facing contracts | Inventory; list/bootstrap, anchored history, reply/hydration, edits/deletion, search, read, reactions, group creation, forward, scheduling, folder creation/assignment and private folder reads on real HTTP | All declared operations, required fields/nullability, pagination, Unicode, validation errors, reused IDs and actual client contract suites |
| Auth and privacy | Authenticated nonmember/anonymous denial, author and private-folder boundary; existing JWT/device/session Rust contracts; previous restricted viewer/preference checks | Group/admin hierarchy, membership changes on open sockets, live revocation across processes, web cookie refresh, mobile trust, independent security review |
| Media and integrations | Real upload session/chunk replay, catalog/config and disabled-provider responses for calls, AI, tasks, push and stickers; Python regression gate | Resumed upload through final download/hash/ACL, previews, provider sandbox at-most-once effects, scheduled firing, task canvas, office, calls, AI and mobile push; no real provider sends as part of this lab |
| Consistency | Per-room sequence, same-ID retry, atomic intents, receipt ordering, push recipient checks; existing native legacy/schema/store tests | Concurrent mutations + membership changes, stale leases/reclaim and mixed-version job compatibility for all supported message kinds |
| Reliability and rollback | Socket and process restart, cross-engine DB readability/writability, DB outage, native queue/slow-reader tests | Backup/restore rehearsal, DB crash/failover, crash at deterministic commit/claim boundaries, multi-node relay, provider retry, fanout isolation with real slow sockets and rolling drain/fencing |
| Performance and operations | Prior frozen paired 8/50/200-peer evidence + push-matched fanout; new shared/separate writer bursts; Windows release binary and native suites | Sustained offered-load ramp, long history, higher fanout up to hardware limit, 24h soak, optimized Python baseline, operational monitoring/SLOs, remaining Windows packaging/ACL and multi-node gates |

Expensive release-only gates are not needed to prove a **NO** when ordinary product functions are demonstrably missing. Conversely, a positive rewrite or cutover recommendation requires closing them; do not report them as passes. Production load targets and provider test tenants remain separate from local synthetic workloads.

## Commands

Run from the repository root:

```powershell
python -I -B chat-rust-experiment/acceptance.py contract
python -I -B chat-rust-experiment/acceptance.py recovery
python -I -B chat-rust-experiment/acceptance.py recovery --expired-claim
python -I -B chat-rust-experiment/acceptance.py db-outage
python -I -B chat-rust-experiment/acceptance.py native
python -I -B chat-rust-experiment/acceptance_python_gate.py
python -I -B chat-rust-experiment/acceptance.py writers
python -I -B chat-rust-experiment/acceptance.py admission
```

Run `writers` on an otherwise idle lab; do not overlap other tests or builds with it. Each command uses a new `.codex_tmp/group-ab-*` directory and prints its location. `acceptance.json` contains synthetic measurements/statuses, not tokens. For `native`, compile the workspace tests with `cargo test --offline --locked --release --workspace --all-targets --no-run --message-format=json` against the experiment manifest and `.codex_tmp/chat-rust-accept-target`; store the JSON list of `compiler-artifact.executable` paths with `profile.test == true` at `test-binaries.json` in that target. The suite then runs them serially with `CHAT_RUST_TEST_DATABASE_URL` from its own fresh cluster; skipped DB setup is not evidence.
