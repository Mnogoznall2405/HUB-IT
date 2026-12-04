# OpenCode Web Tools — рабочее состояние

Ветка: `feat/opencode-web-tools`. База: `870d845a9` (`feat/oc-opencode-desktop-integration`). Документ описывает текущую реализацию и не является разрешением на merge/deploy.

## Исследование OpenCode 2.4.3

Проверенная точка upstream: `4e517ca4987fd57daffef1b47dd16c31c165b114` (`release: v2.4.3`). Каталоги патчей исторически называются `v2.4.2`, но собранный shim сообщает версию `2.4.3`; это расхождение именования остаётся эксплуатационным ограничением.

- `websearch` и `webfetch` — встроенные internal tools/plugins. Пустой `plugins: []` не отключает их, поэтому управление выполняется точными permissions/policies.
- Upstream `webfetch` принимает HTTP(S), запрещает credentials в URL, вручную обрабатывает до 10 redirects, принимает textual MIME и преобразует HTML в markdown/text без script/style/noscript/iframe/object/embed. HUB сужает это до публичного HTTPS и нового `ask` на каждый переход.
- Встроенные search providers: Exa, Firecrawl, Parallel, Tavily, TinyFish. OpenCode Go — подписка на модели, не подтверждение доступа к hosted search. Для OpenCode Console hosted search нужен подключённый Console workspace с отдельно включённым Hosted Web Search; такого entitlement в контуре HUB не подтверждено.
- Выбран первый provider: **Exa**. Причина: stock support, независимость от Console enrollment, предсказуемый MCP contract.
- Оценка стоимости: OpenCode Console hosted search — около **$0.01 за successful search**; Exa — ориентировочно **$4–7 за 1000 запросов** до 10 результатов в зависимости от режима. Точная стоимость зависит от текущего тарифа Exa и должна перепроверяться перед production rollout.

## Реализованная архитектура

1. **Stock OpenCode tools/UI сохранены.** OpenCode остаётся владельцем pending `ask`, карточек инструментов, истории, ошибок и отмены. `0014-host-web-permission-actions.patch` убирает web-кнопки из iframe и отключает автоодобрение при employee lockdown. Фактическая строка и два действия находятся рядом с iframe в доверенном документе HUB; отдельного модального окна нет.
2. **Exa proxy находится на HUB backend.** Sandbox вызывает только `POST /api/v1/assistant/websearch/exa/mcp`. Bearer assistant grant добавляется host-side broker injection. Используется единственный режим: **authenticated Exa Hosted MCP** с обязательным серверным платным ключом в `HUB_ASSISTANT_EXA_API_KEY`. Ключ существует только на backend, передаётся upstream только как `x-api-key` и не попадает в URL, sandbox, config, grant, repository, frontend bundle или user settings. Бесплатный режим, альтернативные провайдеры и дополнительные MCP tools не поддерживаются.
3. **Public webfetch идёт через существующий host egress broker.** Разрешён только opt-in public HTTPS GET на 443/tcp без request body. IP literals запрещены; DNS resolution выполняется host-side, неглобальные адреса отбрасываются, socket connect идёт только к validated addresses. Redirects не выполняются host transport; stock tool сам повторяет fetch для каждого redirect, поэтому каждый redirect — отдельное policy decision.
4. **RBAC fail-closed.** Добавлены разрешения `chat.ai.websearch` и `chat.ai.webfetch`. Backend персонализирует `/grant/profile`; Desktop при отсутствии permission, ошибке сервера или malformed profile компилирует disabled runtime (`deny`). Proxy и audit endpoint дополнительно проверяют permission server-side.
5. **Централизованная настройка без новой БД.** Используется существующий `assistant_web` в global app settings: master enabled, webfetch enabled, audit enabled, provider `exa`, timeout 5–60 секунд, response cap 64 KiB–1 MiB, per-user hourly limit 1–500, blocked host suffixes. Admin UI находится в System Settings; сотрудники не могут менять provider/API keys.
6. **Квоты.** Общий PostgreSQL ledger `assistant_web_operations` учитывает разрешённые операции до выхода в сеть: часовые и месячные лимиты на сотрудника и глобально, месячный бюджет websearch по сохранённой оценке стоимости. Admin UI показывает агрегаты по пользователю и инструменту, включая ошибки Exa; оценка не является фактическим списанием средств.
7. **Аудит и актуальность RBAC.** Broker вызывает `/webfetch/policy` только после точного одноразового approval. Backend повторно проверяет grant и permission, сохраняет metadata-only запись и возвращает `operation_id`. Broker не отправляет этот ID внешнему сайту; `/webfetch/audit` записывает результат по тому же ID. `audit_enabled` управляет только дополнительным логированием, а не обязательной регистрацией. Недоступность авторизации блокирует новые запросы; потеря terminal callback после выполнения оставляет durable запись без результата. Полные query/URL не логируются.
8. **DLP first phase.** Host/server блокируют obvious secret-like material, credentials/tokens в query, localhost/internal suffixes, cloud metadata `169.254.169.254` и неглобальные IPv4 в search query. Permission prompt показывает пользователю первичный query/URL. Это не полноценная semantic DLP и не должно таковой считаться.
9. **Skill.** В sealed shim runtime добавлен compact `hub-web-research` skill. Он требует несколько focused queries, чтение источников через webfetch, приоритет официальных источников, сравнение независимых источников, даты/ссылки, jurisdiction/revision checks для legal research и использование document tools для Word/Excel. Shim сам добавляет exact skill allow после deny-all.
10. **Shim validation.** Patch `0004-stock-websearch-proxy.patch` требует consistent exact state: `websearch` только `ask`/`deny`; `websearch=true` допустим только со stock `{provider:"exa"}`; exact Exa `websearch.use`/`integration.use` соответствуют enabled/disabled; broad denies и exactly one `hub` provider сохраняются. `HUB_EXA_MCP_ENDPOINT` подставляется host environment и указывает на HUB proxy.

## Ключевые security invariants

- AppContainer не получает unrestricted network capabilities.
- shell, PTY, arbitrary plugins/MCP, external directory и `integration.connect` остаются запрещёнными.
- Только один model provider `hub`; wildcard Exa/provider permissions отсутствуют.
- Corporate cookies/assistant grants не передаются public websites. На внешний webfetch отправляются фиксированные `accept`/`user-agent` хоста; sandbox-значения заголовков не пересылаются. Grant injection существует только на exact HUB endpoints.
- Backend не доверяет client-supplied identity: audit/quota используют authoritative `grant.user_id`.
- Disabled config, malformed profile, missing permission, provider misconfiguration или отсутствие серверного Exa key приводят к fail-closed behavior. Configured key добавляется только как upstream `x-api-key`, never in URL. Webfetch не зависит от Exa key и продолжает работать при включённой политике.

## Штатное подтверждение

1. В iframe остаётся штатный `ask`. Desktop восстанавливает карточку по разрешённому SSE `permission.asked` либо по штатному `GET /api/session/{id}/permission` после переподключения. `permission.replied`, завершение сессии и смена экземпляра снимают карточку. Ответ `404` удаляет устаревшую карточку, не блокируя следующую.
2. Только действие в верхнем документе HUB с доверенным браузерным событием отправляет `opencode.permissionReply`. Токен iframe связывает экземпляр, но не доказывает присутствие пользователя. Сам iframe не имеет доступа к этой команде; обычный API relay по-прежнему запрещает POST reply. `always` и неизвестные поля отклоняются.
3. Desktop проверяет employee/session generation и ownership. Broker заново читает штатный pending request и сверяет session, request ID, tool и отображённый query/канонический URL. Только после успешной передачи штатного `once` Broker допускает ровно один совпадающий egress. `reject` сохраняет штатную семантику OpenCode: другие ожидающие запросы из того же сообщения могут быть отклонены вместе.
4. Patch `0005-bind-web-permission-to-egress.patch` присоединяет request ID к egress. Broker удаляет внутренний заголовок, сверяет фактическую цель и атомарно расходует короткоживущую запись. Отмена, завершение и отзыв runtime инвалидируют записи. Redirect повторяет весь цикл `ask` и проверки политики; `once` не отменяет DLP, RBAC, сетевые ограничения или лимиты.

Само подтверждение HTTPS-запроса не является подтверждением бизнес-действия. Будущие корпоративные ACT-инструменты могут переиспользовать привязку доверенного пользовательского действия к сессии и сотруднику. ACT сохраняет отдельный серверный `draft/confirm`, замороженный payload, RBAC и идемпотентность. ACT в этом изменении не реализуется.

## Проверки

- Backend web regression на последнем коде: **34 passed, 2 skipped** (`tests/test_assistant_weboperations.py`, `tests/test_assistant_websearch.py`). Расширенный assistant suite ранее на том же срезе: **100 passed, 2 skipped**. Отдельный migration regression для индекса статистики: **1 passed**.
- Изолированный loopback PostgreSQL 17.7: свежая `_test` БД, конкурентная авторизация/terminal transition — **1 passed**. До этого на изолированном PostgreSQL подтверждены одноразовое конкурентное списание квоты, сохранение записей после рестарта и fail-closed поведение при остановленной БД.
- Frontend: `AiAgent` + `opencodeFrameBridge` — **46 passed**; настройки assistant web/admin workspace — **10 passed**. Production-сборка выполнена в изолированный `.codex_tmp/web-lifecycle-build`, не в deploy `dist/`.
- Browser lifecycle check на собранном frontend (1200px и 320px): trusted keyboard/click подтверждение проходит, synthetic click игнорируется, stale 404 переводит очередь к следующему запросу, exact target не создаёт horizontal overflow, authoritative empty snapshot очищает карточку и фокус возвращается в iframe — **PASS**.
- Desktop Release с `HUB_RUN_OPENCODE_SHIM_TESTS=1` и пересобранным authenticated-only shim kit: **2503/2503 passed**. AppContainer tests покрывают stock `websearch`/`webfetch`, `once`, `reject`, cancel во время ask, redirect с новым approval и отсутствие quota side effects без валидного approval.
- Opt-in authenticated Exa proxy test с серверным ключом из локального `.env`: **passed**. Отдельная ограниченная live acceptance через реальный pinned shim, AppContainer broker path, реальную DeepSeek и HUB Gateway: exact approved public query `OpenCode websearch tool documentation`, stock `websearch`, programmatic trusted-path approval `once`, finish `stop`, источники `https://` в результате — **passed**. Ledger записал одну операцию `websearch/succeeded/ok`, HTTP 200, 13968 bytes, estimated cost **$0.007000**. Это внутренняя оценка, не фактическое списание Exa. Два LLM вызова: 6623 и 11071 tokens.

## Независимые ревью

Read-only security и architecture reviews первого среза не нашли blocker/high authorization bypass; выявленный дефект порядка webfetch authorization был исправлен. UX review выявил lifecycle defects, которые затем были закрыты: authoritative empty snapshot, видимый overflow очереди, подтверждение после успешного `once`, retry для recoverable bridge failure, focus restoration и exact-target announcement/focus behavior. Performance review привёл к transient retry для terminal outcome и `authorized_at` index для hourly statistics.

Повторные independent security, architecture и integration reviews запущены на последнем diff. Их отсутствие или таймаут не считается approve. Integration review обязан отдельно подтвердить или опровергнуть merge compatibility с PR #125/#126; предварительная механическая проверка уже показывает реальные конфликты, поэтому green PR Gate этой ветки сам по себе не является доказательством интеграционной готовности трёх PR.

## Ограничения и открытые риски

- Live acceptance выполнена ограниченно: один реальный DeepSeek + stock OpenCode + HUB Broker/Gateway + authenticated Exa search с exact approval. Полная пользовательская матрица ещё не пройдена: нормативные документы, сравнение оборудования, несколько независимых исследований, Word/Excel из веб-источников, live cancel, исчерпание квоты в live GUI, одновременная работа нескольких сотрудников и живые provider 401/429/timeout. Controlled regression fixtures покрывают 401/429/timeout/quota, но не заменяют живую матрицу.
- Approval в live acceptance был отправлен через тот же trusted broker contract программно, а не нажатием мыши вручную в production-like Desktop GUI. Browser check отдельно подтверждает trusted click/keyboard и отказ synthetic click.
- Точная стоимость Exa, provider-side budget exhaustion и живой provider-side HTTP 429 не подтверждены. `$0.007` — configured estimate для одной операции, не фактическое списание. Mock regression подтверждает HTTP 429 passthrough и bounded `Retry-After`; MCP `isError` sanitize проверен отдельно.
- PostgreSQL concurrency/restart/fail-closed подтверждены на изолированном loopback instance. Production PostgreSQL не использовался. Точная интеграционная Alembic цепочка после PR #125/#126 остаётся открытым integration gate.
- `GET /api/v1/assistant/session-binding` возвращает server-attested поколение текущей HUB-сессии. `POST /grant` воспринимает `binding_id` только как проверку ожидаемого состояния; подписанный grant несёт `sg` и `bid`, Desktop сверяет оба через `/grant/binding`. Refresh токенов в той же HUB-сессии не меняет поколение. Новый вход, logout и смена аккаунта отзывают прошлую привязку в текущем Desktop; другие активные HUB-сессии сотрудника не закрываются новой привязкой. Ранее выданные гранты без `sg` не принимаются.
- DLP является heuristic first phase: блокирует очевидные secrets/internal indicators, но не распознаёт произвольные корпоративные данные, документы или персональные данные. Permission prompt и пользовательское подтверждение остаются частью модели. Prompt-injection в прочитанных страницах остаётся inherent web risk.
- Approval capability живёт не более 30 секунд. `/interrupt` и наблюдаемые terminal events отзывают её, но при пропущенном terminal event остаточный риск ограничен только этим коротким окном, exact target и one-time consumption.
- Цель вне контракта fail-closed не получает trusted card; штатная карточка в iframe может остаться без действий до interrupt. Это безопасно, но требует эксплуатационного мониторинга.
- Глобальная quota row сериализует операции одного инструмента. Это осознанная простая correct-by-serialization модель для текущих лимитов; высокий concurrency потребует отдельного доказательства и, возможно, пересмотра схемы без ослабления exact budget/quota semantics.
- Retention/archival policy для `assistant_web_operations` не реализована: удаление audit rows нельзя выбирать unilateral. Orphaned `authorized` rows остаются неуспешными неизвестными outcome и не должны автоматически считаться успешными или повторно расходоваться.
- `.local/.lan/.internal/.intranet/.corp/.home` и configured suffixes блокируются по hostname; корпоративные домены с нестандартными публичными именами нужно явно добавить в `blocked_host_suffixes`.
- Каталог `v2.4.2` для upstream patches не совпадает по имени с фактической версией 2.4.3; требуется housekeeping до release, но не должен маскировать provenance.
- PR #125 конфликтует textual/semantic в `assistant_gateway/router.py`, `tests/test_assistant_gateway.py`, `tests/test_assistant_mcp.py`: там добавлены grant rate limiting и другой binding/test contract. Resolution invariant: сохранить union — rate limit перед grant issuance, server-derived `sg/bid`, optional client `binding_id` только как expectation check, 409 при mismatch, и обновлённые тесты.
- PR #126 конфликтует в `OpenCodeAssistantRuntime.cs`, `OpenCodeRelayValidationTests.cs`, `desktop/opencode-gui/artifact-manifest.json`, `desktop/opencode-shim/artifact-manifest.json`, `build-opencode-shim.ps1`. Основной semantic conflict: #126 предполагает deny для edit/web tools, а #127 вводит conditional allow/ask. Resolution invariant: сохранить document-action изменения #126 и conditional web permissions #127, затем заново собрать и хешировать combined shim/GUI kit; artifact manifests нельзя merge текстуально. Alembic `0188` в #127 должен быть пересмотрен после фактической цепочки #126 (`0186/0187`) — вероятен integrator merge migration или renumbering.

## Запреты для завершения

- Не коммитить `.codex_tmp`, `desktop/.testobj/agenttools-sc/`, `node_modules` или build output.
- Не включать реальный Exa key в repository, desktop config, sandbox environment, logs или test fixtures.
- Не выполнять merge/production deploy без отдельного explicit approval.
