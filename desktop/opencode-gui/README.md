# OpenCode GUI prototype (OC2)

Это первый встраиваемый прототип оригинального SolidJS GUI OpenCode в HUB-IT. Архитектура — вариант C: React-страница HUB открывает статически собранный GUI в изолированном `<iframe sandbox="allow-scripts">` без `allow-same-origin`.

## Сборка

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File desktop/opencode-gui/build-opencode-gui.ps1
```

Скрипт:

1. проверяет, что `C:\Project\opencode-upstream` находится ровно на upstream commit `fc31a485317970bcf6be7b431a9830aaef875731` (OpenCode `v2.4.2`);
2. экспортирует upstream в throwaway-копию `artifacts/opencode-gui/run-*/upstream` — сам upstream checkout не изменяется;
3. применяет reviewed patches из `upstream-patches/v2.4.2/` и копирует additive package overlay из `upstream-package/v2.4.2/`;
4. устанавливает зависимости Bun 1.4.4 (`--frozen-lockfile --ignore-scripts`);
5. собирает только `packages/app/hub.html` через `packages/app/vite.hub.config.ts`;
6. публикует generated static assets в `WEB-itinvent/frontend/public/opencode-gui/`.

Каталог `WEB-itinvent/frontend/public/opencode-gui/` является generated artifact и не коммитится. Промежуточные зависимости и build workspace лежат в игнорируемом `artifacts/opencode-gui/`.

Параметры `-UpstreamRoot` и `-BunExe` можно переопределить для другой Windows-машины. `-SkipDependencyInstall` допустим только при повторном использовании уже подготовленного workspace; обычный прогон должен устанавливать зависимости сам.

## Что именно является mock

Mock находится в `upstream-package/v2.4.2/packages/app/src/hub-mock.ts` и реализуется через `Platform.fetch` — это штатная точка расширения upstream, а не второй AI backend.

Возвращаются только статические данные, необходимые для первичного bootstrap и Home overview:

- `GET /api/info` — фиктивная версия `2.4.2-hub-mock`;
- `GET /api/event` — SSE stream с одним `server.connected` и heartbeat-комментариями;
- `GET /api/location` — фиктивный location `C:/HUB/OpenCodeMock` и один project id `hub-opencode-prototype`;
- `GET /api/project` — один project `HUB OpenCode prototype`;
- `GET /api/session/active`, `/api/session` — пустые активные/архивные sessions;
- catalogs `/api/agent`, `/api/model`, `/api/provider` — один mock primary agent `build`, одна mock model `HUB Mock Chat`, один mock provider;
- catalogs `/api/command`, `/api/integration`, `/api/mcp`, `/api/reference`, `/api/skill`, `/api/plugin`, `/api/permission/request`, `/api/form`, `/api/shell` — пустые массивы;
- `/api/mcp/resource` — пустые resources/templates;
- `/api/config`, `/api/config/shell`, `/api/permission/saved` — пустые массивы;
- `/api/vcs*` — фиктивная ветка `hub-mock`, пустые status/diff;
- `/api/websearch/providers` — пустой список;
- `/api/experimental/usage/limits` — `null`.

Любые неперечисленные endpoint и любые mutation (`POST`, `PATCH`, `DELETE`) возвращают `404` с `hub.mock.unimplemented`. Поэтому создание sessions, отправка prompt, выполнение shell/tools, интеграции, MCP, файловые операции, terminal/PTY, permissions и реальные LLM calls в этом прототипе **не работают by design**. UI должен открыть Home overview и показать оригинальную компоновку GUI, но это не функциональный AI agent.

## Хранение и sandbox

Iframe намеренно создаёт opaque origin. Поэтому browser `localStorage` и IndexedDB недоступны или могут бросать `SecurityError`.

Прототип использует только memory storage:

- `hub-storage.ts` создаёт in-memory `Storage` и best-effort подменяет недоступный `localStorage` до выполнения upstream modules;
- `hub-entry.tsx` передаёт тот же storage как `platform.storage` и не создаёт browser IndexedDB draft store;
- patch `0001-use-platform-storage-on-web.patch` разрешает web platform использовать optional `platform.storage`; поведение upstream без custom `platform.storage` не меняется.
- patch `0002-tolerate-opaque-origin-storage.patch` делает два upstream чтения `localStorage` exception-safe: даже `typeof localStorage` в opaque-origin Chromium бросает `SecurityError` до входа в `try`.

Ничто не сохраняется между перезагрузками iframe. Это соответствует требованию первого этапа: initial memory storage, без backend persistence.

## Service worker и загрузка assets

`hub-entry.tsx` не регистрирует service worker, а `vite.hub.config.ts` не подключает upstream PWA plugin. Build script падает, если `sw.js` всё же появился.

`web.config` внутри generated каталога добавляет:

- `Access-Control-Allow-Origin: *` — необходимо для module scripts из opaque origin;
- `Cross-Origin-Resource-Policy: cross-origin` — совместимость с будущими stricter embedder policies.

Эти заголовки применяются только к `/opencode-gui/*` и не открывают HUB API.

## React integration

React host находится в `WEB-itinvent/frontend/src/pages/AiAgent.jsx`:

- route `/ai-agent`, lazy loader, fullscreen `hubBare` layout;
- permission gate `chat.ai.sandbox` (на текущей role matrix это admin-only experimental permission);
- menu item «AI-агент OpenCode» с той же permission;
- iframe строго `sandbox="allow-scripts"`, без `allow-same-origin`, без popups/downloads/forms;
- видимая плашка `MOCK` и текст о том, что файлы, команды и сеть недоступны.

## Известные ограничения прототипа

- Это UI embedding milestone, а не OC3/OC4: нет host bridge, document context, real sessions или backend proxy.
- Mutation endpoints не реализованы; нажатие действий внутри GUI может показывать ошибки upstream client.
- Статический bundle содержит upstream lazy chunks для возможностей, которые mock не использует. Они не загружаются в браузер без соответствующих actions, но увеличивают размер generated output. Оптимизация bundle — отдельная задача после подтверждения UX.
- Настройки и routing внутри GUI работают только на memory state; после reload всё возвращается к первоначальному виду.
