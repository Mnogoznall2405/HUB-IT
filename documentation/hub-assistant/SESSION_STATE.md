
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
