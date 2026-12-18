# Chat Rust V2 — BENCHMARKS

Статус: R0 baseline partly fixed; Rust benchmark не начат. Этот журнал не содержит production-замеров. Все нагрузочные сценарии — только isolated PostgreSQL/test DB.

## Baseline environment

| Параметр | Значение |
|---|---|
| Host OS | Windows x64 |
| Python | 3.12.10 |
| pytest | 9.2.0 |
| Rust | 1.100.1 stable, target `x86_64-pc-windows-msvc` |
| Cargo | 1.100.1 |
| MSVC | Build Tools 2022 installed; VC tools 14.44.35207; Windows SDK установка в процессе после ошибки `kernel32.lib` |
| Source SHA baseline | `7e9431b9f44ce311610a72f6dc3c2fdbe9f3f10f` |
| Worktree | `C:\Project\HUB-IT-chat-rust-v2` |

## Executed checks

### Python behavior smoke/baseline — PASS

Command:

```powershell
pytest -q tests/test_e2e_chat_flow.py tests/test_e2e_chat_reader_compatibility.py tests/test_chat_ws_session_lifecycle.py tests/test_chat_realtime_fanout_efficiency.py --durations=10
```

Result: **35 passed, 1 skipped, 4 warnings in 45.77s**.

Slowest:

- `test_employee_link_resolves_exact_unique_email_and_reuses_dialog`: 6.93s
- `test_chat_send_read_and_access_denial_flow`: 3.63s

Limitations: SQLite fixture; proves behavior, not PostgreSQL row-lock/commit/concurrency/performance.

### Rust compile — IN_PROGRESS / first failure diagnosed

Command:

```powershell
cmd /c 'call "C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\VC\Auxiliary\Build\vcvarsx86_amd64.bat" >nul && "%USERPROFILE%\.cargo\bin\cargo.exe" test --all-targets'
```

First result: FAIL before project compilation, build scripts cannot link: `LNK1181 cannot open kernel32.lib`. Diagnosis: VC tools installed, but Windows SDK import libraries absent. Action: installing `Microsoft.VisualStudio.Component.Windows11SDK.22621` through Build Tools installer. Do not treat scaffold as verified until this passes.

## Documented prior isolated PostgreSQL benchmark (not re-executed here)

Source: `CHAT_DB_RELEASE_READINESS.md`; disposable PostgreSQL 16.15, fsync/sync commit on, legacy public routing, 3x200 measured sends per level, 2400 sends, uniqueness/contiguous seq/one intent validated.

| Scenario | p50 | p95 | p99 |
|---|---:|---:|---:|
| 1 sender HTTP ACK, atomic intent | 14.019 ms | 16.396 ms | 18.705 ms |
| 4 senders one conversation HTTP ACK, atomic intent | 54.472 ms | 64.775 ms | 108.517 ms |

Limitations: in-process HTTP, stubbed user directory, no full production auth/network/fanout; raw runner/artifacts absent in checkout. Must be regenerated before A/B/C decisions.

## Planned fair A/B/C matrix

Arms:

- A current Python, exact production-like topology where practical;
- B optimized Python only if a measured defect justifies a bounded reversible fix;
- C Rust release build, same DB/schema/durability/topology/auth cost.

Workload layers:

1. core capacity: 100/500/1000/5000 concurrent WS if stand allows; 10/100/1000 msg/s; group fanout 10/100/500; hot conversation vs distributed conversations;
2. lifecycle: burst, reconnect storm, slow consumer, duplicate sends/ACK loss, DB outage/restart, worker crash/reclaim, concurrent edits;
3. history/read: latest/before/after/bootstrap, cold/warm cache, synthetic 1M-message history;
4. long soak: 24h only as separate gate.

Metrics mandatory: p50/p95/p99 time-to-ACK, time-to-recipient-visibility, history, reconnect, CPU/RSS, connections, query count/time, locks, pool wait, event-loop/task lag, queue depth, throughput, errors/loss/duplicates. Separate commit/seq claim/lock hold/relay publish lag/outbound socket write.

Correctness invariant checks during every run: exactly one accepted logical send, contiguous per-conversation sequence, no duplicate IDs/client ids, exactly one durable delivery intent, per-conversation recipient ordering, no silent durable drops, final DB counts, close/error distribution.

## Current decision gate status

No performance decision can be made. Rust skeleton is not yet compiled or comparable. Prior Python evidence proves hot-conversation serialization cost but does not prove Rust necessity or production bottleneck.


## Rust functional verification update — 2026-11-28

These are correctness gates, not performance measurements:

- `cargo fmt` applied.
- `cargo clippy --all-targets -- -D warnings`: PASS.
- `cargo test --all-targets -j 2` with `CHAT_RUST_TEST_DATABASE_URL` pointing to isolated PostgreSQL: PASS, aggregate **17 passed / 0 failed** (including one DB-backed auth contract integration test).
- `cargo build`: PASS.
- Live functional smoke against isolated PostgreSQL: three cursor pages, no duplicates/overlap; validation/cursor/auth statuses as documented in STATUS.md.

No latency/throughput benchmark is claimed. A/B/C performance comparison remains NOT_STARTED.
