# Assistant MCP Load Test

## Goal

Изолированно нагрузить server-side read-only MCP endpoint `POST /api/v1/assistant/mcp` и понять:

- latency/throughput при ladder `1/5/10/25/50/100` виртуальных пользователей;
- влияние per-user concurrency limit (2), tool rate limit (30 вызовов/мин), batch limit (4);
- очередь и saturation dedicated `ai-tool` executor (`in_flight`, queue estimate, leaks, rejects);
- fairness между пользователями;
- поведение при смешанной нагрузке MCP + обычный Hub HTTP + server-AI endpoint;
- cooperative cancellation через `notifications/cancelled` и client disconnect;
- recovery после нагрузки: executor возвращается к нулю, probe-запросы снова успешны, RSS не растёт аномально.

## Safety model

`scripts/loadtest_assistant_mcp.py` не использует production:

- поднимает отдельный disposable backend subprocess на `127.0.0.1` и случайном свободном порту;
- использует минимальное FastAPI-приложение только с assistant/MCP/Hub routers, без production PM2/IIS и без фоновых sync/worker loops;
- по умолчанию создаёт новую SQLite app/chat runtime DB во временной директории `.codex_tmp/loadtest-assistant-mcp/run-*`;
- создаёт только synthetic users (`mcp_load_u0001...`), sessions, tasks и announcements;
- подменяет OpenRouter/OpenCode вызовы deterministic in-process stub внутри disposable child process;
- останавливает child process после прогона; не меняет `.env`, PM2, IIS, production DB или production processes;
- перед выходом удаляет owned state dir, если не передан `--keep-state`.

Это функциональная модель endpoint'а, а не проекция production PostgreSQL/SQL Server performance.

## Quick smoke

```powershell
python scripts\loadtest_assistant_mcp.py `
  --ladder 1 `
  --duration-sec 3 `
  --warmup-sec 0.5 `
  --cooldown-sec 0.5 `
  --tasks-per-user 1 `
  --announcements 1 `
  --request-timeout-sec 5 `
  --keep-state
```

State dir печатается в выводе. Основные артефакты:

- `report.json` — machine-readable report;
- `report.md` — человекочитаемая сводка;
- `backend.stdout.log` / `backend.stderr.log` — лог disposable backend;
- `app.sqlite3` — synthetic runtime DB.

## Default ladder run

```powershell
python scripts\loadtest_assistant_mcp.py `
  --duration-sec 20 `
  --warmup-sec 2 `
  --cooldown-sec 2 `
  --parallel-calls-per-user 1 `
  --think-time-ms 2000 `
  --profile mixed `
  --report-json .codex_tmp\assistant-mcp-load-report.json `
  --report-md .codex_tmp\assistant-mcp-load-report.md
```

По умолчанию ladder: `1,5,10,25,50,100`. Для каждого уровня создаются **новые** synthetic users, чтобы fixed-window лимит 30 tool calls/minute одного уровня не искажал следующий. Для исследования именно повторного использования одних и тех же пользователей есть `--reuse-users-across-levels`.

`--think-time-ms 2000` выбран так, чтобы baseline не превращался в чистый тест rate limiter'а. Для pressure-теста лимитов осознанно уменьшайте think time или увеличивайте `--parallel-calls-per-user`; HTTP 429 тогда является ожидаемым результатом и классифицируется отдельно.

## Profiles

### MCP-only

```powershell
python scripts\loadtest_assistant_mcp.py --profile mcp-only --ladder 1,5,10 --duration-sec 15
```

### Mixed MCP + ordinary Hub HTTP + server AI

Default profile — `mixed` с весами `0.70/0.15/0.15`:

- MCP `tools/call`: в основном `hub_office_tasks_search`, иногда `hub_office_announcements_list`;
- ordinary HTTP: `GET /api/v1/hub/tasks` с normal access token;
- server AI: `POST /api/v1/assistant/llm/v1/chat/completions` с grant token, но provider заменён local stub.

Веса меняются через `--mcp-weight`, `--http-weight`, `--ai-weight`.

## Queue saturation / slow tool fault injection

SQLite reads обычно слишком быстрые, чтобы стабильно увидеть очередь или cancellation race. Для fault injection есть:

```powershell
python scripts\loadtest_assistant_mcp.py `
  --ladder 10,25 `
  --duration-sec 15 `
  --parallel-calls-per-user 2 `
  --think-time-ms 250 `
  --tool-delay-ms 1200 `
  --profile mcp-only
```

`--tool-delay-ms` — это **harness-only cooperative delay** в `office.tasks.search` внутри disposable child. Он не существует в production runtime и нужен только чтобы инструмент жил достаточно долго для наблюдения `ai_tool_executor_stats()`, slot occupancy и cancellation.

Смотреть в `report.json`:

- `resource_timeseries[].executor_in_flight`;
- `resource_timeseries[].executor_running_est` / `executor_queued_est`;
- `resources.executor.max_in_flight`, `max_leaked_now`, `final.rejected_total`;
- `resources_by_level.<users>.max_executor_in_flight`;
- `mcp_active_total` / `mcp_active_max` для per-user concurrency slots.

`in_flight` в registry включает running + queued calls; estimate в отчёте вычисляется как `max(0, in_flight-workers)` и не является точным внутренним счётчиком queue.

## Cancellation storm

```powershell
python scripts\loadtest_assistant_mcp.py `
  --ladder 1 `
  --duration-sec 5 `
  --profile mcp-only `
  --tool-delay-ms 1200 `
  --cancellation-storm `
  --cancellation-users 10 `
  --cancellation-parallel-per-user 2 `
  --cancellation-mode both `
  --cancel-after-ms 150
```

Modes:

- `notify` — JSON-RPC notification `notifications/cancelled` с тем же `requestId`;
- `disconnect` — клиент abort'ит HTTP request без notification;
- `both` — чередование по пользователям.

Для storm выделяются отдельные synthetic users, поэтому ladder не тратит их 30/minute budget. В report смотрите `cancellation.stages.cancel_target.error_details`:

- `tool_cancelled` — cooperative cancellation дошла до tool checkpoint;
- `client_aborted` — клиент разорвал запрос; сервер может обнаружить disconnect асинхронно;
- `ok` при раннем завершении — допустимая race truthfulness: вызов успел завершиться до отмены;
- `tool_timeout` / client timeout — saturation или не-cooperative blocking path, требует разбора.

Cancellation кооперативная: Python harness не обещает мгновенное уничтожение blocking thread. Поэтому важно также `resources.executor.final.in_flight == 0`, `leaked_now == 0` и успешные recovery probes.

## Optional local PostgreSQL test DB

Можно проверить PostgreSQL-specific путь только против **local test DB**:

```powershell
python scripts\loadtest_assistant_mcp.py `
  --database-url "postgresql://user:password@127.0.0.1:5432/hub_it_mcp_loadtest" `
  --allow-test-db-ddl `
  --ladder 1 `
  --duration-sec 5
```

Скрипт отклоняет non-local database host. `--allow-test-db-ddl` разрешает существующий dev `create_all` путь только для явно указанной loopback test DB. Не используйте production URL и не передавайте реальные секреты в shell history/логи; предпочтительно создать временную локальную БД с ограниченным пользователем.

## Reading the report

Ключевые поля `report.json`:

| Field | Meaning |
|-------|---------|
| `levels[]` | requests, attempted/successful tool calls, errors, throughput, p50/p95/p99, Jain fairness per ladder level |
| `stages` | latency/error breakdown by `mcp_tools_call`, `http_hub_tasks`, `server_ai_completion`, MCP handshake stages |
| `fairness` | per-user successful requests/latency и Jain index; 1.0 означает равномерное распределение успешных вызовов |
| `resources` | RSS/CPU disposable backend process и final/max executor state |
| `resource_timeseries` | time series phase/level, executor occupancy, MCP per-user slots, RSS/CPU |
| `cancellation` | storm outcomes separate from steady-state ladder measurements |
| `recovery.samples` | post-load MCP + ordinary HTTP probes |
| `limitations` | explicit caveats; не игнорируйте их при capacity выводах |

HTTP 429 не считается автоматически дефектом: это server-enforced contract rate limit. Для capacity analysis отдельно смотрите `measurement_tool_calls_attempted` и `measurement_tool_calls_successful`.

## Checks

Fast helper tests:

```powershell
pytest -q tests\test_loadtest_assistant_mcp.py -m "not slow"
```

Полный CLI smoke с disposable backend (медленный, обычно около минуты на Windows из-за реального import/startup backend modules):

```powershell
pytest -q tests\test_loadtest_assistant_mcp.py -m slow
```
