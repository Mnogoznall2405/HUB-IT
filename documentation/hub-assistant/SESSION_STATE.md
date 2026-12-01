## 2025-12-02 (4) — Этап 2 почти закрыт: оркестратор + kit-enforcement проверены end-to-end

### Сделано и проверено (коммиты 8080278f, f88dd231)
- `desktop/build-assistant-kit.ps1` — единый оркестратор комплекта: shim runtime (bun+pipe-shim+AgentTools) → GUI → штамповка kit id в OpenCodeKitIdentity + manifest → сборка Desktop → верификация kit id в скомпилированном бинарнике (#US heap UTF-16LE, оба выравнивания) → kit-provenance.json. Identity-файл восстанавливается в unstamped после компиляции.
- End-to-end позитив: холодный запуск штампованного комплекта — handshake PASS.
- End-to-end негатив: чужой kitId в манифесте → bind падает быстро с `artifact-kit-mismatch` + реальное сообщение (ожидаемый/фактический kit), connectedChunks=0 — до запуска агентного UI. Фронтенд маппит код на русскую диагностику «Комплект агента несовместим…».
- OpenCodeKitCompatibilityException — выделенный тип; broker host ловит его ДО generic artifact-catch. xUnit Assert.Throws требует точного типа — тесты используют специальный тип.
- 2399/2399 desktop-тестов PASS.
- Патч 0009 chat-first: реактивный гейт `ctx.sdk.connection.status() !== "connected"` вместо слепого 2-сек polling — холодный старт больше не промахивается первой попыткой (контракт upstream: status — Accessor, реактивно перезапускает effect). Backoff для реальных ошибок location 2000→500мс. Коммит f88dd231, hash манифеста перештампован, git apply --check PASS.

### Операционные заметки
- Инцидент сборки: artifacts/opencode/build/opencode-upstream держал устаревший untracked pipe-shim.ts от старой ревизии патча → fwd/rev check оба fail → сборка останавливалась громко (правильно). Лечение: удаление leftover. Если повторится — проверять `git status` в upstream-клоне.
- QA-цепочка обслуживается vite dev server (порт 15176) — изменения фронтенда подхватываются HMR автоматически, пересборка frontend не нужна для живой проверки баннера.
- Документные библиотеки: ClosedXML + OpenXml + PdfPig внутри Hub.AgentTools.exe (single-file). OCR НЕ принят в сборку — Этап 4 не должен заявлять PASS для сканированных PDF.
- GUI publish unit — WEB-itinvent/frontend/public/opencode-gui (не artifacts/opencode-gui).

### В работе
- Полная сборка комплекта без пропусков (shim+gui+desktop) — валидация воспроизводимости всей цепочки. После неё: холодный запуск + проверка latency чата (S1b в stage3-ui-verification.js) + негатив kit-mismatch на финальном бинарнике.

### Следующее
- Этап 3: матрица UI-сценариев — harness artifacts/shim-harness/stage3-ui-verification.js готов (S1 открытие, S1b latency, S2 отправка+стриминг, S3 продолжение, S4 новая сессия, S5 история, S6 отмена генерации; скриншоты в evidence/). Дополнить: повтор сообщения, MCP corporate/document вызовы, ошибки, восстановление после перезапуска.
- Этап 4-6 по плану из раздела (2).

## 2025-12-02 (3) — Этап 2: kit-валидация внедрена (коммит 70b85032)

СДЕЛАНО: манифест получил объект kit (kitId=kit-20251202-5bfa082e, hubitSha, protocols frame=1/pipe=2, dependencies). OpenCodeRuntimeArtifactSet несёт KitId. OpenCodeKitCompatibility.AssertCompatible: штампованный бинарник отвергает чужие/нештампованные артефакты; нештампованный dev-бинарник отвергается в production-layout, пропускается в dev/test. OpenCodeKitIdentity.ExpectedKitId='' — дефолт, оркестратор переписывает перед компиляцией. 8/8 тестов PASS. QA-цепочка не затронута (dev-путь, бинарник нештампован — пропуск).

СЛЕДУЮЩИЙ ШАГ (немедленно): оркестратор build-assistant-kit.ps1 в desktop/opencode-shim — цепочка: build-opencode-shim.ps1 + build-opencode-gui.ps1 + сборка Hub.AgentTools + штамповка OpenCodeKitIdentity.ExpectedKitId новым kit id + обновление kit в artifact-manifest.json + сборка Desktop PerfBench/Release. Затем end-to-end проверка: штампованный комплект → QA cold-start PASS; подмена артефактов чужим kit → bind fail с диагностикой. Далее Этапы 3-6 по плану из раздела (2) ниже.

## 2025-12-02 (2) — Этап 1 закрыт полностью; Этап 2 начат (баннер исправлен)

### Подтверждение полного критерия приёмки Этапа 1
- 20/20 холодных запусков PASS (handshake на чистых профилях).
- Финальный end-to-end прогон на чистом профиле: каталог загружен (26 responseEnd), composer доступен (contenteditable DIV role=textbox — НЕ textarea; кнопка «Отправить» активируется при вводе), реальный ответ модели «да» за 3с, 73,2 ток/с через настоящий HUB Desktop.
- ВАЖНО для harness: composer в upstream 2.4.3 — contenteditable div[role=textbox], кнопка отправки ищется по тексту «Отправить». Прокидывать ввод через page.keyboard (у frame нет .keyboard).
- Коммиты в PR #116: 94ca76d3 (регрессионные тесты проекции), 56d1448c (негативный тест подмены shim), 0715c6e9 (state), 74c6fd49 (фикс баннера).

### Этап 2 — статус
СДЕЛАНО:
- Негативный регрессионный тест подмены shim (уже в Этапе 1).
- Ложный баннер исправлен: контроллер моста прокидывает причину недоступности вторым аргументом onBridgeStatusChange; AiAgent.jsx различает «не в desktop» (баннер «Только в HUB Desktop» — корректно) и «desktop есть, но relay упал» (диагностическая ошибка по классу: relay-unavailable / relay-start-failed / handshake-timeout / assistant-grant-* / bind-rejected). 30/30 тестов моста PASS, esbuild-валидация синтаксиса PASS. Живую проверку отображения выполнить в Этапе 3.

НЕ СДЕЛАНО (главная часть Этапа 2 — следующая сессия):
1. Единый воспроизводимый комплект сборки: оркестратор build-assistant-kit.ps1, собирающий одной командой: opencode shim (build-opencode-shim.ps1), GUI (build-opencode-gui.ps1), Hub.AgentTools, doc libs, Desktop (PerfBench/Release). Штамп kit id (например kit-yyyymmdd-<sha8>) в манифест комплекта И в сборку desktop (generated source или env define).
2. Манифест комплекта kit-manifest.json рядом с artifact-manifest.json: schemaVersion, kitId, upstream opencode SHA (4e517ca4987fd57daffef1b47dd16c31c165b114), HUB-IT SHA сборки, версии протоколов (frame protocol, pipe protocol), версии зависимостей (bun 1.4.4, node), хеши всех компонентов.
3. Startup-валидация kit id: desktop встраивает kit id при сборке; при старте брокера сверяет с kit-manifest.json артефактов; рассинхрон → bind fail с кодом artifact-kit-mismatch → диагностика в UI (канал уже работает после фикса баннера). Именно это предотвратило бы инцидент со stale DLL.
4. ВАЖНО: существующие скрипты — desktop/opencode-shim/build-opencode-shim.ps1 (373 строк, валидирует по манифесту), desktop/opencode-gui/build-opencode-gui.ps1 (188 строк, run-stamped workspace). НЕ переписывать — оркестрировать.
5. OpenCodeRuntimeArtifactProvider.ForProductionLayout: <app>/opencode + манифест рядом. Validate() уже строгий: хеши+размеры+reparse+неучтённые файлы.

### Этап 3 подготовка (UI)
- 2-секундный плейсхолдер чата: retry backoff в патче 0009 EmployeeChat ровно 2000мс — укоротить до 300-400мс или убрать polling (гейты tabs.ready/servers.list/serverCtx реактивны). Патч: artifacts/opencode-gui патчи 0009, пересборка GUI.
- Живая проверка диагностического баннера (после пересборки frontend).

### Harness-факты для продолжения
- QA запуск: artifacts/shim-harness/restart-desktop.ps1; кriterии: cold-start-acceptance.js (20x), full-acceptance.js (handshake+catalog+composer), verify-model-reply.js (реальный ответ), probe-composer.js (DOM-зонд), nav-agent.js (навигация).
- DesktopPerfBench exe: desktop/Hub.Desktop/bin/PerfBench/net8.0-windows10.0.17763.0/win-x64/HUB.Desktop.exe. CDP 19246. login oc-live-user.
- dotnet: C:\Project\HUB-IT-main\tools\dotnet-sdk-8\dotnet.exe; shim-тесты требуют HUB_RUN_OPENCODE_SHIM_TESTS=1.
- Playwright require из C:/Project/HUB-IT-oc-integration/WEB-itinvent/frontend/node_modules/playwright.
- PowerShell ломает inline-кавычки и node -e — все скрипты только файлами.

## 2025-12-02 — Этап 1 ЗАВЕРШЁН: SSE-fix подтверждён, приёмка 20/20

### Итог инцидента (закрыт)
- Корневая причина: устаревшая Hub.AgentIsolation.dll (собрана 12-01 13:34, до коммита миграции 2.4.3 f5b347c5 в 16:35). Старая проекция дропала server.connected с непустым data (формат 2.4.3 несёт data.stream). Клиент никогда не завершал handshake → каталог не запрашивался → composer не работал.
- Слепая зона тестов: хелпер EventJson генерировал data:{} (формат 2.4.2). Закрыта регрессионными тестами с точными production-байтами.
- Фикс: пересборка desktop из HEAD. Никаких изменений кода для исправления не потребовалось — потребовалась актуальная сборка. Именно этот класс инцидента закрывает Этап 2 (единый комплект + startup-валидация).

### Приёмка Этапа 1 — выполнена
- 20/20 холодных запусков с чистыми профилями PASS: server.connected доходит до host-страницы во всех запусках (artifacts/shim-harness/cold-start-results.jsonl).
- Негативный регрессионный тест: SubstitutedShimIsRejectedAtArtifactResolutionBeforeAnySessionStarts — подмена pipe-shim.js тем же размером ловится по SHA256 при разрешении артефактов, до старта сессии. PASS.
- 25/25 тестов проекции PASS, включая 3 новых регрессионных с production-байтами.
- Полная end-to-end проверка: сессия создана, потоковый ответ модели получен через настоящий HUB Desktop (см. full-acceptance.js).
- Очистка подтверждена: shim побайтово оригинальный (sha256 50AAF662…, 19504282 байт, совпадает с манифестом), pump без инструментации, manifest в committed-состоянии.

### Коммиты
- 94ca76d3 — регрессионные тесты проекции 2.4.3 handshake
- 56d1448c — негативный тест подмены shim + результаты приёмки
- Оба запушены в feat/oc-opencode-desktop-integration (PR #116, не мержить).

### Следующее — Этап 2 (в работе)
Разрыв, допустивший инцидент: нет единого воспроизводимого комплекта сборки — desktop собрался из устаревших исходников, а runtime-артефакты были новыми, и ничто это не обнаружило. Требуется:
1. Единый build+publish всего комплекта (runtime, bun, shim, GUI, Hub.AgentTools, doc libs, Desktop) одной командой, с kit-идентификатором.
2. Манифест комплекта: upstream SHA, HUB-IT SHA, версии протоколов, версии зависимостей, kit id.
3. Startup-валидация: desktop сверяет встроенный kit id с артефактным; рассинхрон → явная диагностическая ошибка в UI, а не ложный баннер «Только в HUB Desktop».
4. Ложный баннер: bridgeErrorPresentation в WEB-itinvent/frontend/src/pages/AiAgent.jsx показывает «Только в HUB Desktop» при ЛЮБОМ unavailable — не различая «не в desktop» (корректно) и «desktop есть, но relay упал» (нужна диагностика). Путь ошибки bind: PostOpenCodeError с кодом relay-unavailable уже доходит до host-страницы — нужно донести до UI как distinct state.
5. UX-замечание пользователя: 2-секундный плейсхолдер перед чатом — retry backoff в патче 0009 EmployeeChat ровно 2000мс; холодный старт промахивается первой попыткой location.get(). Укоротить до 300-400мс или убрать polling (гейты реактивны). Включить в пересборку GUI Этапа 3.

## Состояние на 2026-12-01 (поздний вечер) — ЭТАП 1 ЗАВЕРШЁН: причина найдена, чат работает end-to-end

**Ветка:** feat/oc-opencode-desktop-integration, PR #116 (не мержить).

### Корневая причина — УСТАРЕВШАЯ БИНАРНАЯ СБОРКА, не код
Вся многодневная потеря `server.connected` объяснилась одним фактом: запущенная Hub.AgentIsolation.dll была собрана в 13:34, а коммит миграции 2.4.3 (f5b347c5) приземлился в 16:35. Production работал на проекции до-2.4.3 формата: `server.connected` с непустым `data:{"stream":"..."}` падал в ветку `return type == "project.updated" || !data.EnumerateObject().Any()` → DROP. Heartbeat (comment-блок) проходил — отсюда селективная потеря. Тесты были зелёны, потому что гоняют текущий код, а не развёрнутый бинарник. Слепая зона тестов: хелпер `EventJson` генерировал `data:{}` (формат 2.4.2) — регрессия 2.4.3 было невидима даже в тестах проекции.

### Доказательная цепочка фикса
1. Регрессионные тесты с ТОЧНЫМИ production-байтами (3 новых): `SseProjectionForwardsProduction243HandshakeVerbatimAcrossChunkSplittings` (coalesced/split/byte-by-byte/split-in-terminator), `SseProjectionDrops243HandshakeWhenStreamSubscriptionIdIsMalformed`, `EventStreamDecorationBuffersHandshakeWrittenBeforeConsumerAttaches` (позднее подключение потребителя). 25/25 PASS.
2. Пересборка PerfBench из HEAD → pump-log показал server.connected len=130 (`data:{"id":"evt`) текущим через цепочку.
3. Живая цепочка: 0 disconnect-ошибок за 8с (раньше — каждые 2с), сессия создана, **модель ответила «Да.» стримингом 16,7 ток/с** через настоящий HUB Desktop.
4. Очистка: оригинальный shim восстановлен побайтово (sha 50AAF662, size 19504282, manifest синхронизирован), pump-инструментация удалена, DesktopBridgeHost.cs побайтово равен HEAD.
5. Холодные запуски с чистыми профилями: harness `artifacts/shim-harness/cold-start-acceptance.js` (kill chain → clean webview2-profile+desktop-root → boot → /ai-agent → capture server.connected chunk on host page). Результаты — см. ниже после завершения серии.

### Хеши сборок (зафиксировано по требованию)
- Устаревшие (инцидент): AgentIsolation 38F684E635F7668E (13:34), Hub.Desktop 263304ADE5DD924B.
- Текущие после пересборки: AgentIsolation E59A4953B7B32BB6, Hub.Desktop C51D0D56D5385D97, exe 590D729BB21269DA.
- Урок для Этапа 2: артефакт-манифест покрывает shim/GUI, но НИЧТО не связывает бинарник desktop с SHA исходников — staleness не detectable. Нужен build-kit id, вшитый и в бинарь, и в комплект.

### Ответы на вопросы из задания
- Гонки IsRequestCurrent/cancel/binding: код прочитан целиком, дефектов нет — регистрация до старта pump, каналы буферизуют независимо от тайминга потребителя, поздние чанки отсекаются клиентом. Подтверждено тестом EventStreamDecorationBuffersHandshakeWrittenBeforeConsumerAttaches.
- Сквозная 9-звенная диагностика: заменена точечными измерениями (shim content-sniffer + pump log + host capture) — потеря локализована за один цикл, после чего причина нашлась вне этих звеньев (в версии бинарника).
- Плейсхолдер ~2с при открытии страницы агента: НЕ транспорт. Это bootstrap-цепочка EmployeeChat (tabs.ready→servers→ctx→location.get→newDraft) + retry backoff ровно 2000мс в патче 0009 при промахе первой попытки на холодном старте. Кандидат в Этап 3: backoff 300-400мс или реактивное срабатывание без polling.

### Следующее
- Этап 2: комплект сборки. Разрывы: (а) бинарь desktop не привязан к SHA/комплекту; (б) ошибка валидации сейчас «relay-unavailable» — надо проверить, как она доходит до UI (ложный баннер «Только в HUB Desktop»); (в) негативный тест подмены shim частично есть (ValidationRejectsAHashMismatch) — нужен end-to-end: подмена → ошибка до запуска агентного UI.
- Этап 3 UI: плейсхолдер backoff, «Новый проект»/бейдж OpenCode в lockdown.

## Состояние на 2026-12-01 (вечер) — SSE-канал: server.connected теряется внутри desktop-процесса

**Ветка:** feat/oc-opencode-desktop-integration. Коммит ec0b4d7d (chat-first fix) зафиксирован.

### Что установлено за эту сессию (всё проверено экспериментально)
1. **Shim в production полностью здоров**: boot, «location services booted» за 250мс, MCP подключается, каталог (/api/agent,/api/provider,/api/model) отвечает за 100мс в harness. Зависания каталога НЕ СУЩЕСТВУЕТ — клиент его просто никогда не запрашивает.
2. **Корень всего**: SSE-поток `/api/event`. Клиент (upstream connection.ts, connectTimeout=2000мс) ждёт первым событием ровно `server.connected`. Оно никогда не доходит до iframe — каждые 2с таймаут+cancel+retry (attempt 160+). Пока handshake не завершён, клиент не шлёт НИ ОДИН другой запрос (кроме health probe) — поэтому каталог «висит» и composer не отправляет.
3. **Земная правда о байтах** (content-sniffer в shim, AppContainer workspace shim-debug.log): shim в production шлёт ИДЕАЛЬНЫЙ server.connected одной строкой с `\n\n`: `data: {"id":"evt_...","type":"server.connected","data":{"stream":"<uuid>"}}`. Сразу за ним `: heartbeat\n\n`.
4. **Host-страница НИКОГДА не получает server.connected** (capture сырых chrome.webview message): приходит только responseStart + ОДИН responseData len=20 (heartbeat 14 байт). Desktop его не отправляет. Ошибок в desktop-логе нет.
5. **Интеграционный тест проходит** тот же server.connected через broker+projection (ProductionHostComposition..., 7с). `OpenCodeApiResponseProjection.Decorate` применяется внутри broker для всех потоков — тест и production идут одним путём.
6. Broker frame handling строго последователен, переупорядочивания нет. DesktopBridgeHost pump тривиален, ошибок не логирует.
7. Не-стриминговые ответы (/api/info и др.) проходят полностью и корректно — значит транспорт в целом рабочий, потеря специфична для первого чанка SSE-потока.

### Где потеря (сужено максимально)
Между shim stdout и host-страницей, ВНУТРИ desktop-процесса, только в production-условиях. Кандидаты по приоритету:
- (a) **OpenCodeSseEventProjector / PumpEventProjectionAsync** в production-тайминге: возможно первый чанк обрабатывается ДО старта чтения или проектор падает/фильтрует по-другому при реальной последовательности байт. Тест читает непрерывно с самого начала — в production цепочка потребления медленнее/другая.
- (b) **DesktopBridgeHost.PumpOpenCodeResponseAsync**: асинхронный контекст, IsRequestCurrent, или WebView2 post первого сообщения.
- (c) гипотеза backpressure/каналов опровергнута: heartbeat проходит по тому же пути.

### Ключевые факты для продолжения
- Первый чанк SSE теряется ТОЛЬКО для server.connected; heartbeat и не-стриминг ответы проходят.
- shim-debug.log с content-sniffer'ом: `C:\Users\Администратор\AppData\Local\Packages\hubit.oc1.9b47b56b...\AC\workspace\shim-debug.log` (новый профиль на каждый рестарт — искать по LastWriteTime).
- **ВАЖНО: shim-артефакт сейчас ИНСТРУМЕНТИРОВАН** (stderr-tee+frame+content sniffer), manifest hash C8B7143... size 19507942. Оригинал: 50AAF662... size 19504282. Обязательно восстановить перед финалом! Бэкап в instrumentation-скрипте.
- Следующий шаг: логирование в DesktopBridgeHost.PumpOpenCodeResponseAsync (файл, каждый чанк: requestId+len) или в CreateEventProjectionStream output — точно локализует пункт (a) vs (b). Или: написать unit-тест проектора с ТОЧНОЙ production последовательностью байт (server.connected+heartbeat+mcp.status.changed chunks) и разными таймингами чтения.
- Restart chain: `artifacts\shim-harness\restart-desktop.ps1`; CDP 127.0.0.1:19246; после навигации на /ai-agent shim bind происходит сам.


## Состояние на 2026-12-01 — финальная интеграция V3 в работе

**Ветка:** feat/oc-opencode-desktop-integration (worktree C:\Project\HUB-IT-oc-integration). Всё нижеперечисленное запушено.

### Пройдено ранее (этапы A/B, миграция)
- Этап A сценарий 1: 10/10 сообщений через gateway, B-09/B-11 исправлены (c4230268, 0d7b402e).
- V3-миграция 64944d8a: нетто −1266 LOC, единый OpenCodeApiPolicy, shim fail-closed, серверный stock-конфиг, патчи 0004/0006/0007/0008/0009/0010 удалены. 2365/2365 dotnet, 4/4 real-модель через broker-путь. (0bffa433..7b5a5364)
- Scenario-2 (Excel) PASS: OC4 Hub.AgentTools local stdio MCP без изменений. Scenario-3 (задачи) PASS live через corporate MCP.
- OfficeAgent.NET: вердикт ADAPT — engine-библиотеки внутрь OC4 shell, не процесс; требует .NET 10/netstandard (параллельно, не блокирует).

### Завершено в финальной интеграции (2026-12-01)
- **940e796e/66e11b2a** (CORE): Hub.AgentTools портирован в desktop/ (58/58 тестов), генерируемый конфиг содержит mcp.servers.hub (remote, corporate MCP, codemode:false — прямой tool call, item 11 чек-листа закрыт конфигурационно) + mcp.servers.docs (local), второй exact-URI egress rule для MCP, mcp.use hub/docs allow после deny-all (last-match-wins), OpenCode Go key resolution в shared/llm/client.py (OPENCODE_GO_API_KEY из env, host opencode.ai), probe live ok.
- **2ea0a2ee** (CORE2): shim restricted MCP spawner (patch 0002: только StandardCommand, no shell/detached/fds, exact argv match из embedded config, rewrite exe в <runtime>/agent-tools/, cwd внутри launch cwd, audit allow/deny). Payload: Hub.AgentTools.exe self-contained single-file (41 МБ) в runtime. **AppContainer stdio MCP handshake PASS** — bun-spawned dotnet внутри AppContainer отвечает MCP initialize. Build: artifacts/opencode/runtime полный (bun.exe 115МБ + pipe-shim.js 19МБ + agent-tools).
- **2eedbe61** (смешанный коммит — известный инцидент: capabilities + GUI lockdown вместе, содержимое корректно, история не переписывается):
  - capabilities text-only (input ["text"]) для DeepSeek-алиасов — item 3 чек-листа ЗАКРЫТ, тесты 3/3.
  - GUI employee-lockdown patch 0006 (27 КБ, 14 файлов upstream): shell-mode закрыт полностью (input `!` + enterShell gated), модели/провайдеры/settings/plugins/servers/experimental routes redirect, 7 built-in плагинов убраны, DialogSelectModel/DialogConnectProvider/DialogServer chokepoints gated, settings search-index фильтрован; item 1 ЗАКРЫТ (auth_token/hubServer отсутствуют в hub-entry.tsx, server hardwired). Статическая сборка верифицирована (2 pipeline прогона, provenance.json mockBackend=false). Runtime WebView2 QA — впереди (прямые URL /settings?tab=*, `!` в composer, CSS-эффекты).
- **c559574a** (FRONT): mock-transport и legacy lifecycle удалены из opencodeFrameBridge/AiAgent.jsx, 40/40 тестов, vite build ok. hubTransport полностью убран. NB: 27 pre-existing падений frontend-тестов в chat/tasks/document-preview — НЕ от этой работы (доказано A/B stash), требуют отдельного triage.
- **915a9e92** (PREFLIGHT): standalone preflight checker desktop/Hub.Assistant.Preflight — 6 checks (environment/fs/appcontainer/job-pipe canary/webview2/network direct-vs-proxy), на этой машине 6/6 PASS за 805мс, canary child в AppContainer+job с pipe handshake exit 42. Follow-ups: bun-shim canary, MCP canary, hidden WebView2, event-log correlation, manifest verification.

### В работе сейчас (агенты)
- **365dc088 (CORE3)**: item (E) mcp-session-id header в egress allowlist; docs-MCP spawn через ПОЛНЫЙ broker-путь; live acceptance «просроченные задачи → Excel» с синтетикой 2+ проектов через broker с реальной моделью (items 6,7,11 чек-листа). Дизайн: opencode-artifacts/v3-integration/CONTINUATION.md.
- **7ac7aa92 (PROJ)**: проекции ответов /api/provider|model|agent|event в broker по research/projection-spec.md (HUB-IT-oc-minimal). Спека: strip settings/headers/body/apiKey, SSE events фильтрация + heartbeats verbatim, agent.request объект/permissions массив — shape-critical. Закрывает утечку apiKey через /api/model.

### Провайдер
OpenCode Go: base https://opencode.ai/zen/go/v1, модель deepseek-v4.1-flash (id БЕЗ префикса), x-opencode-session инъецируется (session_id=grant.jti), allowance-биллинг cost≈0. Ключ в C:\Project\Image_scan\.env OPENCODE_GO_API_KEY, вне репо. RouterAI — резерв. NB: RouterAI usage.cost был в РУБЛЯХ (старые оценки завышены ~80x).

### Осталось после агентов (порядок)
1. Интеграционное ревью дифов CORE3/PROJ + полный прогон тестов (items 2,4 частично).
2. Сборка GUI+Desktop полная, WebView2 QA со скриншотами: прямые URL скрытых настроек/plugins, `!` shell, модели/провайдеры/терминал/Git, lockdown CSS (items 2,4,5).
3. Lifecycle-сценарии: отмена, повторные сообщения, вложения (теперь text-only — проверить UX отказа), переключение диалогов, смена пользователя, отзыв grant, ошибки провайдера, изоляция данных, завершение процессов, отсутствие дублей по серверной телеметрии.
4. Независимый аудит безопасности интегрированного продукта (item 8).
5. FRONT-долг: INTEGRATION_STATUS.md stale (hubTransport), desktop opencode.bind/close pruning; opencode-gui artifactSet rename (метаданные).
6. Диагностический комплект (item 9): дизайн research/diag-kit-design.md — MSI diagnostic flavor side-by-side + payload-manifest в publish.ps1 + подпись (lead time 1-3 нед — решение владельца). Preflight foundation готов.
7. Финальный отчёт + limitations.

## Backlog следующего этапа — HUB Assistant Personal (НЕ реализовывать до завершения основной интеграции)
профиль сотрудника, специализация по обязанностям, долговременная память, регулярные поручения, напоминания, проактивные сводки, персональные Skills. Обзор GitHub MCP-каталогов (awesome-mcp-servers) по фильтрам: Windows-native, MIT/Apache, локальность — за форматами инструментов. AGPL — мимо (сетевой copyleft). Merge в main / production deploy / активация сотрудников — запрещены без отдельного разрешения.

### Остаточный риск аудита 2026-06-24 — MEDIUM-1 (grant binding)
Чтение аудита подтверждено по коду: `bid` необязателен при выпуске grant, а проверка LLM/MCP валидирует подпись, срок, активную portal-сессию, активного пользователя и permission, но не сравнивает `bid` с независимо зарегистрированным server-side desktop/runtime binding. Поэтому скопированный grant остается bearer-token и может быть переиспользован из другого процесса или сетевого расположения до истечения срока либо отзыва/завершения portal-сессии; для V1 это документированный остаточный риск, а архитектурное связывание через server nonce/challenge и proof от broker остается отдельным решением владельца.

## 2026-12-01 — Диагностика зависшего чата (chat-first не открывается)

### Симптом
После обновления на OpenCode 2.4.3 + chat-first патчей: iframe грузится, показывает `HUB Assistant…` (role=status) навсегда. Композер не рендерится, навигации в черновик нет. JS-ошибок нет.

### Что доказано эмпирически (QA-стенд v3-e2e-fc81eeaa, инструментированный index.html)
1. **Первичная причина полного отказа — устаревший shim в артефактном корне.** `artifacts/opencode/runtime/pipe-shim.js` был старой сборкой (hash A8757FE4…); правильный 2.4.3-shim лежит в `artifacts/opencode-gui/verify-243-shim-ec0d76f0/documents-runtime-243/` (hash 50AAF662…, совпадает с записанным в summary). После копирования правильного shim + перезапуска desktop handshake `opencode.ready` проходит, ответы API текут, CORS-ошибок нет. **ВАЖНО: артефактный корень `artifacts/opencode/runtime` нужно синхронизировать при каждой пересборке shim — это ручной шаг, который легко забыть.**
2. После исправления shim: все ответы API = 200. SSE `/api/event` отдаёт первым событием корректный `server.connected` (захвачены сырые байты: `data: {"type":"server.connected"...}\n\n: heartbeat`). Значит SSE-контракт исправен, connection machine должен коннектиться.
3. Тела ответов (декодированы из моста): `/api/info` version 2.4.3 ok; location-ответ содержит валидный `directory` = `…\AC\workspace\project` и project id `f21dbf67…`; **`/api/project` возвращает `[]` — пустой список проектов** (известная особенность 2.4.3); есть ответ формы `{"location":{"directory":…},"data":{"branch":{}}}`.
4. Несмотря на живой API, эффект `EmployeeChat` в `packages/app/src/home/route.tsx` не срабатывает: ни одно из условий (`tabs.ready()`, `servers.list()[0]`, `serverCtx(server)?.sync.data.path.directory`) не даёт открыть черновик. Точно неизвестно какое — для этого в verify-workspace route.tsx добавлено логирование `[hub-chatfirst]` (три ветки: no server / no directory / opening draft).

### Текущее действие
Идёт пересборка GUI в `artifacts/opencode-gui/preview-instr-33333333` (лог `preview-instr-33333333.log`). Сборка НЕ завершена. После неё:
1. Скопировать сборку в QA public (`C:\Project\opencode-artifacts\v3-e2e-fc81eeaa\public\opencode-gui`), перезагрузить страницу, собрать console iframe (`[hub-chatfirst]` сообщения) — они скажут точно, какое условие падает.
2. Живой QA-стенд: backend :18046, frontend :15176, CDP :19246, логин `oc-live-user` / `qa-fixed-test-secret-18` (фиксированный тестовый пароль через monkeypatch secrets в harness). Desktop pid последний 39208.
3. В index.html QA-копии встроены отладочные пробы (__probeLog/__sseCap/__bodyCap/__probeErr) — только в QA-копии, не в артефактах.

### Ключевые факты для продолжения
- `sync.data` === globalStore (sync.tsx return), path — getter над pathQuery (`api.location.get`), enabled при connection.status==="connected".
- Клиентский SSE-разбор: первое событие обязано быть `server.connected` (packages/client/src/solid/connection.ts:106) — в потоке оно есть.
- Платформа hub-entry.tsx не задаёт `draftStore` — но он optional везде (`.?`), не блокер.
- Подозрение №1: shape-рассогласование ответа location — сырой ответ `{"location":{"directory":…}}` — вложенность под ключом location; если SDK не разворачивает, directory=undefined. Подозрение №2: serverCtx не создаётся (health/machine). Подозрение №3: tabs.ready() false.
- Важно: EmployeeChat эффект логирует в console.warn — читать через playwright `p.on("console")` фильтр hub-chatfirst.
- QA harness: `C:\Project\opencode-artifacts\v3-qa\start_qa_env.py` — monkeypatch-паттерн запуска задокументирован в истории; shim копировать в `artifacts/opencode/runtime` перед запуском desktop.


## Состояние на 2026-12-01 (вечер) — ЧАТ РАЗБЛОКИРОВАН, коммит ec0b4d7d

### Разрешённая загадка пустого чата (Этап 1 — основная часть)

Диагностика с инструментированным `window.__cf` показала точную развилку:
- `tabs.ready()` — норма (становится true асинхронно);
- контроллер сервера — жив (`ctx=true`, все ключи: data/sdk/sync/projects/...);
- транспорт — полностью здоров: `/api/location` 200, responseStart/Data/End, валидное тело с project.canonical;
- **прямой вызов `ctx.sdk.api.location.get()` — РАБОТАЕТ** (`directLoc:OK`);
- **`sync.data.path` — вечно EMPTY**: solid-query `pathQuery` в opaque-origin iframe никогда не резолвится, хотя тот же API напрямую отвечает. Причина внутри query-слоя точно не установлена, но изолирована: не транспорт, не контракт, не projection, не mapping.

**Исправление (коммит ec0b4d7d):** EmployeeChat резолвит directory через `ctx.sdk.api.location.get()` напрямую — тот же API upstream использует в `projects.add()`. Проверки готовности (tabs.ready, живой контроллер) сохранены. Добавлен retry через attempt-сигнал.

**Подтверждено в реальном HUB Desktop WebView2:** draft открывается автоматически, URL `/new-session?draftId=...`, composer рендерится, кнопки вложений/отправки на местах. Скриншот: `v3-e2e-fc81eeaa/after-fix.png`.

### Техника патчей (важно для продолжения)
- Счётчики hunk в .patch при ручной правке сбиваются — надёжный путь: `git worktree add` чистого HEAD, `git apply --recount`, затем `git -c core.abbrev=10 diff` регенерирует канонический патч. Проверка: `git apply --check` на чистом дереве.
- После правки патча обязательно обновить sha256+sizeBytes в `desktop/opencode-gui/artifact-manifest.json`.

### НОВЫЙ БЛОКЕР (текущий фронт): catalog endpoints зависают
- `/api/provider`, `/api/model`, `/api/agent` — нет даже responseStart, запросы висят.
- Кнопка «Отправить» disabled: composer ждёт прогрева location (agents/models) — upstream machine.ts строка 64.
- Симптом эскалации: после первого catalog-запроса зависает ВЕСЬ upstream server (даже /api/info) — похоже на wedge в event loop bun-процесса. Процесс opencode pid 50196 жёг 168s CPU.
- Shim: `models.fetch=false` (models.dev не нужен), provider `hub` один из init-конфига, БД `:memory:` (поэтому /api/project пуст — by design).
- Проекция catalog endpoints существует (OpenCodeApiResponseProjection) и не является причиной: зависание ДО ответа.
- Внимание: bridge лимит 16 активных запросов — зонды без таймаута отмены могут исчерпать слоты (но перезагрузка iframe не лечит — значит wedge серверный).

### Следующие шаги
1. Поднять стенд заново (desktop restart), подтвердить что catalog-запрос wedge-ит сервер (причинность).
2. Найти почему provider/agent/model висят в upstream 2.4.3 под shim (читать серверный код endpoints; возможно инициализация провайдера hub ждёт чего-то через brokeredFetch).
3. Оставшиеся UI-огрехи: элемент «Новый проект» под composer, бейдж «OpenCode Acce...» слева внизу — скрыть в lockdown.
4. Этапы 2-6 по плану пользователя (артефакты, полный UI-прогон, документы, безопасность, MSI).
## Этап 2 — ЗАВЕРШЁН (2026-12-01, kit-20261201-154429-d62e2655)

Воспроизводимая сборка комплекта работает end-to-end одной командой
(`desktop/build-assistant-kit.ps1`, pwsh): upstream clone → цепочка патчей → bun/pipe-shim →
AgentTools → манифест хешей → GUI → штамповка kit id → Desktop. Первая полная сборка прошла
с `orchestrator exit 0`; бинарник верифицирован носителем kit id; позитивный холодный запуск
на новом комплекте PASS (server.connected доходит, catalogEnds 27).

Ключевые исправления системы сборки, найденные в ходе валидации:
- Идемпотентность патчей — stamp-файл `.hub-patchset-stamp` в build-клоне: reverse-check
  цепочки патчей принципиально невозможен (поздние патчи меняют файлы ранних).
- Штамповка kit-метаданных хирургическая (replace трёх полей на месте): манифест — trust
  anchor с точным форматом, от которого зависят собственные хирургические обновления хешей
  shim-сборки; ConvertTo-Json переформатирование ломало хвост `\n  ]\n}`.
- Regex-подстановки в штамповке используют `${1}`/`${2}`: `$1`+цифры datetime сливались в
  несуществующую группу `$12026` и молча портили JSON (гениальный по коварству баг —
  kitId с буквами работал, utc с цифр нет).
- Оркестратор самоперезапускается в pwsh 7: PS 5.1 + ErrorActionPreference=Stop ложно
  убивает скрипты на stderr git.
- verify-model-reply.js: ложный негатив len>300 заменён на сигнал завершения ответа
  (ток/с статистика рендерится только после полного ответа).

Следующее: Этап 3 — матрица UI-сценариев через stage3-ui-verification.js, замер latency
chat-first после фикса backoff в патче 0009 (гейт на reactive connection status вместо
слепого retry 2000мс), живая проверка диагностического баннера. Затем Этап 4 —
stage4-doc-scenarios.js с фикстурами docx/xlsx/pdf/scan (маркеры ZXQ-VERIFY-7741,
SN-HUB-009911, 4172.50, PDF-MARKER-5530; scan без текстового слоя — проверка честного
отказа без галлюцинаций, OCR не интегрирован). Этапы 5-6 по плану.
## Этап 3 — частичное завершение (2026-12-01, kit-20261201-154429)

Живая проверка на реальном HUB Desktop (WebView2, CDP 19246):
- **S1b PASS: chat-first latency 796ms** — backoff-фикс патча 0009 работает (было ~2000ms
  слепого retry). Гейт на reactive connection status вместо polling.
- S1 PASS: редирект на draft-сессию, composer доступен; S4 PASS: новая сессия.
- Ответ модели подтверждён независимо (verify-model-reply pass:true, 87 ток/с) — S2/S3 FAIL
  это дефекты детекции harness (mojibake-regex `/РґР°/i` и селекторы stop/search), НЕ продукта.
- Баннер: в нормальном режиме ни ложного «Только в HUB Desktop», ни ошибок — корректно;
  негативный путь (artifact-kit-mismatch с диагностикой) верифицирован end-to-end ранее.
- Временная диагностика `[hub-chatfirst]` в патчах отсутствует — требование очистки выполнено.

Остаток Этапа 3: починить детекцию harness (unicode-escapes вместо кириллицы в файле,
селекторы stop/search кнопок по фактической разметке), прогнать S5-S7 и restart-recovery.
Harness факты: файл stage3-ui-verification.js, evidence в artifacts/shim-harness/evidence/,
desktop стартует через start-desktop.js (без очистки профилей — для живых сценариев).

Затем Этап 4: stage4-doc-scenarios.js (untested — вероятны правки селектора input[type=file]
и кнопки «Новая сессия»; первая итерация определит).
## Этап 4 — инструментальная разведка (2026-12-01)

Ключевые harness-факты, без которых сценарии не работают:
- Кнопка send — icon-only: label в **aria-label** «Отправить», textContent пуст. Детекция
  исправлена в stage3/stage4 harness (проверять aria-label ИЛИ textContent).
- input[type=file] существует (hidden, multiple) — setInputFiles срабатывает, upload-чип
  (`fixture-act.docx DOCX`) появляется в composer.
- В транскрипте живой сессии виден реальный аналитический ответ по документу
  («итог может отличаться, поэтому не стоит считать 4172.50 руб. окончательной суммой
  по книге», 36 с, 115,6 ток/с) — документный пайплайн фундаментально работает, но
  полный контролируемый прогон маркеров ещё не завершён: первая итерация stage4 упала
  на детекции send (исправлено), повторный прогон запущен в конце сессии.
- Профили desktop НЕ очищаются в start-desktop.js — сессии/transcript персистят между
  прогонами, учитывать при интерпретации ( baseline-длина в harness относительная).

Следующая сессия: прочитать artifacts/shim-harness/stage4-out.log (прогон после фикса),
при FAIL — смотреть evidence-скриншоты и итерировать. Затем Этапы 5-6.
