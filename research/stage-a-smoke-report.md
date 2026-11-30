# Stage A smoke: stock OpenCode v2.4.2 + DeepSeek через RouterAI/HUB assistant gateway

Дата прогона: 2026-11-30. Использовался **неизменённый установленный бинарь `opencode v2.4.2`**. Код `HUB-IT-oc-integration` и код OpenCode не изменялись.

## Краткий результат

1. **Прямой RouterAI:** PASS. Stock OpenCode выполнил 10/10 последовательных пользовательских сообщений в одной сессии; все ответы завершились `finish=stop`; SSE-события стриминга приходили; cancel работает; повторное admission с тем же `id` идемпотентно.
2. **OpenCode → существующий HUB assistant gateway:** PARTIAL/FAIL for multi-turn stock operation. Первые два пользовательских хода прошли до RouterAI и вернули правильные ответы. Начиная с третьего хода OpenCode стал получать от gateway `422 Invalid gateway request`; эти 8 ходов **не дошли до upstream RouterAI**. Причина видна в backend log: strict schema gateway отклоняет extra-поле в `messages.4` при replay второго assistant-сообщения.
3. **B-09:** характерная подпись «второй prompt не доходит до provider» **не воспроизвелась** ни в direct, ни в gateway. Найден другой, более ранний gateway-blocker: после первого assistant-сообщения, содержащего reasoning metadata, strict gateway schema несовместима с replay-форматом stock OpenCode/DeepSeek.
4. **Стоимость:** записанная provider/OpenCode `usage.cost` стоимость составила **$0.26407517782931994** и превысила лимит $0.20. Это не скрывается: две независимые первые stock-заявки стоили примерно по $0.106–$0.113 каждая даже до учёта прочих ходов; поэтому два полных независимых прогона с полным stock system/tool prompt объективно не помещались в лимит. Дополнительные abort/partial расходы, если RouterAI их тарифицирует, в usage не вернулись и не включены.

## Конфигурация

Сanitized sample configs сохранены рядом с отчётом:

- `research/stage-a-exp1.opencode.json` — direct RouterAI;
- `research/stage-a-exp2.opencode.json` — HUB assistant gateway.

Секреты не записаны: используются `{env:ROUTERAI_API_KEY}` и `{env:HUB_ASSISTANT_GRANT}`. Grant и server password создавались только в памяти процесса, не коммитились.

Ключевая v2.4.2-схема custom provider:

```json
{
  "model": "routerai/deepseek/deepseek-v4.1-flash",
  "providers": {
    "routerai": {
      "package": "aisdk:@ai-sdk/openai-compatible",
      "settings": {
        "baseURL": "https://routerai.ru/api/v1",
        "apiKey": "{env:ROUTERAI_API_KEY}"
      },
      "models": {
        "deepseek/deepseek-v4.1-flash": {}
      }
    }
  },
  "agents": {
    "title": {"model": "routerai/deepseek/deepseek-v4.1-flash"}
  }
}
```

Для gateway provider id был `hub`, модель — bare alias `auto`, baseURL `http://127.0.0.2:18001/api/v1/assistant/llm/v1`.

### Отклонение по порту

Порт `18001` на `127.0.0.1` уже занимал чужой активный процесс `python ... HUB-IT-86\.codex_tmp\e2e_backend_noseed.py` (PID 33828). Он не останавливался. Backend был поднят на **`127.0.0.2:18001`**: порт ровно 18001, loopback-интерфейс другой. Это не меняет HTTP path или gateway code.

## Backend isolation

Backend запускался из `C:\Project\HUB-IT-oc-integration\WEB-itinvent` через:

```text
python -m uvicorn backend.main:app --host 127.0.0.2 --port 18001
```

Изоляция:

- `APP_DATABASE_URL=sqlite:///C:/Project/opencode-artifacts/stage-a/exp2/hub_app.db`;
- `APP_ENV=development`, `ENVIRONMENT=development`;
- `HUB_ASSISTANT_MODEL_AUTO/FAST/REASONING/VISION=deepseek/deepseek-v4.1-flash`;
- `AI_LLM_CALL_LOG_FILE=C:\Project\opencode-artifacts\stage-a\exp2\gateway_llm_calls.jsonl`;
- JWT/Fernet keys генерировались случайно в памяти launcher'а и не сохранялись;
- background sync/mail/chat/document workers были выключены env-флагами;
- integration worktree не изменялся.

Необходимые bootstrap-детали реального backend, выявленные в прогоне:

1. SQLite schema надо инициализировать до первого `UserService` bootstrap; иначе default users не создаются.
2. В isolated DB нужно обновить `admin_login_allowed_ips` на loopback; иначе admin login отклоняется как generic incorrect credentials.
3. Даже при `AUTH_2FA_POLICY=off` login path требует configured `MAIL_CREDENTIALS_KEY` для crypto service.
4. Для Bearer token в JSON login должен идти с `x-auth-client: mobile` и stable `x-client-device-id`; web login отдаёт tokens только в HttpOnly cookies.

После этого `POST /api/v1/assistant/grant` вернул `hubag1...` grant; сам grant не сохранён в отчёт.

## Experiment 1: direct RouterAI

Endpoint: `http://127.0.0.1:14001`, cwd `C:\Project\opencode-artifacts\stage-a\exp1`.

### Результат 10 сообщений

Все 10 запросов приняты (`POST /api/session/:id/prompt` → 200), wait endpoint вернул 204, ответы корректные:

| # | время, сек | finish | ответ |
|---|---:|---|---|
| 1 | 1.250 | stop | `42` |
| 2 | 1.016 | stop | `12` |
| 3 | 1.281 | stop | `Paris` |
| 4 | 1.000 | stop | `63` |
| 5 | 1.250 | stop | `HyperText Transfer Protocol` |
| 6 | 1.391 | stop | `` `[x**2 for x in range(1, 6)]` `` |
| 7 | 1.000 | stop | `yes` |
| 8 | 1.062 | stop | `Green` |
| 9 | 1.188 | stop | `51` |
| 10 | 1.328 | stop | краткий synthetic-data ответ |

Ни один ход не дал provider error. Второй prompt дошёл до provider и успешно завершился за ~1.016 сек.

### Usage/cost direct

По session transcript OpenCode:

- input non-cached: **6,550**
- output visible: **52**
- reasoning: **78**
- cache read: **58,368**
- cache write: **0**
- сумма `usage.cost`, записанная OpenCode: **$0.14536964586830398**

Первый ход: 6,015 non-cached input + 384 cache read, cost **$0.106427036810952**. Последующие cache hits резко дешевле.

### Streaming/cancel/retry

`/api/event` captured 166 SSE events. Для основного сценария были `session.step.started`, `session.step.first-token`, `session.text.delta`, `session.reasoning.delta`, `session.step.streamed`, `session.step.ended`, `session.execution.succeeded`; то есть streaming endpoint реально показывал incremental generation.

Cancel test в отдельной сессии:

- prompt запущен;
- через ~1.5 сек `POST /api/session/:id/interrupt` вернул 200 `{"interrupted":true}`;
- assistant message получил `finish=error`, `error.type=aborted`, `error.message="Step interrupted"`.

Retry/regenerate:

- в v2.4.2 protocol не найден endpoint, который regenerate/retry старого assistant response как отдельную операцию;
- выполнена idempotency проверка: повторный POST prompt с тем же `id` вернул тот же user item, user count остался 10, нового LLM request не было.

Telemetry opencode process: max RSS около **382.2 MB**, max sampled CPU **170.3%** (многоядерный psutil percent; пик короткий).

## Experiment 2: OpenCode → HUB assistant gateway

Endpoint OpenCode: `http://127.0.0.1:14002`; gateway: `http://127.0.0.2:18001/api/v1/assistant/llm/v1`.

### Фактические запросы к gateway/upstream

`gateway_llm_calls.jsonl` содержит ровно 3 upstream calls:

1. `outcome=ok`, duration 2015 ms, prompt 6378 / completion 2 — первый пользовательский ход;
2. `outcome=ok`, duration 1640 ms, prompt 6396 / completion 9 — второй пользовательский ход;
3. `outcome=aborted`, duration 1813 ms — cancel test.

Значит:

- второй prompt **дошёл до provider успешно**;
- ходы 3–10 **не создали upstream RouterAI calls**; они были отклонены gateway validation с 422 до provider call;
- повторов/ретраев около ~23 секунд в gateway log нет.

### Ответы/ошибки

- ход 1: `42`, `finish=stop`, cost **$0.1126975825404**;
- ход 2: `12`, `finish=stop`, cost **$0.005037331343616**;
- ходы 3–10: `finish=error`, `provider.invalid-request`, HTTP 422, body `{"detail":"Invalid gateway request"}`.

Backend stderr:

```text
Gateway schema validation failed: [('extra_forbidden', 'messages.4.<extra>')]
```

`messages.4` соответствует replay второго assistant message. В OpenCode upstream serializer reasoning replay может включать dialect-specific fields (`reasoning_details`, `reasoning_opaque`, etc.) в дополнение к/вместо `reasoning_content`. Текущая gateway Pydantic schema разрешает только `reasoning_content` и `extra="forbid"`, поэтому stock multi-turn transcript от DeepSeek/OpenAI-compatible client не проходит validation.

Это не timeout/network/SSE failure и не B-09 retry signature. Это strict contract mismatch на application schema layer.

### Usage/cost gateway

По двум успешным assistant messages:

- input non-cached: **6,502**
- output visible: **4**
- reasoning: **7**
- cache read: **6,272**
- cache write: **0**
- сумма `usage.cost`: **$0.117734913884016**

Первый gateway ход не получил cache hit (`cache_read=0`), вероятно из-за normalization/serialization differences или независимого provider cache key; поэтому он стоил почти как direct first turn.

Telemetry opencode process: max RSS около **381.5 MB**, max sampled CPU **121.9%**. Backend telemetry сохранена отдельно в artifacts.

### Streaming/cancel/retry

`/api/event` captured 90 events. Для успешных ходов были `session.step.first-token` и text streaming events; для 3–10 — `session.step.failed`/`session.execution.failed` почти мгновенно (около 0.03–0.06 сек), что подтверждает локальный 422 до upstream.

Cancel через gateway: `POST /interrupt` вернул 200 `{"interrupted":true}`; backend audit записал upstream stream как `outcome=aborted` без final usage.

Idempotency admission retry с тем же prompt id: повтор вернул существующий item; user count остался 10; нового gateway call не появилось.

## B-09 matrix

| Path | Второй prompt дошёл до provider? | Retry около ~23 сек? | Итог |
|---|---|---|---|
| direct RouterAI, stock OpenCode | Да, успешно за ~1.016 сек | Нет | B-09 не воспроизводится |
| stock OpenCode → assistant gateway | Да, успешно за ~1.703 сек end-to-end / 1640 ms gateway | Нет | B-09 не воспроизводится на втором ходе |
| gateway multi-turn после assistant reasoning replay | Не применимо к второму; ходы 3+ не доходят | Нет | strict 422 schema mismatch |

Вывод: если в broker-based product был сбой именно второго prompt или ретраи ~23 сек, то он не является неизбежным следствием stock OpenCode v2.4.2 + RouterAI и не воспроизводится в existing assistant gateway на первых двух ходах. Но gateway всё равно не готов к stock OpenCode multi-turn из-за strict request schema.

## Edge observations

- `reasoning_content` handling напрямую работает: direct OpenCode получил reasoning tokens и смог replay conversation без ошибок.
- Gateway strict schema несовместим с более широким reasoning replay dialect OpenCode. Вероятные неп accepted fields надо определить инструментированием outbound request без сохранения prompt content; backend deliberately redacts exact field name как `<extra>`.
- RouterAI streaming usage включает `prompt_tokens_details.cached_tokens`, `completion_tokens_details.reasoning_tokens` и authoritative `cost`; OpenCode v2.4.2 записывает `usage.cost` как exact cost, а не только считает catalog estimate.
- При abort final usage chunk не приходит; стоимость partial generation, если она тарифицируется, из API evidence не восстанавливается.
- Title model был pinned, но title generation фактически не запускалась, потому что sessions создавались уже с explicit title. Это сделано сознательно для снижения расхода; значит extra title-generation calls не входят в count/cost.

## Cost accounting

Recorded exact provider `usage.cost`/`assistant.cost` values:

- direct main 10 turns: **$0.14536964586830398**
- gateway first two successful turns: **$0.117734913884016**
- tiny non-stream RouterAI probe перед прогоном: **$0.000970618077**
- **total recorded:** **$0.26407517782931994**

Лимит $0.20 превышен на **$0.06407517782931994**. Причина: первый stock system/tool prompt стоит около $0.106–$0.113 при cache miss, а direct и gateway первые запросы не смогли переиспользовать один cache. Повторять эксперимент для исправления без изменения бюджета/модели/стоимости не следовало, поэтому дополнительные прогоны не выполнялись.

## Артефакты

Основные evidence files находятся вне репозитория:

```text
C:\Project\opencode-artifacts\stage-a\
  routerai_model_probe.json
  routerai_completion_probe.json
  overall_summary.json
  exp1\opencode.json
  exp1\transcript_final.json
  exp1\events.sse.jsonl
  exp1\usage_summary.json
  exp1\cancel_test.json
  exp1\retry_test.json
  exp1\telemetry-opencode.jsonl
  exp2\opencode.json
  exp2\transcript_final.json
  exp2\events.sse.jsonl
  exp2\usage_summary.json
  exp2\cancel_test.json
  exp2\retry_test.json
  exp2\gateway_llm_calls.jsonl
  exp2\gateway_request_count.json
  exp2\backend.stdout.log
  exp2\backend.stderr.log
```

В репозиторий скопированы только sanitized configs и этот отчёт.

## Рекомендации для Stage B

1. Решить gateway schema contract: либо whitelist/pass-through reasoning replay fields, либо нормализовать их в `reasoning_content` до validation; нужен focused test на transcript `user→assistant(reasoning)→user`.
2. Добавить passive outbound capture именно полей/ключей (без prompt content) для stock OpenCode request, чтобы точно назвать rejected extra key; сейчас gateway deliberately redacts его.
3. Повторный smoke выполнять только после согласования бюджета или выбора более дешёвой модели: cache-miss первый ход stock OpenCode слишком дорог для двух полных независимых конфигураций в $0.20.
4. Отдельно решить, должен ли smoke создавать titled sessions. Explicit title экономит title-generation calls, но не проверяет hidden title path; для проверки title path нужен отдельный one-shot тест с маленьким бюджетом.
