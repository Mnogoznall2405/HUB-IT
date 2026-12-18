# P18. Стартовый JS веб-чата после P17

**В первой паре A/B вход в `/chat` из загруженной оболочки стал меньше на 25 649 байт JS, 4 793 байта gzip (1,64%).** Обязательных файлов осталось 48. Первое меню в B стоило на 4 021 байт gzip и один файл больше; вход вместе с первым меню — на 772 байта gzip меньше. Это сравнение размеров, не времени загрузки.

**После замера исправлен prefetch:** в изолированной браузерной проверке меню осталось одно динамическое подключение вместо двух. Ошибка загрузки больше не оставляет необработанный промис, повтор действительно отправляет новый запрос. Полное приложение после этой правки повторно не собирали: таблица ниже — про исходную пару, не финальные размеры сборки.

## Парное сравнение до исправления prefetch

Один снимок рабочего дерева с P17 и текущими изменениями на момент копирования. Поэтому исходный `warm` здесь **291 427**, а не 290 115 байт gzip из старого отчёта P17. В B изменены только `src/pages/chat/ChatPageContent.jsx` и новый `src/pages/chat/ChatPageDialogsSection.jsx`. Файлы рабочего дерева сверены по SHA-256 с проверенной копией B.

| Сценарий | JS-файлов A → B | JS, байт A → B | gzip, байт A → B |
| --- | ---: | ---: | ---: |
| `ChatPageContent` | 1 → 1 | 677 993 → 652 344 | 194 516 → 189 740 |
| `route` | 68 → 68 | 1 982 089 → 1 956 440 | 627 250 → 622 447 |
| `shell` | 26 → 26 | 1 131 114 → 1 131 114 | 363 983 → 363 981 |
| `cold` | 74 → 74 | 2 062 284 → 2 036 635 | 655 410 → 650 615 |
| `warm` | 48 → 48 | 931 170 → 905 521 | 291 427 → 286 634 |
| Первое меню сверх `cold` | 12 → 13 | 89 268 → 104 431 | 30 931 → 34 952 |
| Медиа с меню сверх `cold` | 13 → 14 | 104 528 → 119 691 | 36 723 → 40 738 |
| Отправка с редактором и меню сверх `cold` | 16 → 17 | 128 957 → 144 120 | 45 932 → 49 956 |
| Подтверждение выхода/удаления из списка сверх `cold` | 0 → 1 | 0 → 3 722 | 0 → 1 774 |
| `warm` с первым меню | 60 → 61 | 1 020 438 → 1 009 952 | 322 358 → 321 586 |
| Весь JS приложения в manifest | 618 → 620 | 23 114 568 → 23 107 804 | 7 487 634 → 7 488 526 |

Как в [P17](P17_BUNDLE.md), суммируются уникальные чанки замыкания статических `imports`, включая корни, каждый минифицированный JS сжат `gzipSync` отдельно. `route` — `src/pages/chat/Chat.jsx`, `shell` — `index.html`, `MainLayoutRouteShell`, `AuthenticatedBootstraps`, `ChatCallsProvider`. `cold` — объединение `route` и `shell`, `warm` — разность `cold` и `shell`. Это обычный вход без открытых окон, sandbox и кода, зависящего от содержимого сообщений. Прямых импортов у основного чанка осталось 50, у маршрута 67. Порог 500 кБ всё ещё превышен.

**Поправка к `p17_bundle.mjs`:** первые пять строк и `all` взяты непосредственно из него. Для дополнительных сценариев в B нужно включить **также** `src/pages/chat/ChatPageDialogsSection.jsx` с его `imports`. Старый скрипт считает только `ChatDialogs` и зависимости: 30 938 байт gzip в B без 4 014 байт новой секции. В таблице учтены оба корня, без двойного счёта. Суммарный gzip всех JS вырос на 892 байта, хотя несжатый объём уменьшился на 6 764 байта.

## Изменение графа и поведения

- Источник свойств страницы уже плоский. Убрана перекладка по пяти разделам с немедленным объединением обратно. Хуки панелей получают тот же мемоизированный объект напрямую. Список, ветка, привязка к сообщению по ссылке и встроенное обсуждение не ждут загрузки диалогов.
- Из `cold` вышли `pickChatPageLayoutSections`, `useChatPageLayoutContext`, `useChatPageLayoutInputs`, `ChatPageDialogsLayer`, `buildChatPageDialogsLayerProps`, `useChatPageDialogsLayerProps` и `ChatPageConversationActionDialog`; новых исходников чата в `cold` нет. Сборка свойств меню теперь выполняется только в открытой секции. Сам `ChatDialogs` уже был отложен в P17. Подтверждение удаления/выхода загружается независимо. Vite, контроллеры, список чатов и сообщений не менялись.
- Секция использует существующий `lazyChatSurface`: локальный индикатор с доступным именем, ошибка с повтором и закрытием, кеширование успешного импорта. Закрытие во время загрузки адресовано запрошенному окну, не ветке. Выбор эмодзи рисует сама ветка; только ради него модальный индикатор не открывается. Обработчик жалобы остался вне меню.
- Проверка AST плоского объекта B против объединённых разделов A: совпали значения всех 258 передаваемых полей. В A `fileInputRef` в этой проекции был `undefined`, при этом сам файловый ввод по-прежнему получает ref через `ChatPageMessageChrome`. Обнаружено отдельно: старый `pickChatPageLayoutSections` отбрасывал `handlePollClose`, хотя `useChatPageDialogsLayerProps.js:150` вызывает его опционально. В P18 не включали новое действие остановки опроса попутно с оптимизацией; его стоит проверить отдельно.

## Воспроизведение и проверки

Отдельный стенд `.codex_tmp/p18-page-bundle/WEB-itinvent/frontend`: `src`, `scripts`, `public`, `index.html`, `package*.json`, `vite.config.js`. Без `.env`, `dist`, установки и сети. Локальные пакеты из `.codex_tmp/p17-integration/WEB-itinvent/frontend/node_modules` через junction по пакетам и `@scope`, `browser-image-compression` скопирован локально для Vite `?url`, `.vite*` свои. Node v26.13.0, Vite 7.3.2. Две сборки `write:false` в production-режиме через неизменённый `p17_bundle.mjs`; `closeBundle` работал с одноразовыми копиями SW/manifest в `sw-*`. Снимок страницы A — `../../ChatPageContent.base.jsx`, графы — `../../before.json`, `../../after.json`.

Из каталога `frontend` стенда (PowerShell):

```powershell
$env:NODE_OPTIONS = "--require=$((Resolve-Path ../../block-net.cjs).Path)"
$env:GOMAXPROCS = '2'
$env:VITE_CHAT_ENABLED = '1'
$env:VITE_CHAT_WS_ENABLED = '1'
$env:VITE_TASK_DISCUSSION_CHAT_ENABLED = '1'
# Для новой пары на A: node ../../../../chat-rust-experiment/p17_bundle.mjs before
# На B: node ../../../../chat-rust-experiment/p17_bundle.mjs after
# Повторный расчёт без сборки с поправкой на корень меню:
node ../../replay.cjs
node node_modules/vitest/vitest.mjs run ChatPageContent.smoke.test.jsx useChatThreadSection.test.jsx useChatPageDialogsLayerProps.test.js ChatDialogs.test.jsx useChatConversationActionsController.test.js useChatUrlConversationBootstrap.test.js lazyChatSurface.test.jsx --maxWorkers=1 --minWorkers=1
node node_modules/vitest/vitest.mjs run P18DeferredLab.test.jsx -t 'keeps the direct route' --maxWorkers=1 --minWorkers=1
```

Vitest 3.2.4: **44/44** в семи файлах (`../../targeted.json`), плюс **1/1** адресный сценарий только на стенде (`../../focused.log`). В jsdom на основе smoke-фикстуры с подменёнными API и layout проверены вход по `?conversation=conv-10`, два отклонения загрузчика новой секции, закрытие ошибки, повтор с настоящим меню, Escape и отмена удаления с сохранением URL и ветки. Остальные четыре скопированных smoke-теста в этом запуске исключены фильтром и повторно не считались. Тесты в JS manifest не попали.

## Проверка и исправление prefetch после B

**Воспроизведение:** в Chromium 153.0.8010.12 обработчик открытия меню из `useChatComposerUiController.js:17` запускал `void loadChatDialogsModule()` с импортом `ChatDialogs`, а страница отдельно импортировала `ChatPageDialogsSection`. При прерывании первого запроса возникал `unhandledrejection`. Если `vite:preloadError` отменён, Vite мог вернуть `undefined`: тогда уже сам обработчик `lazyChatSurface` падал при чтении `default`. Простого сброса промиса недостаточно: Chromium запомнил ошибку модуля, нажатие «Повторить» с тем же URL не давало второго запроса (`menu-before.log`, `menu-after.log`).

**Исправление:** `useChatDialogsController.js:3–40` разделяет один промис между предварительной загрузкой и открытием. На отказе сбрасывается кеш, обработчик прикреплён к исходному промису даже для `void`; получатели по-прежнему видят отказ. `ChatPageDialogsSection.jsx` статически включает `ChatDialogs`, `(await loadChatDialogsModule()).default` по-прежнему означает компонент с готовыми props. `ChatPageContent.jsx:12–17,99` получает секцию со сборкой props через тот же загрузчик. Старый `ChatPageDialogsLayer.jsx` теперь тоже поддерживает повтор вместо кеширования ошибки через `React.lazy`.

Повтор для упавшего чанка использует `?retry=1`, затем `?retry=2` и т. д. Только если Vite сообщил URL `ChatPageDialogsSection-<хеш>.js` из **того же каталога** сборки, что и загрузчик. Произвольный адрес из сообщения не импортируется. Обработчик `vite:preloadError` временный и не перехватывает глобальную политику `main.jsx:35–53`: первая ошибка может вызвать штатную однократную перезагрузку. Это проверено с сохранением URL; после перезагрузки меню открывали снова вручную. Отказы других зависимостей, иной формат ошибки/имени чанка и другие браузеры не проверены.

**Адресная проверка на том же стенде:** Playwright с `offline: true`, запретом SW и перехватом всех запросов. Vite `write:false` собирал в памяти только стенд меню, не приложение; посторонние динамические импорты исключены. В браузере прерывался настоящий запрос JS (`route.abort`), а не подменялся результат загрузчика. Новый и прежний способы открытия прошли по шесть сценариев: успех, обрыв, отменённый `vite:preloadError`, отказ отдельного prefetch до открытия, штатный обработчик из `main.jsx` с одним reload, два последовательных обрыва. Во всех 12 случаях `pageerror` и `unhandledrejection` отсутствовали, пункт «Поиск» появлялся, проверены Escape и повторное открытие. В покое за 1,1 с — ноль запросов меню, при обычном открытии — один запрос динамического корня. Это не число всех файлов `dialogsExtra` в полном приложении.

```powershell
# Из frontend стенда с теми же флагами и блокировкой сети, что выше:
node p18-menu.mjs current
node p18-menu.mjs legacy
node node_modules/vitest/vitest.mjs run ChatPageDialogsLayer.test.jsx useChatDialogsController.test.js ChatPageContent.smoke.test.jsx useChatComposerUiController.test.js --maxWorkers=1 --minWorkers=1
```

Vitest: **12/12** в четырёх файлах плюс повторный адресный сценарий прямой ссылки **1/1** (`P18DeferredLab.test.jsx`). Результаты стенда: `../../menu-current.log`, `../../menu-legacy.log`, `../../menu-focused.log`, `../../menu-direct.log`. Повторно выполненные проверки не суммируются с предыдущими. Нагрузочных тестов, публикации и перезапуска не было.
