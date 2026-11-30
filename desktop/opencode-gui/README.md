# OpenCode GUI prototype (OC2)

Это встраиваемый прототип оригинального SolidJS GUI OpenCode в HUB-IT. Архитектура — вариант C: React-страница HUB открывает статически собранный GUI в изолированном `<iframe sandbox="allow-scripts">` без `allow-same-origin`.

## Сборка

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File desktop/opencode-gui/build-opencode-gui.ps1
```

Скрипт:

1. проверяет upstream commit `fc31a485317970bcf6be7b431a9830aaef875731` (OpenCode `v2.4.2`);
2. экспортирует upstream в throwaway-копию `artifacts/opencode-gui/run-*/upstream` — сам upstream checkout не изменяется;
3. применяет reviewed patches из `upstream-patches/v2.4.2/` и копирует additive package overlay из `upstream-package/v2.4.2/`;
4. устанавливает зависимости Bun 1.4.4 (`--frozen-lockfile --ignore-scripts`);
5. собирает только `packages/app/hub.html` через `packages/app/vite.hub.config.ts`;
6. публикует generated static assets в `WEB-itinvent/frontend/public/opencode-gui/`.

Каталог `WEB-itinvent/frontend/public/opencode-gui/` является generated artifact и не коммитится. Промежуточные зависимости и build workspace лежат в игнорируемом `artifacts/opencode-gui/`.

Параметры `-UpstreamRoot` и `-BunExe` можно переопределить для другой Windows-машины. `-SkipDependencyInstall` допустим только при повторном использовании уже подготовленного workspace; обычный прогон должен устанавливать зависимости сам.

## Что именно является mock

Mock находится в `upstream-package/v2.4.2/packages/app/src/hub-mock.ts` и реализуется через `Platform.fetch` — это штатная точка расширения upstream, а не второй AI backend.

Mock поддерживает bootstrap catalogs и ограниченный интерактивный session roundtrip в памяти:

- `GET /api/info` — фиктивная версия `2.4.2-hub-mock`;
- `GET /api/event` — SSE stream с durable `session.*` events и heartbeat-комментариями;
- `GET /api/location` — фиктивный location `C:/HUB/OpenCodeMock` и один project id `hub-opencode-prototype`;
- `GET /api/project` — один project `HUB OpenCode prototype`;
- `GET /api/session/active`, `/api/session` — active/archived session lists;
- `POST /api/session` — создание in-memory session;
- `POST /api/session/{id}/prompt` — enqueue prompt, streaming mock assistant response и durable execution events;
- `GET /api/session/{id}/message` — transcript user/assistant messages в upstream wire format;
- `GET/POST /api/session/{id}/inbox` — совместимость с client inbox flow;
- `POST /api/session/{id}/interrupt` — остановка незавершённого mock streaming;
- `POST /api/experimental/session/{id}/wait` — ожидание terminal execution state;
- catalogs `/api/agent`, `/api/model`, `/api/provider` — один mock primary agent `build`, одна mock model `HUB Mock Chat`, один mock provider;
- catalogs `/api/command`, `/api/integration`, `/api/mcp`, `/api/reference`, `/api/skill`, `/api/plugin`, `/api/permission/request`, `/api/form`, `/api/shell` — пустые массивы;
- `/api/mcp/resource` — пустые resources/templates;
- `/api/config`, `/api/config/shell`, `/api/permission/saved` — пустые массивы;
- `/api/vcs*` — фиктивная ветка `hub-mock`, пустые status/diff;
- `/api/websearch/providers` — пустой список;
- `/api/experimental/usage/limits` — `null`.

Mock ответ детерминирован и честно сообщает, что real OpenCode runtime, documents, tools и LLM Gateway ещё не подключены. Все sessions живут только в памяти текущего iframe и исчезают после reload.

Неперечисленные endpoints и mutations возвращают `404` с `hub.mock.unimplemented`. Shell/tools, terminal/PTY, filesystem, MCP servers, integrations, permissions, provider configuration, public sharing, updates и реальные LLM calls в этом прототипе **не работают by design**. Скрытие upstream GUI plugins не является security boundary: ограничение должен enforcing'ить будущий host/pipe broker.

## Хранение и sandbox

Iframe намеренно создаёт opaque origin. Поэтому browser `localStorage` и IndexedDB недоступны или могут бросать `SecurityError`.

Прототип использует только memory storage:

- `hub-storage.ts` создаёт in-memory `Storage` и best-effort подменяет недоступный `localStorage` до выполнения upstream modules;
- `hub-entry.tsx` передаёт тот же storage как `platform.storage` и не создаёт browser IndexedDB draft store;
- patch `0001-use-platform-storage-on-web.patch` разрешает web platform использовать optional `platform.storage`; поведение upstream без custom `platform.storage` не меняется;
- patch `0002-tolerate-opaque-origin-storage.patch` делает upstream чтения `localStorage` и запись locale cookie exception-safe: в opaque-origin Chromium даже `typeof localStorage` бросает `SecurityError`, а `document.cookie` недоступен для записи;
- patch `0003-tolerate-opaque-origin-web-locks.patch` отключает Web Locks coordinator для opaque origin: API существует, но Chromium отклоняет каждый `navigator.locks.request` в таком sandbox.

Ничто не сохраняется между перезагрузками iframe. Это осознанное ограничение этапа: initial memory storage, без backend persistence.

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
- обычный режим — `hubTransport=bridge` с per-load `hubBridgeToken`; видимая плашка показывает состояние bridge, а не mock;
- полностью mock backend разрешён только при явном `hubTransport=mock` и должен быть видимо помечен как test/mock mode.

## Frame bridge protocol v1

Протокол состоит из двух разных границ. React host является единственной доверенной точкой перевода между ними; native envelope не содержит отдельного frame-token credential, а native authority не раскрывается в iframe.

### Opaque iframe ↔ React host

React host создаёт токен ровно из 16 байт через `crypto.getRandomValues` (32 lowercase hex chars) на каждый iframe instance и передаёт его только в query этого instance: `hubTransport=bridge&hubBridgeToken=<token>`. Любое сообщение opaque iframe проверяется по точному `event.source === iframe.contentWindow`, версии `1`, точному token и закрытой схеме; поля сверх схемы отбрасываются вместе с сообщением. Token ротируется при reload iframe и смене пользователя. Перед созданием replacement binding старый controller один раз отправляет native `opencode.revoke`.

Сообщения iframe → React:

- `opencode.hello`: `{version,type,token,transport}`, где `transport` — `bridge` или явный `mock`;
- `opencode.request`: `{version,type,token,requestId,method,url,path,headers,bodyBase64}`;
- `opencode.abort`: `{version,type,token,requestId}`.

`requestId` — `req_` + 32 lowercase hex chars. `url` должен быть canonical `https://hub-opencode.local/...`, а `path` — точно соответствующий `pathname + search` внутри `/api` (до 2048 UTF-8 bytes). В первом native relay slice допускаются только `GET` и `POST`. Request headers — только lowercase `accept` и/или `content-type`; `authorization`, `cookie`, `host`, `origin` и любые другие headers запрещены. Тело — base64 не более 48 KiB **до** base64 (это значение согласовано с 96 KiB JSON transport budget текущего WebView2 host). Активных request IDs — не более 16, дополнительно действует лимит 120 requests/minute на token; schema-valid запросы сверх rolling budget молча отбрасываются без amplification.

Ответы React → iframe имеют тот же token/requestId:

- `opencode.ready` / `opencode.unavailable` завершают handshake;
- `opencode.responseStart`: `{version,type,token,requestId,status,statusText,headers}`; response headers заранее сужаются до `content-type`, cache metadata, `retry-after`, `vary` или `x-accel-buffering`;
- `opencode.responseData`: `{version,type,token,requestId,dataBase64}`, не более 64 KiB binary за chunk;
- `opencode.responseEnd`: `{version,type,token,requestId,error}`, где `error` — `null` или `{code,message}`.

### React host ↔ WebView2 native host

Native WebView2 envelope не содержит отдельного frame-token credential и canonical URL; доверие проверяет сам WebView2 host по trusted document origin. React использует unique per-frame lifecycle/request IDs для correlation и отправляет:

- `opencode.open`: `{version,type,requestId,user}` для bind/start isolated broker; `user` содержит numeric `hubUserId`, bounded `hubUsername` и optional non-negative `sessionGeneration`; если legacy auth payload не даёт display username, React использует стабильную decimal-форму того же numeric id как bounded fallback, не выдумывая другого principal;
- `opencode.apiRequest`: `{version,type,requestId,method,path,headers[,bodyBase64]}`;
- `opencode.cancel`: `{version,type,requestId,targetRequestId}` с отдельным control request id;
- `opencode.revoke`: `{version,type,requestId}` при token rotation, unmount/logout/account switch, handshake failure и dispose.

Native host отвечает:

- `opencode.openResult`/`opencode.bindResult`: `{version,type,requestId,status,workingDirectory}`; `status: "bound"` переводится React в tokenized `opencode.ready` для iframe;
- `opencode.error`: `{version,type,requestId,code,message}`; до `responseStart` React переводит его в bounded synthetic HTTP error response для fetch consumer, после start — в terminal `responseEnd.error`;
- `opencode.responseStart`/`opencode.responseData`/`opencode.responseEnd` без token; React проверяет закрытую схему и добавляет token только при пере отправке в точный iframe `contentWindow`.

Bridge собирает chunks в настоящий `Response` с `ReadableStream`, поэтому `/api/event` SSE продолжает работать. Нестриминговый response ограничен 8 MiB; SSE по суммарному размеру не ограничивается, но остаются лимиты chunk size, active requests, cancellation и handshake/header timeouts. Текущий C# host отправляет chunks до 16 KiB, и React validation enforcing'ит именно этот native limit; iframe-side parser оставляет более широкую транспортную границу 64 KiB только как forward-compatible outer bound. При отсутствии WebView2, handshake/bind failure или security failure bridge возвращает явный `503` `hub.bridge.unavailable`; автоматического fallback в mock нет. Endpoint policy, ownership созданных sessions, artifact validation и запуск isolated runtime принадлежат C# host и намеренно не дублируются frontend'ом.

## Известные ограничения прототипа

- Это UI embedding и narrow transport milestone, а не production agent: document context, real OpenCode runtime authorization model и backend proxy зависят от отдельной host/Pipe Broker интеграции.
- Mock streaming эмулирует SSE/protocol ordering, но не доказывает настоящий LLM lifecycle.
- После reload iframe все sessions и transcript исчезают.
- Статический bundle всё ещё содержит часть unused upstream assets/chunks. Они не должны загружаться без соответствующих actions, но увеличивают generated output. Bundle optimization — отдельная задача.
- Настройки и routing внутри GUI работают только на memory state.
- C# WebView2 host adapter к Pipe Broker реализуется отдельно; до его готовности bridge mode обязан оставаться явно unavailable и не переходить на mock.
