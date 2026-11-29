# A11 Benchmark Pack

Обновлено: 2026-11-29. Этот документ описывает воспроизводимый measurement pack для PR #105. Он не является разрешением на запуск платного benchmark, merge, deploy или production-миграции.

## Состав

| Файл | Назначение | SHA256 |
| --- | --- | --- |
| `a9-artifacts/bench_intel_corpus.json` | frozen corpus, 205 сценариев: dev 140, holdout 65 | `0fb9a10337585f13afa0635095a3f20e932f1aa20c2bc245489c42c777658841` |
| `a9-artifacts/bench_seed.py` | синтетический contour: users, directory, tasks, KB, announcements, files | `493900202b2618ae442a69220d8efb03f45256dc37ed221ee979958d9c9c0c97` |
| `a9-artifacts/bench_corpus_gen.py` | генератор/источник корпуса для аудита разметки | `75fea9e6d7e58ebcb78112fd3e813a4d4b93c8c19e7a5b85f3adb9f2e3307248` |
| `a9-artifacts/a9_real_run.py` | real-provider end-to-end harness with budget guard integration | `bdaecf666a925685af788f6830d427e4762474df7a8150729333c2d0fe41e973` |
| `a9-artifacts/bench_budget.py` | deterministic conservative spending guard for paid benchmark calls | `8987133dd4080478a38b40efaca4c5c746c63942cb2c402d973d39da3a2ed593` |

Важно: `meta.version` внутри corpus остаётся `a11-v12` по историческим причинам, но SHA256 файла совпадает с финальным hash `0fb9a1033758...`, который прежний отчёт называл corpus v13. Сам файл не редактируется только ради номера версии, чтобы не разрушить сравнимость hash.

## Принципы безопасного запуска

1. `--env` больше не имеет implicit default на соседний checkout. Provider keys и test-contour settings загружаются только из явно указанного dotenv файла.
2. Нельзя использовать production `.env`, если он содержит подключения к реальным confidential external systems.
3. Синтетический contour покрывает пользователей, справочник, задачи, KB, объявления и файлы. ITINVENT SQL, Exchange, AD и 1C не seed'ятся. Сценарии с такими external dependencies должны использовать отдельно approved isolated contour или честно классифицироваться `BLOCKED`; они не должны silently читать production data.
4. `--seed-only` выполняет только локальную подготовку sqlite contour и manifest; paid/provider calls не выполняются.
5. Полный benchmark запускается только после approval численного бюджета, provider/model и immutable run configuration. Harness-level token/call caps являются обязательной частью approved configuration; budget approval без technical spending guard недостаточно.
6. Единственный approved paid harness для A11 — `a9-artifacts/a9_real_run.py` с mandatory caps и explicit artifact path. Legacy/live benchmark scripts в `WEB-itinvent/backend/scripts/` и `documentation/technical/ai-architecture-audit/experiments/` не являются approved paid benchmark entry points; они fail-closed, пока оператор осознанно не задаст `AI_UNGUARDED_BENCHMARK_ACK=I_ACCEPT_UNGUARDED_PAID_CALLS` для non-evidence diagnostic.

## Локальная проверка pack без платных вызовов

Выполнено после fail-closed hardening на текущем candidate diff; exact commit SHA фиксируется отдельно после commit/push:

```powershell
python documentation\technical\ai-architecture-audit\a9-artifacts\a9_real_run.py `
  --label seedcheck --seed --seed-only --out .codex_tmp\a11_seedcheck.json
```

Результат: PASS, manifest записан, `scenarios=205`, `provider_calls=0`, `env_keys_loaded=0`, corpus hash совпадает с таблицей выше. Проверка затрагивает только временную sqlite DB в `%TEMP%`.

Дополнительно:

```powershell
python -m py_compile `
  documentation\technical\ai-architecture-audit\a9-artifacts\a9_real_run.py `
  documentation\technical\ai-architecture-audit\a9-artifacts\bench_seed.py `
  documentation\technical\ai-architecture-audit\a9-artifacts\bench_budget.py `
  documentation\technical\ai-architecture-audit\a9-artifacts\bench_corpus_gen.py
```

Результат: PASS.

## Draft full-run configuration

Не запускать до budget approval. Конфигурация фиксируется заранее и не меняется после начала измерения:

```powershell
python documentation\technical\ai-architecture-audit\a9-artifacts\a9_real_run.py `
  --label final_holdout --split holdout --seed `
  --env <approved-bench-env-file> `
  --provider <approved-provider> `
  --jev 0 `
  --a9 off `
  --set AI_READ_FAST_PATH_ENABLED=0 `
  --set AI_RUN_RESULT_REUSE_ENABLED=0 `
  --set AI_COMPACT_SPECS_ENABLED=0 `
  --max-input-tokens 3750000 `
  --max-output-tokens 330000 `
  --max-llm-calls 600 `
  --budget-input-per-call 128000 `
  --budget-output-per-call 4096 `
  --out <approved-artifact-path>
```

Затем тем же immutable config:

```powershell
python documentation\technical\ai-architecture-audit\a9-artifacts\a9_real_run.py `
  --label final_dev --split dev --seed `
  --env <approved-bench-env-file> `
  --provider <approved-provider> `
  --jev 0 `
  --a9 off `
  --set AI_READ_FAST_PATH_ENABLED=0 `
  --set AI_RUN_RESULT_REUSE_ENABLED=0 `
  --set AI_COMPACT_SPECS_ENABLED=0 `
  --max-input-tokens 8750000 `
  --max-output-tokens 770000 `
  --max-llm-calls 1400 `
  --budget-input-per-call 128000 `
  --budget-output-per-call 4096 `
  --out <approved-artifact-path>
```

Первый approved benchmark arm по-прежнему явно использует `--jev 0` для сопоставимости с owner matrix. `--jev 1` больше не является технически неучтённым spend: raw System One HTTP attempts включены в тот же token/physical-call guard. Это не является quality approval JEV routing; если владелец выберет JEV как production candidate, всё равно нужен отдельный качественный verdict по routing и явное включение JEV spend в budget envelope.


Budget scope и enforcement boundary:

- все три caps input/output/calls обязательны для paid run; caps выше являются **per-process caps для каждого split**. Их сумма равна campaign envelope `12.5M input / 1.1M output / 2000 physical completion/decision calls`; неиспользованный остаток одного split не перераспределяется без нового owner approval;
- guard встраивается в physical OpenAI-compatible `chat.completions.create` boundary, поэтому transient retries, strict-schema fallback, streaming/plain fallback, memory/planner/summarizer и vision/text calls через тот же SDK учитываются как отдельные physical attempts;
- для streaming usage accounting завершается после consumption stream; interrupted/closed stream conservatively сохраняет полную reservation;
- missing/zero prompt или completion usage считается missing и не превращается в бесплатный zero-cost call;
- guard mutations и durable sidecar ledger `<artifact>.budget.json` writes защищены process-local locks; initial zero ledger записывается до первого paid attempt, ledger записывается до/после physical attempts, artifact/ledger writes атомарны и fsynced. Ledger содержит `budget_run_id` и `config_fingerprint`; pre-existing artifact/ledger без `--resume 1` отклоняются, missing/corrupt/mismatched artifact или ledger при resume является hard refusal, `--resume 1` также отклоняется при изменении effective configuration fingerprint/caps/reservation bounds или если предыдущий run уже tripped budget;
- paid run требует clean exact-SHA worktree и explicit approved `--out` outside the worktree или в ignored `.codex_tmp/artifacts` path; inherited provider/model/routing environment variables scrubbed, later dotenv rehydration отключён, cross-provider fallback variables отклоняются, endpoint validation использует exact HTTPS host `/api/v1` без userinfo/query/port, а `--set` разрешает только non-sensitive `AI_*` flags и отклоняет credentials/model/provider/URL/JEV overrides;
- raw JEV/System One `POST /systemone` attempts interceptируются отдельно от OpenAI SDK без double-counting; retries считаются physical attempts, HTTP/transport failures conservatively сохраняют reservation, missing/zero usage заряжается conservative bound. Для paid `--jev 1` explicit `--jev-provider`, `JEV_API_KEY` и `JEV_BASE_URL` обязательны, поэтому mixed main/JEV provider topology может быть измерена только как явно approved configuration. `--set` по-прежнему запрещает JEV overrides, поэтому routing configuration контролируется только explicit `--jev`/`--jev-provider`.

## Новые aggregate fields

Harness теперь дополнительно пишет `aggregate.quality`:

- `pass_rate_all_scenarios` — PASS / все сценарии; BLOCKED и NO_CHECK не являются PASS;
- `pass_rate_scored_scenarios` — PASS / (PASS+FAIL+PARTIAL), чтобы видеть качество измеримых сценариев отдельно от blocked contour;
- `scored_scenarios`, `blocked_scenarios`, `no_check_scenarios`.

Эти поля введены до следующего measurement campaign и не являются post-hoc изменением критериев. Production GO по-прежнему невозможен при unresolved BLOCKED в критических сценариях.

## Что не входит в pack

- raw `real_run_*.json` outputs из PR #74;
- `_fc2_*`, `_fd2_*`, `_fh2_*`, `_smk_*` logs;
- ad-hoc root `_*.py` probe/patch scripts;
- secrets, connection strings, реальные персональные данные;
- production configuration values.

## Текущий статус

Pack подготовлен для review и воспроизводимого запуска, но full benchmark всё ещё **BLOCKED** до:

1. approval численного бюджета/provider/model;
2. approved isolated contour для external-dependent сценариев или осознанного BLOCKED verdict;
3. точного final SHA после commit pack;
4. explicit decision по JEV/routing configuration.
