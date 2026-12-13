# OpenCode GUI prototype (OC2)

Это встраиваемый прототип оригинального SolidJS GUI OpenCode в HUB-IT. Архитектура — вариант C: React-страница HUB открывает статически собранный GUI в изолированном sandboxed iframe. В WebView2 используется canonical isolated origin `https://hub-opencode.local/opencode-gui/`; browser fallback остаётся opaque-origin embedding без `allow-same-origin`.

## Сборка

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File desktop/opencode-gui/build-opencode-gui.ps1
```

Скрипт:

1. проверяет upstream commit `891bb1ba27226896e237752663fa4d9e5067ed1d` (OpenCode `v2.4.5`);
2. экспортирует upstream в throwaway-копию `artifacts/opencode-gui/run-*/upstream` — сам upstream checkout не изменяется;
3. применяет перечисленные в манифесте патчи и копирует overlay; актуальная серия лежит в `upstream-patches/v2.4.5/`; каталог `v2.4.2` сохраняется как историческая запись происхождения набора;
4. устанавливает зависимости Bun 1.4.4 (`--frozen-lockfile --ignore-scripts`);
5. собирает только `packages/app/hub.html` через `packages/app/vite.hub.config.ts`;
6. публикует generated static assets в `WEB-itinvent/frontend/public/opencode-gui/`;
7. записывает контрольные суммы манифеста, overlay и всего дерева GUI в `artifacts/opencode-gui/provenance.json` для проверки при упаковке Desktop. С `-PreviewOutputRoot` запись сохраняется отдельно в `run-*-provenance.json` и не заменяет сведения о штатной сборке.

Каталог `WEB-itinvent/frontend/public/opencode-gui/` является generated artifact и не коммитится. Промежуточные зависимости и build workspace лежат в игнорируемом `artifacts/opencode-gui/`.

Параметры `-UpstreamRoot` и `-BunExe` можно переопределить для другой Windows-машины. `-SkipDependencyInstall` допустим только при повторном использовании уже подготовленного workspace; обычный прогон должен устанавливать зависимости сам.

## Backend transport: bridge, не mock

В текущей интеграционной ветке in-frame mock backend удалён. `hub-entry.tsx` подключает `Platform.fetch` к `hub-bridge.ts` — postMessage transport, который проксирует `/api` запросы через React host в доверенный native WebView2 host (pipe broker). Все данные приходят от изолированного реального OpenCode runtime; никаких фиктивных каталогов, sessions или ответов в bundle нет. При отсутствии native host bridge возвращает явный `503 hub.bridge.unavailable` без fallback в mock.

Server hardwired: единственное подключение — canonical `https://hub-opencode.local/` с `authToken: false`; в URL нет ни `auth_token`, ни выбора произвольного сервера.

## Employee lockdown (patch 0006)

Patch `0006-employee-lockdown-ui.patch` добавляет модуль `packages/app/src/runtime/employee-lockdown.ts` с проверкой глобального флага `__HUB_ASSISTANT_EMPLOYEE__`, который `hub-entry.tsx` устанавливает в `true` до любого lazy чтения, а также ставит `html[data-hub-assistant="employee"]` для CSS-гейтов из `public/hub-assistant.css`. Флаг — compile-time corporate embedding gate; upstream build без overlay не затрагивается.

При активном lockdown:

- composer не регистрирует ни одной команды (`commands.tsx`) — command palette пуст для composer scope;
- shell mode полностью отключён: пункт меню скрыт (`editor.tsx`), ввод `!` не переключает режим (`suggestions/machine.ts` — и в input trigger, и в самом `enterShell`), touch-bar action `composer-shell` скрыт;
- фильтруются `prompt.mode.*` команды из других источников (`composer/model.ts`);
- выбор модели закрыт на всех уровнях: agent/model chips скрыты (`editor.tsx` + CSS на `composer-controls`), `DialogSelectModel` самозакрывается и рендерит null (`select-dialog.tsx`), `ProviderTip` не показывается (`tip.tsx`), `DialogConnectProvider` самозакрывается (`connect/dialog.tsx`);
- server picker закрыт: `DialogServer` самозакрывается (`servers/connect/dialog.tsx`), `ConnectServerScreen` не рендерит server management (`servers/connect/screen.tsx`);
- settings: server-scoped pages (projects, workspaces, providers, models, extensions, servers), experimental и pairing скрыты из навигации (`shell.tsx`); прямые URL на эти табы (включая project-scoped settings views и legacy `tab=plugins`) редиректятся на general (`route.ts`); search index не выдаёт скрытые страницы и их записи (`search-index.ts`);
- upstream GUI plugins debug/terminal/review/pairing/updater/ssh/wsl удалены из `gui-plugins/renderer.ts` compose (defense-in-depth поверх пустого overlay `builtins.ts`).

Lockdown — UX hardening, а не security boundary: enforcing capabilities принадлежит host/pipe broker.

## Хранение и sandbox

В версии 2.4.5 патчи `0016` и `0021` работают вместе. При переходе из
черновика в беседу Solid может приостановить отрисовку. Если отложенная
запись сработала до завершения перехода, она увидит прежнее состояние.
После завершения перехода `0021` заново планирует запись изменённого
хранилища, только если таймера уже нет. Проверка в `persist.test.ts`
воспроизводит этот порядок событий через `Suspense` без ожидания по таймеру.

Есть два разных embedding mode:

- **WebView2/canonical:** React открывает `https://hub-opencode.local/opencode-gui/` со stable `hubUserKey=u<hubUserId>` в query. `public/hub-storage-preload.js` — classic render-blocking script, который strict-validates scope и подменяет `localStorage` до evaluation любых module-split upstream chunks. При валидном scope direct stock keys физически живут как `u<id>.<key>`, а `platform.storage` — как `u<id>.<storageName/default>:<key>`; IndexedDB draft store создаётся как `opencode-drafts-u<id>`. malformed/missing/unsafe scope — memory-only без draft database и без fallback в unscoped canonical profile. Если isolated storage нельзя установить, embed fails closed.
- **browser fallback:** прежний opaque-origin iframe без `allow-same-origin`; browser `localStorage`/IndexedDB недоступны или бросают `SecurityError`, поэтому client state остаётся memory-only и не сохраняется между reload.

Связанные patches/overlay:

- `hub-storage.ts` создаёт memory/scoped `Storage` factories и использует state, опубликованный preload script;
- `hub-entry.tsx` передаёт namespaced `platform.storage` только на canonical origin и создаёт scoped IndexedDB draft store только при валидном `hubUserKey`;
- patch `0001-use-platform-storage-on-web.patch` разрешает web platform использовать optional `platform.storage`; поведение upstream без custom `platform.storage` не меняется;
- patch `0011-user-scoped-client-persistence.patch` позволяет `createBrowserDraftStore` принять database name и убирает `removePersisted` через тот же `platform.storage`, что writes;
- patch `0002-tolerate-opaque-origin-storage.patch` делает upstream чтения `localStorage` и запись locale cookie exception-safe: в opaque-origin Chromium даже `typeof localStorage` бросает `SecurityError`, а `document.cookie` недоступен для записи;
- patch `0003-tolerate-opaque-origin-web-locks.patch` отключает Web Locks coordinator для opaque origin: API существует, но Chromium отклоняет каждый `navigator.locks.request` в таком sandbox.

Legacy unscoped canonical keys/databases не мигрируются: до per-user scope их владельца нельзя надёжно определить.

## Service worker и загрузка assets

`hub-entry.tsx` не регистрирует service worker, а `vite.hub.config.ts` не подключает upstream PWA plugin. Build script падает, если `sw.js` всё же появился.

`web.config` внутри generated каталога добавляет:

- `Access-Control-Allow-Origin: *` — необходимо для module scripts из opaque origin;
- `Cross-Origin-Resource-Policy: cross-origin` — совместимость с будущими stricter embedder policies.

Эти заголовки применяются только к `/opencode-gui/*` и не открывают HUB API.

## React integration

React host находится в `WEB-itinvent/frontend/src/pages/AiAgent.jsx`:

- маршрут `/ai-agent` загружается лениво в оболочке портала с навигацией и встроенным заголовком;
- единый пункт «HUB Assistant» и маршрут используют `canOpenAssistant`. Локальный OpenCode требует WebView2 и `chat.ai.sandbox`;
- в браузере и без права на локальный режим доступна серверная беседа `corp-assistant`, если включён чат и есть `chat.read` и `chat.ai.use`. Это не iframe и не локальная история Desktop;
- WebView2 открывает `https://hub-opencode.local/opencode-gui/` с `sandbox="allow-scripts allow-same-origin"`. Сохранение документа выполняется через HUB, не через загрузки iframe;
- параметры iframe: новый `hubBridgeToken` на каждое открытие, стабильный `hubUserKey=u<hubUserId>` и `color-scheme=dark|light`. При переключении темы портал пересоздаёт iframe; patch `0017-boot-color-scheme-query-param.patch` и `oc-theme-preload.js` применяют тему до первого кадра;
- при ошибке подключения интерфейс показывает состояние моста без подмены ответов тестовой моделью.

## Frame bridge protocol v1

Протокол состоит из двух разных границ. React host является единственной доверенной точкой перевода между ними; native envelope не содержит отдельного frame-token credential, а native authority не раскрывается в iframe.

### Sandboxed iframe ↔ React host

React host создаёт токен ровно из 16 байт через `crypto.getRandomValues` (32 lowercase hex chars) на каждый iframe instance и передаёт его только в query этого instance как `hubBridgeToken=<token>`. Любое сообщение iframe проверяется по точному `event.source === iframe.contentWindow`, версии `1`, точному token и закрытой схеме; поля сверх схемы отбрасываются вместе с сообщением. Token ротируется при reload iframe и смене пользователя. Перед созданием replacement binding старый controller один раз отправляет native `opencode.revoke`.

Сообщения iframe → React:

- `opencode.hello`: `{version,type,token,transport}`, где единственный допустимый `transport` — `bridge`;
- `opencode.request`: `{version,type,token,requestId,method,url,path,headers,bodyBase64}`;
- `opencode.abort`: `{version,type,token,requestId}`.

`requestId` — `req_` + 32 lowercase hex chars. `url` должен быть canonical `https://hub-opencode.local/...`, а `path` — точно соответствующий `pathname + search` внутри `/api` (до 2048 UTF-8 bytes). В первом native relay slice допускаются только `GET` и `POST`. Request headers — только lowercase `accept` и/или `content-type`; `authorization`, `cookie`, `host`, `origin` и любые другие headers запрещены. Тело — base64 не более 48 KiB **до** base64 (это значение согласовано с 96 KiB JSON transport budget текущего WebView2 host). Активных request IDs — не более 16, дополнительно действует лимит 120 requests/minute на token; schema-valid запросы сверх rolling budget молча отбрасываются без amplification.

Ответы React → iframe имеют тот же token/requestId:

- `opencode.ready` / `opencode.unavailable` завершают handshake;
- `opencode.responseStart`: `{version,type,token,requestId,status,statusText,headers}`; response headers заранее сужаются до `content-type`, cache metadata, `retry-after`, `vary` или `x-accel-buffering`;
- `opencode.responseData`: `{version,type,token,requestId,dataBase64}`, не более 64 KiB binary за chunk;
- `opencode.responseEnd`: `{version,type,token,requestId,error}`, где `error` — `null` или `{code,message}`.

### Startup handoff (patch 0017, overlay `src/runtime/hub-startup.ts`)

Пока iframe грузит bundle, а broker поднимает runtime, React host показывает собственную лёгкую startup-поверхность (`components/aiAgent/AssistantStartupSurface.jsx`) поверх inert iframe — второго WebView2 и копии GUI нет. Она показывает только реальные факты lifecycle (grant/запуск среды/`openResult bound`, загрузка iframe, milestones GUI), без процентов, и даёт печатать черновик.

- iframe → React `opencode.startup`: `{version,type,token,phase}`, `phase` ∈ `booting` (канал есть, GUI умеет принять черновик; повтор 0/250/900 мс как у hello), `shell` (первый stock composer смонтирован и отрисован, два rAF), `composer` (каталог готов, отправка возможна).
- React → iframe `opencode.startupHandoff`: `{version,type,token,handoffId,text,focus}`; `handoffId` — `hnd_` + 32 hex, `text` ≤ 32 768 символов (может быть пустым), `focus` — переводить ли фокус в composer. Отправляется ровно один раз на frame instance после `shell`; до этого черновик заморожен (после завершения IME-композиции).
- iframe → React `opencode.startupHandoffApplied`: `{version,type,token,handoffId}` — только после записи текста в состояние composer. Повторная доставка того же `handoffId` не вставляет текст второй раз, но подтверждается снова. Текст вставляется в пустой composer или дописывается через stock `appendPrompt` к восстановленному черновику.

Черновик хранится только в памяти документа портала для одного HUB user (уход со страницы, retry, переподключение его не теряют; другой аккаунт и reload его не видят) и очищается только по подтверждению. Без подтверждения за 3 с, у GUI без startup-канала (нет `booting` через 4 с после `load` и `bound`) или без `shell` через 30 с после `bound` (аналог upstream `HYDRATION_TIMEOUT_MS`) поверхность всё равно уходит, а текст остаётся в уведомлении «Скопировать текст». Переход — штатный upstream crossfade 300 мс `ease-out`, при `prefers-reduced-motion` мгновенный. «Остановить запуск» снимает iframe, и cleanup отправляет обычный `opencode.revoke`.

Сообщения не дают iframe новых прав: всё проходит те же проверки `event.source`, token и exact keys, что и bridge, а авторизация остаётся у C# host/broker. Патч 0017 написан для активной цепочки `v2.4.2` (upstream 2.4.3). При миграции на 2.4.5 (PR #140) его нужно перенести вместе с остальными патчами: затронутый `composer/model.ts` в 2.4.5 изменился, `prompt-parts.appendPrompt` остался.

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

- Запуск с серверной проверкой гранта и изолированным runtime реализован через DesktopBridgeHost и OpenCodeBrokerHost. Проверки на локальном стенде не подтверждают доступность production-интеграций.
- Employee lockdown в GUI — UX hardening поверх policy enforcements host/pipe broker; он не заменяет server-side mediation провайдеров и моделей. Runtime QA lockdown-сценариев (direct URLs, shell-mode ввод, model chip, command palette, server dialogs) ещё не выполнялся в живом WebView2.
- Lifetime server-side sessions/transcript принадлежит isolated runtime/host broker; reload iframe всегда пересоздаёт frame bridge token, но не является сам по себе механизмом wipe runtime data.
- Статический bundle всё ещё содержит часть unused upstream assets/chunks. Они не должны загружаться без соответствующих actions, но увеличивают generated output. Bundle optimization — отдельная задача.
- В WebView2 настройки, вкладки и черновики привязаны к пользователю HUB. Веб-беседа не переносит локальную историю.
- Проверки реального WebView2 с тестовыми ответами модели и их ограничения описаны в [инструкции QA](../../documentation/hub-assistant/DESKTOP-PROFILE-RUNBOOK.md).
