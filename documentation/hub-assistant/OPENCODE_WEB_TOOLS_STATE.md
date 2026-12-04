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
2. **Exa proxy находится на HUB backend.** Sandbox вызывает только `POST /api/v1/assistant/websearch/exa/mcp`. Bearer assistant grant добавляется host-side broker injection. Поддерживаются два server-controlled режима одного и того же штатного Exa Hosted MCP: **Exa Free** без ключа (default после включения администратором, provider-side free rate limit) и **Exa Authenticated** при необязательной серверной переменной `HUB_ASSISTANT_EXA_API_KEY`. Ключ, если задан, существует только на backend и не попадает в sandbox, config, grant, repository или user settings. Автоматического перехода на платный режим нет: режим определяется только наличием explicitly configured server key.
3. **Public webfetch идёт через существующий host egress broker.** Разрешён только opt-in public HTTPS GET на 443/tcp без request body. IP literals запрещены; DNS resolution выполняется host-side, неглобальные адреса отбрасываются, socket connect идёт только к validated addresses. Redirects не выполняются host transport; stock tool сам повторяет fetch для каждого redirect, поэтому каждый redirect — отдельное policy decision.
4. **RBAC fail-closed.** Добавлены разрешения `chat.ai.websearch` и `chat.ai.webfetch`. Backend персонализирует `/grant/profile`; Desktop при отсутствии permission, ошибке сервера или malformed profile компилирует disabled runtime (`deny`). Proxy и audit endpoint дополнительно проверяют permission server-side.
5. **Централизованная настройка без новой БД.** Используется существующий `assistant_web` в global app settings: master enabled, webfetch enabled, audit enabled, provider `exa`, timeout 5–60 секунд, response cap 64 KiB–1 MiB, per-user hourly limit 1–500, blocked host suffixes. Admin UI находится в System Settings; сотрудники не могут менять provider/API keys.
6. **Quotas.** Websearch quota enforce'ится server-side по `grant.user_id` в пределах одного backend process. Public webfetch quota enforce'ится host-side per-user rolling hour. Egress policy разделена на чистую раннюю destination validation и execution authorization: `/webfetch/policy` probe и расход quota выполняются только после успешного точного одноразового approval, но до network execution. Audit ingestion отдельно ограничен 240 events/hour как защита логирования.
7. **Audit и актуальность RBAC.** Search audit и webfetch audit metadata-only: user id, outcome/status, host или SHA-256 query/URL, response size/error. Полный query/URL не логируется. Перед каждым public webfetch host вызывает server-side `POST /api/v1/assistant/webfetch/policy`; при отзыве permission, отключении настройки, недействительном grant или недоступности policy endpoint egress deny является fail-closed. Audit после execution является observability, а не authorization mechanism.
8. **DLP first phase.** Host/server блокируют obvious secret-like material, credentials/tokens в query, localhost/internal suffixes, cloud metadata `169.254.169.254` и неглобальные IPv4 в search query. Permission prompt показывает пользователю первичный query/URL. Это не полноценная semantic DLP и не должно таковой считаться.
9. **Skill.** В sealed shim runtime добавлен compact `hub-web-research` skill. Он требует несколько focused queries, чтение источников через webfetch, приоритет официальных источников, сравнение независимых источников, даты/ссылки, jurisdiction/revision checks для legal research и использование document tools для Word/Excel. Shim сам добавляет exact skill allow после deny-all.
10. **Shim validation.** Patch `0004-stock-websearch-proxy.patch` требует consistent exact state: `websearch` только `ask`/`deny`; `websearch=true` допустим только со stock `{provider:"exa"}`; exact Exa `websearch.use`/`integration.use` соответствуют enabled/disabled; broad denies и exactly one `hub` provider сохраняются. `HUB_EXA_MCP_ENDPOINT` подставляется host environment и указывает на HUB proxy.

## Ключевые security invariants

- AppContainer не получает unrestricted network capabilities.
- shell, PTY, arbitrary plugins/MCP, external directory и `integration.connect` остаются запрещёнными.
- Только один model provider `hub`; wildcard Exa/provider permissions отсутствуют.
- Corporate cookies/assistant grants не передаются public websites. На внешний webfetch отправляются фиксированные `accept`/`user-agent` хоста; sandbox-значения заголовков не пересылаются. Grant injection существует только на exact HUB endpoints.
- Backend не доверяет client-supplied identity: audit/quota используют authoritative `grant.user_id`.
- Disabled config, malformed profile, missing permission или provider misconfiguration приводят к fail-closed behavior. Отсутствие Exa key не является misconfiguration: backend использует documented keyless/free mode; configured key добавляется только как upstream `x-api-key`, never in URL.

## Штатное подтверждение

1. В iframe остаётся штатный `ask`. Desktop восстанавливает карточку по разрешённому SSE `permission.asked` либо по штатному `GET /api/session/{id}/permission` после переподключения. `permission.replied`, завершение сессии и смена экземпляра снимают карточку. Ответ `404` удаляет устаревшую карточку, не блокируя следующую.
2. Только действие в верхнем документе HUB с доверенным браузерным событием отправляет `opencode.permissionReply`. Токен iframe связывает экземпляр, но не доказывает присутствие пользователя. Сам iframe не имеет доступа к этой команде; обычный API relay по-прежнему запрещает POST reply. `always` и неизвестные поля отклоняются.
3. Desktop проверяет employee/session generation и ownership. Broker заново читает штатный pending request и сверяет session, request ID, tool и отображённый query/канонический URL. Только после успешной передачи штатного `once` Broker допускает ровно один совпадающий egress. `reject` сохраняет штатную семантику OpenCode: другие ожидающие запросы из того же сообщения могут быть отклонены вместе.
4. Patch `0005-bind-web-permission-to-egress.patch` присоединяет request ID к egress. Broker удаляет внутренний заголовок, сверяет фактическую цель и атомарно расходует короткоживущую запись. Отмена, завершение и отзыв runtime инвалидируют записи. Redirect повторяет весь цикл `ask` и проверки политики; `once` не отменяет DLP, RBAC, сетевые ограничения или лимиты.

Само подтверждение HTTPS-запроса не является подтверждением бизнес-действия. Будущие корпоративные ACT-инструменты могут переиспользовать привязку доверенного пользовательского действия к сессии и сотруднику. ACT сохраняет отдельный серверный `draft/confirm`, замороженный payload, RBAC и идемпотентность. ACT в этом изменении не реализуется.

## Проверки

- После keyless-корректировки backend pytest: **48 passed, 1 skipped** (`test_assistant_websearch`, `test_app_settings_service`, `test_assistant_gateway`). Отдельно opt-in live keyless test (`HUB_RUN_EXA_LIVE_TESTS=1`): **passed**. Он выполняет реальный запрос через HUB proxy к `https://mcp.exa.ai/mcp` без `HUB_ASSISTANT_EXA_API_KEY` и получает фактические результаты `opencode.ai/docs/policies`.
- Профильный settings Vitest после корректировки: **15/15**. Desktop/AppContainer regression не повторялись, потому что diff не меняет Desktop/shim/GUI; parser профиля принимает additive `search_mode`/`search_authenticated` без strict unknown-field rejection.
- Профильный Vitest: **58/58** (`AiAgent`, `opencodeFrameBridge`, `SettingsAppSettings`, `SettingsAiBots`). Отдельно `Chat.test.jsx`: три одинаковых падения на `870d845a9` и feature branch; они не изменялись и не скрыты.
- Desktop Release с `HUB_RUN_OPENCODE_SHIM_TESTS=1`: **2491/2491**. Штатные `websearch`/`webfetch` в AppContainer с управляемым LLM и тестовыми сетевыми ответами. Проверены `once`, `reject`, отмена во время `ask`, новый запрос на redirect и отсутствие quota/authorization side effects без валидного approval; тесты не исключались. Перед финальным прогоном canonical shim runtime был пересобран и снова совпал с manifest. `Hub.AgentTools.Tests`: **74/74**.
- WebView2 runtime: подфрейм на каноническом изолированном origin шлёт сообщения в `CoreWebView2Frame.WebMessageReceived`, не в верхний `CoreWebView2.WebMessageReceived`. Это отдельная проверка транспортной границы, не live-приёмка с моделью.
- Собраны изолированный frontend и canonical GUI (`typecheck:tsc` зелёный), проверены SHA-256 и размеры всех patch/runtime entries. В `0013` исправлен только устаревший manifest, тело патча не менялось.

## Независимые ревью

Финальные read-only security и architecture reviews не нашли blocker/high authorization bypass. Security review подтвердил невозможность iframe self-approval, точную одноразовую привязку target, безопасную обработку redirect и server-side владение Exa key. Architecture review подтвердил отсутствие параллельной permission engine, второго network plane и второго document transfer. По результатам ревью исправлен дефект порядка: webfetch quota и server authorization probe больше не расходуются до проверки approval. Ранее также устранены потеря pending-карточки после SSE, отзыв записей по terminal events, скрытая ошибка reply в UI, передача ключа в URL и отсутствие общего deadline upstream. Runtime-проверка WebView2 подтверждает разделение frame/top-level каналов; полная live-приёмка остаётся открытой.

- Контракт Broker фиксирует штатные Exa `id: 1` и `numResults: 8`, чтобы неизвестные поля не передавали дополнительные данные. Backend отдельно валидирует вход и заново собирает упрощённый MCP payload. При изменении stock payload Broker отказывает, а не расширяет доступ.
- Список pending после SSE восстанавливает действующие запросы. Если событие снятия было пропущено, повторная проверка pending ответит `404` и UI перейдёт к следующему запросу.
- При недоступном runtime проверка reply ограничена по времени. Неуспешный reply не создаёт права на egress. Кнопки иных типов разрешений, если upstream их покажет, не получают нового права на POST.

## Ограничения и открытые риски

- Keyless/free end-to-end поиск через HUB proxy подтверждён реальным ответом Exa. Authenticated mode с реальным ключом, точная стоимость и `402`/budget exhaustion пока не подтверждены. Во время проверки free mode один раз вернул provider-side rate-limit как MCP `isError` с `_meta.ai.exa/rateLimited` при HTTP 200, а не HTTP 429; mock regression отдельно подтверждает passthrough реального HTTP 429 и bounded `Retry-After`. Поэтому UX/observability обязаны распознавать оба варианта.
- Допустимость корпоративного использования: Exa Terms прямо допускают использование от имени компании уполномоченным представителем и требуют соблюдать technical documentation/usage limits. Но keyless описан самим провайдером как “trying search and fetch at a free rate limit”; production usage в документации относится к OAuth/API-key. Для production rollout нужно юридическое/комплаенс решение и, вероятно, authenticated режим; keyless остаётся безопасным техническим default для pilot/acceptance, а не SLA-backed corporate plan.
- Live GUI acceptance с реальной DeepSeek ещё не завершена: технические и нормативные исследования, сравнение устройств, Word/Excel из веб-источников, отмена live-поиска и ошибки провайдера. Управляемые тесты не заменяют этот прогон.
- Квоты в памяти и действуют на процесс backend или экземпляр Desktop; перезапуск и несколько workers/машин размывают общий лимит. Поэтому `per_user_hourly_limit` является approximate cost control первой фазы, а не глобально authoritative quota. Если quota должна быть жёстким cost control, требуется центральный durable/shared accounting.
- Audit callback host-side best-effort: сбой audit endpoint не отменяет уже выполненный webfetch, а audit cap 240/hour может быть ниже configured webfetch limit до 500/hour. Это осознанный availability tradeoff первой фазы, а не preflight control. Если требуется compliance-grade audit, следующий этап должен использовать durable local queue или preflight/durable write.
- Привязка к employee/session generation ограничена текущим grant contract: `sessionGeneration` часто отсутствует в клиенте и фактически становится `g0`; server-side grant session id всё равно проверяется backend, но generation binding нельзя считать authoritative. До production rollout нужен server-attested generation/version или явное downgrade-решение.
- DLP является heuristic first phase: блокирует очевидные secrets/internal indicators, но не распознаёт произвольные корпоративные данные, документы или персональные данные. Permission prompt и пользовательское подтверждение остаются частью модели. Prompt-injection в прочитанных страницах остаётся inherent web risk.
- Approval capability живёт не более 30 секунд. `/interrupt` и наблюдаемые terminal events отзывают её, но при пропущенном terminal event остаточный риск ограничен только этим коротким окном, exact target и one-time consumption.
- Цель вне контракта (например query длиннее 1000 chars или несовместимая JS/.NET canonicalization) fail-closed не получает trusted card; штатная карточка в iframe может остаться без действий до interrupt. Это безопасно, но требует UX hardening перед merge.
- Permission-list recovery восстанавливает present requests, но empty snapshot пока не является authoritative reconciliation для stale card; stale card снимается через 404 при попытке ответа.
- `.local/.lan/.internal/.intranet/.corp/.home` и configured suffixes блокируются по hostname; корпоративные домены с нестандартными публичными именами нужно явно добавить в `blocked_host_suffixes`.
- Admin UI clamps/normalizes values через backend contract; API model дополнительно использует bounded validation.
- Каталог `v2.4.2` для upstream patches не совпадает по имени с фактической версией 2.4.3; требуется housekeeping до release, но не должен маскировать provenance.

## Запреты для завершения

- Не коммитить `.codex_tmp`, `desktop/.testobj/agenttools-sc/`, `node_modules` или build output.
- Не включать реальный Exa key в repository, desktop config, sandbox environment, logs или test fixtures.
- Не выполнять merge/production deploy без отдельного explicit approval.
