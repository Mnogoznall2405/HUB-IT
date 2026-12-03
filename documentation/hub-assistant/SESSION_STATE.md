## Model B — проверка персистентности и регресса MCP (PR #116)

### Актуальная точка продолжения: отправка и восстановление текста подтверждены

- Один чистый запуск локального QA на `7b81b317` с локальными правками canonical origin; комплект помечен `kit-20261202-045044-447091f3`, поэтому это не проверка нового запечатанного MSI. Не было повторного reload. Автоматический клик попал до первого ответа `/api/agent` и до `provider.updated`/`model.updated`: первые каталоги провайдеров и моделей ответили `200` с пустыми массивами, повторные — `200` с `hub` и `auto`, `fast`, `reasoning`, `vision`. `/api/agent` вернул семь агентов, `/api/config` — `[]`. Тела каталогов в WebView и iframe совпадают, каталог и запрос адресуют одну рабочую директорию. Устойчивый `held` не подтверждён; прежняя формулировка о доказанной причине неверна.
- В той же вкладке пользователь нажал «Отправить» после загрузки каталогов. `POST /api/session` и `POST /api/session/{id}/prompt` вернули `200`; в SSE есть `session.text.delta` и `session.execution.succeeded`, в GUI видны отправленный синтетический текст и отдельный ответ `OK`. `prompt`, а не `POST .../message`, — штатный путь OpenCode 2.4.3. Изменения composer, ослабление проверки готовности и расширение разрешений для worktree/flag не обоснованы.
- Сравнение с pinned OpenCode 2.4.3 выполнено на штатных HTTP-handler'ах с локальным fixture без egress: `agent`, `model`, `provider` отвечают `{location,data}`, `config` отдаёт массив. В интеграции Response Projection убирает `activation` и `package` провайдера, но Promise SDK разбирает JSON без валидации этих полей, а используемый GUI нормализатор их не читает. Каркас каталогов сохранён; отсутствие буквального имени DeepSeek в публичном каталоге не ошибка: Gateway использует псевдонимы.
- После штатного закрытия вкладка сначала открыла новый draft: `0009` обходит штатный Home. Через видимый заголовок удалось открыть **тот же** диалог и прочитать оба сообщения. После аварийного закрытия **тот же** ID открылся через GUI, но timeline не загрузился. Детали ErrorBoundary: `ClientError: Transport` / `endpoint-denied`. Кадр `solid-DDjHjt1A.js:1:30500` — это `session.inbox.list` в `packages/client/src/solid/data.ts` (реальный `GET /api/session/{id}/inbox`). Это отказ загрузки истории, а не доказанная потеря SQLite. SQLite напрямую не открывалась.
- В `cc784484` Broker разрешает ровно `GET /api/session/{id}/inbox` без query как `SessionBound`. Чужая/неизвестная сессия, изменения и дочерние пути остаются запрещены. Регрессия воспроизведена тестом до правки; после неё 31/31 целевых тестов прошло. Новый PerfBench с исправлением после штатного закрытия и после аварии восстановил через GUI тот же ID и оба сообщения; фактические ответы `/inbox` — `200` в обоих прогонах. При входе по-прежнему появляется новый draft; сохранённый диалог открыт через UI, а не автоматически.
- Продолжение выявило отдельный блокер: `POST /prompt` вернул `200` без нового `POST /api/session`, Gateway завершил запрос, но GUI не получил ответ. `RestoreOwnerAsync` восстанавливал HTTP-владение, но не добавлял сессию в `OpenCodeSessionFamilyTracker`. Исправлено в `6b2c9a80`: после успешного detail из привязанного хранилища регистрируется ровно совпавший ID и только его связь с родителем, без допуска родителя или соседних сессий. AppContainer-тест до правки видел сохранённый результат без `session.text.delta`; после — 27/27. В свежем QA PerfBench один клик «Отправить» в восстановленной сессии дал `200`, `session.text.delta`, `session.execution.succeeded` и ответ `QA-CONTEXT-RESTORED` в DOM. Оба коммита отправлены в ветку PR #116, не в `main`.
- `0009` целиком не избыточен: помимо `EmployeeChat`, в нём ограничения команд, Settings и Automations. На стенде вариант A открывает draft, хотя штатно сохранённый session tab существует. Для B использовать штатный `tabs.restoreReady()`/`tabs.restoreTab()` перед созданием нового черновика, не трогая остальные hunks. При переключении HUB-аккаунта один и тот же canonical origin и ключ сервера сами по себе не разделяют `tabs.info` и IndexedDB; нужны защита клиентского состояния и отдельный тест второго пользователя, прежде чем включать автоматическое восстановление.
- WebSearch/WebFetch: в pinned upstream Exa и TinyFish имеют код без ключа, но это не подтверждает квоты, условия или доступность корпоративной интеграции. WebFetch штатно проверяет схему и каждый redirect, но эти проверки не заменяют проверку публичности адреса/DNS на Gateway. Политики и сетевой контур оставлены без изменений до проверки маршрута и правил передачи данных.
- Document download cards доведены до живой приёмки на `kit-20261203-074229-556d3e23`: один assistant turn создал `qa-cards-report.docx` и `qa-cards-table.xlsx`; обе stock `AttachmentCard` были видимы рядом с tool-result, mouse click и keyboard Enter вызвали canonical broker `GET /api/hub-documents/download` со статусом 200 без навигации frame. После штатного перезапуска Desktop та же сессия восстановила обе карточки из durable JSON; повторный DOCX click вернул 200, blob `application/octet-stream` ровно 1189 байт и download-name. Evidence: `.codex_tmp/pr116-doccards-evidence.json`, `.codex_tmp/pr116-doccards-restart-evidence.json`. Это не upstream stock rendering сам по себе: OpenCode 2.4.3 не отображает не-image `Tool.FileContent`, поэтому применён узкий patch `0012`; binary document bytes не входят в model transcript. Ограничения: только простые lowercase `.docx`/`.xlsx` по существующей broker-политике, broker остаётся non-streaming с пределом около 8 MiB, аварийный restart именно карточек и timeline-next experimental UI не проверялись.
- Следующие шаги: изолировать клиентское состояние между HUB-аккаунтами, проверить 0009 A/B и затем ссылки на вложения и результаты после сбоя. Полный регресс и приёмка запечатанного комплекта пока не выполнены.
- В локальном диффе возвращена opaque-изоляция браузерного fallback; IndexedDB создаётся только на canonical origin. Контрактный тест сначала воспроизвёл ошибку sandbox; затем 42/42 frontend/bridge тестов и сборка в отдельный `.codex_tmp/pr116-opaque-preview` прошли. Generated `public/opencode-gui` не меняли. Canonical-origin блок пока не отправлен в PR: ещё нужны принудительная per-user изоляция браузерного состояния, комплектование Desktop GUI-ресурсами и проверка версии/происхождения артефакта. Независимая проверка также обнаружила, что `OpenCodeGrant` парсится, но не входит в список сообщений, отправляемых к обработчику продления гранта.
- Локальные артефакты: `.codex_tmp/pr116-catalog-once-evidence.json`, `.codex_tmp/pr116-stock-catalog-evidence.json`, `.codex_tmp/pr116-recovery-{before,graceful,crash}.json`, `.codex_tmp/pr116-recovery-{graceful,crash}-fixed.json`, `.codex_tmp/pr116-recovery-graceful-sse.json`, `.codex_tmp/pr116-continue-{once,fixed}-evidence.json`, `.codex_tmp/pr116-inbox-differential-review.md`. Не коммитить временные артефакты. Последний проверенный QA Desktop: `.codex_tmp/pr116-sse-desktop/HUB.Desktop.exe`, PID `34744`, CDP `19371`; при продолжении сначала сверить PID, путь, профиль и порты.

- Живой QA на `4b04bae7`: свежие loopback backend и WebView2 прошли вход и запуск AppContainer; локально созданы `storage.binding` и SQLite. Новый маршрут через frontend proxy вернул `401` без гранта и с недействительным грантом. Сценарий `write-read` не прошёл: GUI принял текст, но остался на `/opencode-gui/new-session`. Трасса WebView подтверждает ответы `200` для каталогов, но не содержит `POST /api/session` или обращения к DeepSeek. Параллельно backend фиксирует `database is locked` в своей QA SQLite; причинная связь с отсутствием POST не установлена. История, файлы и рестарты не зачтены.
- Проверка потока: WPF-обработчик передаёт lifecycle/API операции в очередь на `TaskScheduler.Default`; lookup владельца синхронно ждёт ответ на worker, поэтому не занимает Dispatcher, но может задержать следующие команды очереди. Живой замер на восстановленной сессии ещё не выполнен. Старое дерево с БД без маркера возвращает отдельный код `storage-binding-missing`, не открывая и не удаляя базу.
- Desktop перед открытием runtime сверяет существующий bearer-грант с `/api/v1/assistant/grant/binding`: сервер проверяет подпись, активную HUB-сессию и право на ассистента; Desktop сравнивает возвращённые субъект и `binding_id` с запросом WebView. Обновление гранта проходит ту же проверку. Новая система авторизации и БД не добавлены.
- Происхождение локального дерева: вне доступной агенту записи хранится `storage.binding` с Windows SID и подтверждённым HUB ID. Несовпадение или существующая БД без маркера отклоняются без миграции и удаления. Маркер не подписывает SQLite: обычные процессы с тем же Windows SID находятся внутри локальной границы доверия и могут изменять файлы этого пользователя. Защита от них потребовала бы отдельного привилегированного субъекта ОС. Не считать эту схему доказательством целостности БД после вмешательства процесса с тем же SID.
- Broker лениво восстанавливает запись в памяти по штатному `GET /api/session/{id}` в уже привязанном runtime. Только совпадающий ID из успешного ответа даёт доступ; неизвестная сессия не принимается из WebView. Интеграционный тест проверяет открытие восстановленной сессии и отказ второму HUB-аккаунту под тем же Windows SID. Сквозной QA на обновлённом backend ещё нужен.
- Продолжение: broker отклоняет обнаруженные reparse points в пути к workspace и SQLite до подготовки каталогов и перед изменением ACL. Выбор корня из окружения доступен только в явно включённом режиме разработки. Это не доказывает происхождение обычной SQLite и не закрывает конкурентную подмену дерева, принадлежащего Windows-пользователю. Тесты с junction в `data` и `project` и связанный набор MCP/Skills/персистентности прошли 8/8.
- Причина не импортировать ownership из SQLite вслепую: `StructuredOpenCodeUserBindingIssuer` проверяет структуру ID из WebView, но не связывает его с подтверждённым сервером владельцем гранта; проверка подписи и субъекта сейчас выполняется Gateway после запуска runtime. Для восстановления нужны серверно подтверждённая привязка до открытия БД и проверяемая граница хранения; список штатных сессий сам по себе не доказывает владельца. Проверка `session-not-owned` оставлена.
- Живой QA: свежая PerfBench-сборка из ветки PR #116 открыла в отдельном WebView2-профиле loopback-портал. Подтверждён экран `/login`; авторизованный прогон истории, файлов и DeepSeek не выполнен. Проба workspace Skills через `/api/skill` вернула пустой каталог, не показав даже утверждённый Skill; это не зачтено как негативная приёмка.
- Базовый срез: `fb3647bd`, ветка `feat/oc-opencode-desktop-integration`. OpenCode 2.4.3, границы Model B, `main` и production без изменений.
- MCP: тестовый harness копировал выборочные файлы и пропускал закреплённый `agent-tools/rg.exe`, на который рассчитан shim. После перехода на полный kit под нагрузкой обнаружилась отдельная гонка: второй ход не гарантировал, что фоновое подключение MCP уже завершено. Тест ждёт `connected` через штатный `GET /api/mcp` и по-прежнему требует `create_xlsx` в запросе к модели. Прямой stdio-тест теперь ждёт ответа `initialize` до отправки `tools/list`, чтобы последовательный читатель не потерял ответ. Оба теста прошли совместный выборочный прогон; версии, политики и продуктовые таймауты не менялись.
- Сериализация: конкурентный `BindAsync` раньше мог изменить DACL до отказа на lock-файле. Блокировка теперь берётся до создания AppContainer и изменения ACL; интеграционный сценарий проверяет неизменность DACL действующего runtime. Отдельный HUB-пользователь под тем же Windows SID в этом сценарии получает другой workspace и пустой список сессий.
- Полный Release-прогон `Hub.Desktop.Tests` с `HUB_RUN_OPENCODE_SHIM_TESTS=1`: 2423/2423. Включены негативные проверки подмены утверждённого Skill и переопределения источников в Init. Это не заменяет живую приёмку через Desktop/WebView2/DeepSeek.
- Восстановление записи SQLite через `GET /api/session` не равно открытию диалога: `OpenCodeBrokerHost` требует in-memory ownership для запросов `SessionBound` и `Prompt`, а регистрирует её только при создании сессии. После полного перезапуска Desktop этот реестр пуст. Следующий срез: восстанавливать привязку на основе штатных сессий только после проверки принадлежности постоянного хранилища, не принимая ID из WebView как доказательство владения.
- Границы, не подтверждённые приёмкой: ACL/подмена путей и reparse points, разные Windows-пользователи, защита от записи и удаления в `input/`, реальное восстановление трёх видов данных после закрытия и аварии Desktop. `input/` сейчас записывает shim: для защиты на уровне NTFS нужна доверенная запись вне токена агента, а не только правило инструмента Edit. Отдельно проверить, что Write/Edit в `work/` и `output/` сохраняются.
- Разные HUB-аккаунты под одним Windows SID нужно проверять на уровне приложения и AppContainer: файловая система не различает два обычных процесса с одним Windows SID. WebFetch/WebSearch остаются отключёнными до прохождения этих ворот и подготовки контролируемого Gateway.

## Model B — штатная SQLite OpenCode восстанавливается в новом AppContainer без копирования

- Каноническая сборка shim получила явный флаг `--persistent-sqlite`: с ним база размещается в `XDG_DATA_HOME/opencode/opencode.sqlite` (штатный механизм `database.path` OpenCode, не `:memory:`); без флага поведение продукта не изменилось — по-прежнему `:memory:`. Флаг использует только тестовый harness; Desktop продукт пока не переключён.
- `IsolatedProcessLaunchOptions` получил явный `PersistentWorkspaceRoot`: рабочий каталог вне эфемерного профиля AppContainer допустим только внутри этого объявленного корня, иначе запуск отклоняется. Само по себе это не даёт доступа — чтение/запись содержимого по-прежнему регулируются ACL пакета на уровне ОС.
- Пройден тест `PersistentSqliteReopensSessionWithoutCopyingAcrossAppContainers` (2/2, обычное завершение и аварийная остановка): первый стандартный AppContainer создал сессию через штатный `POST /api/session`; после остановки процесса второй AppContainer **с другим SID**, тот же физический workspace и та же база без копирования вернули ту же сессию через штатный `GET /api/session`. Это доказывает восстановление истории OpenCode на неизменном пути проекта, но не является приёмкой Desktop/DeepSeek, восстановления вложений или корпоративной изоляции диалогов.
- Исправлен pipeline сборки: при смене патчей stamp инвалидируется, и теперь выполняется ограниченный сброс ровно тех файлов, которые цепочка создаёт или изменяет (с проверкой путей на traversal), затем повторная проверка применимости. Устранено молчаливое завершение `git apply --check` под `$ErrorActionPreference='Stop'`: stderr native-команды завершал скрипт до логики восстановления. Каноническая сборка прошла end-to-end, bundle и манифест обновлены.
- Следующий срез: проверка отказа при отсутствии ACL (негатив), затем подключение Desktop: выдача ACL на подраздел диалога конкретному SID, сериализация запуска, привязка HUB-пользователя и диалога в PostgreSQL, восстановление вложений и результатов, живой прогон через Desktop/DeepSeek.
- **Персистентность подключена к продукту (fac101ac):** OpenCodeBrokerSession при заданном PersistentDataRoot создаёт плоский per-user корень %ProgramData%\\HUB-IT\\OpenCode\\u<id>.w<winuser> (стабилен между логинами, т.к. generation исключена), выдаёт Modify ACL только SID активного AppContainer с очисткой осиротевших SID (S-1-15-2-*), держит эксклюзивный lock-файл на время жизни runtime (OS снимает при крахе), XDG_DATA_HOME и workingDirectory указывают в постоянное дерево, shim получает --persistent-sqlite. MSI-ACL корня дополнен: Users create-subdirectory (только корень) + CREATOR OWNER full control (наследуется) — семантика проверена на реальном каталоге, SDDL в MSI-таблицах. Фабрика в MainWindow передаёт ResolveDataRoot() (переопределяется HUB_OPENCODE_DATA_ROOT). Интеграционный тест ProductionHostCompositionRestoresStockSqliteSessionAcrossRestartWithoutCopying (полная продуктовая композиция host+factory, два жизненных цикла контейнера) **пройден**: сессия с canary-заголовком восстановлена штатным GET /api/session после CloseAsync и пересоздания host, workspace сохраняется, без копирования.
- Модель изоляции: per-user — сессии одного пользователя разделяют workspace/БД по штатному дизайну upstream; жёсткая изоляция между пользователями через владение каталогами + ACL; диалоги внутри пользователя — штатные сессии OpenCode. Per-dialog разделение потребовало бы ломать upstream-модель; семантика зафиксирована здесь осознанно.
- Осталось для приёмки персистентности: аварийное завершение на продуктовом пути (harness-доказано, продукт — нет), живой прогон Desktop/WebView2/DeepSeek с перезапуском, проверка вложений/результатов, негативная проверка изоляции между пользователями, поведение при отсутствии MSI-корня (dev fallback — пользователь создаёт сам), повторный вход под другим HUB-пользователем на той же Windows-сессии.
- Регресс после пересборки: 2419/2420 dotnet-тестов пройдено. Единственное падение — `RealOpenCodeSpawnsPinnedDocsMcpThroughRestrictedSpawnerInsideStandardAppContainer`: MCP spawn audit есть, но основной запрос к модели не уходит (только запрос генерации заголовка). Доказано НЕрегрессией изменений персистентности: флаг `--persistent-sqlite` тестом не используется; AgentTools отвечает на MCP initialize за 683 мс на хосте и за ~2,2 с при спавне bun→AgentTools с pipe-stdio внутри стандартного AppContainer — то есть вся цепочка контейнер+bun+child+MCP здорова. Отдельный базовый тест prompt-flow с mock LLM (без MCP) проходит. Гипотеза: блокировка на уровне разрешения MCP-каталога в upstream-потоке либо предсуществующая поломка интеграции — требует инструментированного прогона shim с полным stderr. Посторонних правок в MCP-медиацию в этой сессии не было. Побочно: остановлен осиротевший vite dev-server (PID 35704, 30.11) — держал hardlink-блокировки `.node`; удалены все устаревшие upstream-деревья сборки, кроме активного `opencode-upstream-b`. Вне репозитория найдены `C:\Project\opencode-artifacts` (3,5 ГБ, QA-доказательства прошлых сессий) и `C:\Project\opencode-upstream` (2,6 ГБ, регенерируемый клон) — кандидаты на очистку, требуют явного согласия.

---

## Model B — прямое локальное хранение вместо копирования (архитектурное решение)

- Установщик Desktop подготавливает постоянный корень `%ProgramData%\HUB-IT\OpenCode`; диагностический MSI использует отдельный `%ProgramData%\HUB-IT\OpenCode Diagnostic`. В MSI указан защищённый ACL без наследования от родителя: владелец — Administrators, полный доступ — только SYSTEM и Administrators. Компонент сохраняется при удалении приложения. Оба MSI собраны на тестовом payload; записи каталогов, ACL и флаг постоянного компонента проверены в таблицах MSI. Установку на рабочей машине не запускали.
- Админская установка не повышает права Desktop при обычном запуске и не назначает ACL будущим SID AppContainer. Перед включением файловой SQLite нужен доверенный механизм выдачи и снятия доступов для подтверждённого пользователя и диалога. Установщик не открывает запись в общий корень и пока не подключает его к runtime.

- Решение: постоянные данные остаются на рабочей станции в управляемом каталоге HUB-IT. Desktop выбирает подраздел по подтверждённой привязке пользователя и диалога. SQLite, её WAL/SHM, рабочие файлы, результаты, кэш и служебные данные используют постоянные пути; runtime и Skills остаются запечатанными, исходные вложения доступны только на чтение. Новая БД-сервер не нужна.
- Изолированная проверка на Windows: три стандартных AppContainer с разными SID. Первый получил `Modify` только на временный тестовый каталог вне профиля, записал SQLite в режиме WAL и был принудительно остановлен. После снятия его ACL второй, без разрешения, получил `SQLITE_CANTOPEN`. Третьему выдано разрешение на тот же каталог: без копирования он прочитал подтверждённую строку, проверка целостности вернула `ok`. Это проверка Bun SQLite и ACL, не приёмка Desktop или корпоративной изоляции.
- Перед включением: определить владельца ACL и доверенный механизм подготовки каталога (обычный процесс Desktop от имени сотрудника сам по себе не обеспечивает запрет изменения ACL сотрудником); выдавать доступ конкретному SID только к подразделам активного диалога, сериализовать запуск и снимать осиротевшие grants после подтверждения остановки процесса. Отдельно проверить чтение защищённых вложений без возможности удаления, отсутствие доступа к соседнему диалогу и неизменность пути проекта OpenCode при перезапуске. В продукте пока `:memory:`.

---

## Model B — проверен SQLite WAL в AppContainer (предыдущий срез)

- На Bun 1.4.4 с `bun:sqlite` проверена базовая возможность восстановления: в стандартном AppContainer тестовый процесс включил WAL и `synchronous=NORMAL` (как OpenCode), отключил автоконтрольную точку для воспроизводимости и записал синтетическую строку. После подтверждения WAL размером 12 392 байта процесс принудительно остановлен без `close()`. Второй процесс в том же профиле прочитал подтверждённую строку; `PRAGMA integrity_check` вернул `ok`. Это не проверка истории OpenCode, перезапуска Desktop, удаления профиля или внезапного отключения питания.
- Не включать файловую SQLite напрямую в удаляемой рабочей папке и не копировать открытый `.sqlite` без согласованного WAL/снимка. Решение о прямом доступе выше заменяет план восстановления из копии.
- `ai_sandbox_sessions` уже содержит `user_id`, `conversation_id`, `workspace_key` и `opencode_session_id`, но записи обслуживаются существующим серверным жизненным циклом (включая истечение и очистку). Не помещать туда Desktop-записи без явного разграничения жизненных циклов. Схема PostgreSQL и состояние production не изменены; персистентность в матрице остаётся нереализованной.

---

## Model B — штатный сценарий Skills прошёл живую приёмку

- Обычная сборка добавляет `skills/hub-document-review.md` в манифест runtime. Shim назначает единственный локальный источник внутри runtime, отбрасывает Init с `skills`, отключает глобальный и проектный discovery и сохраняет wildcard deny с точечным allow для `hub-document-review`. Ядро OpenCode не изменено.
- `modelb-acceptance.js <state.json> approved-skill` завершился с кодом 0: `session.tool.success` вернул текст навыка, `resultVerified: true`; DeepSeek применил инструкции к синтетической заметке. Перед прогоном в свежем QA-профиле закрыт локальный диалог предложения почты кнопкой «Не включать».
- Матрица оставляет Skills в статусе «частично работает» до негативных проверок: посторонний каталог, URL и подмена имени утверждённого навыка. Далее — SQLite OpenCode и отдельные привязки владельца/диалога в PostgreSQL HUB.

---

## Model B — Glob/Grep подтверждены в живом QA

- После удаления десяти согласованных статических QA-превью поднят отдельный PerfBench с каноническим runtime. В активной запечатанной копии AppContainer все шесть файлов совпали с манифестом по размеру и SHA-256.
- Причина `uv_spawn EPERM` подтверждена минимальным A/B-прогоном одного pinned `rg.exe` и одинаковых аргументов в реальном AppContainer: `stdin: "ignore"` дал `EPERM`, overlapped pipe с EOF вернул `canary.txt` и код 0. Патч заменяет ignored stdin на пустой поток только у уже разрешённого pinned Ripgrep. ACL, Job Object, spawner allowlist и upstream pin не изменены.
- Стандартная сборка прошла с сохранёнными зависимостями. Живой Desktop → WebView2 → AppContainer → DeepSeek: `write-read` и `edit` создали и обновили `qa-note.txt`; терминальные `session.tool.success` дали путь файла в Glob и `Вторая проверка` в Grep. Фактическое содержимое файла совпало. Изначальный отчёт ложно отметил поиски как неуспешные, так как `executed: false` штатно для локально выполненного tool; наблюдатель больше не использует этот флаг как критерий. Повторный прогон не завершился из-за закрытия окна, но сохранённые исходные события обоих поисков перепроверены.
- Следующие ворота: утверждённые Skills из закреплённого источника; полный регресс всей матрицы остаётся отдельным этапом.

---

## Model B — QA-вход восстановлен, runtime не стартует

- На прежнем локальном QA-стенде созданы два синтетических пользователя с одним правом `chat.ai.sandbox`. Запись выполнена через `UserService` в выделенную SQLite QA после сверки PID и адресов. Оба получили HTTP 200 на входе, один авторизован в WebView2; production не использован.
- На маршруте `/login` уже существовала действующая сессия (`/api/v1/auth/me` → 200). QA-наблюдатель теперь отличает этот случай от отсутствия авторизации и переходит в `/ai-agent`.
- Живой прогон дошёл до страницы ассистента, но Desktop показал «Встроенный runtime агента отсутствует или повреждён». Composer не появился; запросы к DeepSeek не отправлены. Существующий PerfBench запускать с `HUB_DESKTOP_ENABLE_OPENCODE_DEV=1` и `HUB_OPENCODE_ARTIFACT_ROOT` на каноническом комплекте. Повторный запуск не выполнен: свободного места на `C:` меньше 30 МиБ, runtime занимает около 174 МиБ и копируется в AppContainer. Причину сообщения Desktop окончательно проверять только после запуска изолированного PerfBench с правильным комплектом и достаточным местом.

---

## Model B — зафиксирован baseline 2.4.3 и единый реестр

- Канонический реестр возможностей и критериев: [COVERAGE_MATRIX.md](COVERAGE_MATRIX.md). Зафиксированы Model B и OpenCode `v2.4.3` (`4e517ca4987fd57daffef1b47dd16c31c165b114`). Автоматизация обновлений — после функциональной приёмки и аудита.
- Повторная локальная проверка: все шесть runtime-файлов на хосте совпали с манифестом по размеру и SHA-256. Это не доказывает наличие `rg.exe` в новом активном AppContainer или успешный поиск.
- CDP подтвердил локальный экран входа. Активный CPU/RAM-замер и Glob/Grep ждут авторизованной QA-сессии. Три контрольных среза нового CPU/RAM-сэмплера прошли на реальном Desktop/WebView2 в простое; это проверка измерителя, не результат нагрузочной приёмки.
- Два параллельных исследования (Skills и QA-запуск) завершились по квоте, результатов нет. Следующая независимая задача — проверить минимальный штатный discovery Skills из закреплённого источника; не разрешать настройки пользователя или удалённые источники.

---

## Model B — локальная приёмка: требуется QA-вход

- Точка продолжения PR #116, ветка `feat/oc-opencode-desktop-integration`, проверенная `origin/main`: `0e3527a28b9e5be0e1994f55d04f3c57c8fd92d2`. Изменения этого этапа ограничены сборкой shim и QA-наблюдателем; production и SSE-транспорт не менять.
- CDP `127.0.0.1:19246` видит WebView на `http://127.0.0.2:15176/login`. Модельные запросы не отправлены: локальный портал требует входа, авторизованной QA-сессии нет. После входа: `node desktop/opencode-shim/acceptance/modelb-acceptance.js artifacts/shim-harness/live-state.json write-read,edit,glob,grep-probe`. Проверить фактический файл, `rg-spawn allow` и два `resultVerified: true`; зелёные shim-тесты не означают зелёную живую приёмку.
- Наблюдатель связывает события по `sessionID`, `assistantMessageID` и id инструмента; проверяет содержимое успешного результата, хранит структурную ошибку и отдельно декодирует потоки каждого запроса. Локальный replay подтвердил корреляцию, декодирование interleaved SSE и сохранение ошибки.
- Сборка проверяет отдельный git-root до fetch/checkout/apply и не удаляет существующее upstream-дерево без `.git`. Негативная проверка с `-UpstreamRoot desktop` отклонила родительский checkout, HEAD HUB-IT не изменился. Автоматическое формирование исходных патчей и ограниченная очистка старых сборок ещё не реализованы.
- Для персистентности PostgreSQL HUB хранит корпоративную привязку владельца к диалогу, SQLite OpenCode хранит runtime-историю. Сохранение только в `DisposeAsync` не переживает аварийное завершение: завершённые операции должны быть записаны в устойчивое локальное хранилище до подтверждения, а SQLite должна сохраняться вместе с WAL либо восстанавливаться из консистентной копии. Приёмка должна покрыть обычное закрытие, аварийное завершение после подтверждённой операции, восстановление вложений и результатов, а также отрицательные проверки между пользователями и между диалогами одного пользователя. Skills и персистентность пока не включены.

---

## 2026-12-02 — Канонический pipeline rg ЗАВЕРШЁН; live-валидация на финальном шаге

### Достигнуто

1. **Каноническая сборка прошла полностью** (коммиты `f469a4d7`, `732bad54`, запушены): patch chain применяется из pristine clone, bundle компилируется, `agent-tools/rg.exe` (4 266 496 байт) в runtime tree, все 6 runtimeFiles совпадают с манифестом по sha256. Ручных правок generated-артефактов не осталось.
2. **Harness-тесты 8/8 PASS** (`HUB_RUN_OPENCODE_SHIM_TESTS=1`, реальный AppContainer, канонический bundle).
3. **Проверка опасных флагов rg 15.1.0 завершена**: `--pre` и `--hostname-bin` реально существуют и исполняют команды — медиация их верно запрещает. Сокращённые формы (`--pr`) НЕ принимаются (unrecognized), case-варианты (`--PRE`) не принимаются, single-dash `-pre` — это short-flag combination без execution-семантики. Итог: запрет exact `--pre`, `--pre=*`, `--hostname-bin`, `--hostname-bin=*` ПОЛНОСТЬЮ покрывает execution-поверхность; `--no-config` эмитится самим upstream.
4. Build-tree уроки записаны в предыдущей записи; сборка выполнена через `-UpstreamRoot .../opencode-upstream-b` (свежее дерево, созданное вручную `git clone` — параметр предполагает существующий клон).

### Точка продолжения (live-валидация, остался один шаг)

Desktop перезапущен с каноническим kit: `HUB_DESKTOP_WEBVIEW2_CDP_PORT=19246` (именно эта переменная, НЕ WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS — она игнорируется новыми runtime). CDP 200 OK, frontend 127.0.0.2:15176 отвечает 200. Запуск `node desktop/opencode-shim/acceptance/modelb-acceptance.js artifacts/shim-harness/live-state.json glob` упал на `page.goto net::ERR_ABORTED /ai-agent` — вероятно harness-проблема навигации (auth-редирект или уже открытая страница в WebView2), НЕ продуктовая. В прошлой сессии это решалось входом/маршрутом — см. логику навигации в modelb-acceptance.js (возможно нужна повторная авторизация в свежем Desktop или goto с waitUntil commit). Далее:

1. Починить навигацию harness, прогнать glob + grep-probe.
2. Проверить `rg-spawn allow` в stderr shim'а профиля и `session.tool.success` для glob/grep.
3. Если спавн падает — смотреть stderr профиля AC/runtime-<hash>: verifySpawnCommand deny-причины пишутся туда.
4. Затем программа: Skills (policy+config paths), персистентность (схема в прошлой записи), input/work/output/temp, автоочистка (включая залоченное старое дерево opencode-upstream и 41+ профилей hubit.oc1.*), субагенты, WebSearch/WebFetch, CPU-замеры.


---

## 2026-12-02 — Канонизация rg-proof в патчах, уроки build-tree, исследование персистентности

### Канонизация rg (в процессе — сборка запущена)

1. Патч `0002-restricted-mcp-spawner.patch` канонизирован: verifySpawnCommand получил параметр rgPinnedPath, ветка rg-медиации (~24 строки), makeRestrictedMcpSpawner пробрасывает параметр, boot wiring вычисляет pinned path и передаёт `rg: Effect.succeed(rgPinnedPath)` в Environment.make — без env-хака. Ошибочный запрет `-j` (это threads, не execution) удалён.
2. Найден и исправлен дефект канонизации: потерянная третья закрывающая скобка в строке makeChildProcessSpawner — `realSpawner.spawn(verified)))`. Симптом: bun build `Expected ) but found }` на строке 473.
3. Цепочка 0001→0002→0003 валидирована в scratch: применяется чисто, генерирует 58400-char pipe-shim.ts с маркерами, bundle компилируется.
4. Хэши патчей в artifact-manifest.json обновлены (нормализация CRLF→LF — как в build script).
5. Provisioning rg в build-opencode-shim.ps1: pinned download/verify по ripgrep-pin.json аналогично bun, копирование в agent-tools, учёт в runtimeFiles манифеста.

### КРИТИЧЕСКИЕ уроки build-tree (для автоочистки и hardening)

1. **Защита build script от mixed state работала**, но wipe затруднён: QA dev-серверы (vite stories pid 38592/21832/27580, bun dev pid 54436 — все стартовали ~10:15 из opencode-gui harness) держали node_modules в `artifacts/opencode/build/opencode-upstream` открытыми — rd/Remove-Item/rmtree не справлялись. Серверы остановлены; часть файлов осталась залочена неизвестным процессом (rolldown/tailwind/lightningcss .node) — **не read-only атрибут и не видимые в cmdline процессы**. Обход: `-UpstreamRoot .../opencode-upstream-b`. Старое дерево — кандидат для автоочистки.
2. **Опасность git-резолюции в родительский репозиторий**: когда `.git` в дереве отсутствует (неполный wipe), все `git -C` команды build script резолвятся ВВЕРХ в HUB-IT-репозиторий — checkout/fetch/apply выполнялись в контексте родителя. Ущерба не было (коммит 4e517ca отсутствует в HUB-IT, пути патчей не существуют), HEAD родителя не сдвинулся (проверено). Но guard в build script на это НЕ сработал — TODO hardening: fail-fast если `git clone` завершился с ошибкой, и проверка gitTopLevel ДО любых checkout/fetch.
3. Scratch-валидация патчей была ложно-зелёной из-за копирования файлов из master-дерева, которое само в patched-состоянии (master `cross-spawn-spawner.ts` без export, upstream 4e517ca — с export). Валидировать только против свежего clone или pristine reference.

### Исследование персистентности (subagent, read-only) — ключевые факты

1. **Durable-привязки диалогов НЕТ**: `_sessionOwners` в OpenCodeBrokerHost — in-memory, стирается при dispose; grant/binding не содержат conversation id; GUI localStorage принудительно memory-only (`hub-storage.ts`).
2. **OpenCode 2.4.3 ШТАТНО персистит сессии в SQLite**: `database.path` в ServerFetch.make; upstream CLI использует `opencode.db` в Global.data с WAL+migrations+durable execution claims (crash recovery!). HUB shim хардкодит `:memory:`.
3. **Pipeline вложений без durable staging**: GUI шлёт чанки 48КБ прямо в shim → `input/<uuid32hex>.<ext>` только внутри AppContainer; ни Desktop ни backend не хранят canonical copy. Output выносится только как одноразовый HTTP response.
4. **Готовый архитектурный шаблон — ai_sandbox** (server-side, Linux/Podman, OpenCode 1.18): таблицы `app.ai_sandbox_sessions` (conversation_id+user_id+workspace_key+opencode_session_id), `ai_sandbox_files` (sha256, provenance, delivery), `ai_sandbox_transfer_grants` (one-time); layout workspace root + XDG внутрь durable workspace — доказывает схему «workspace+sqlite вместе переживают контейнер».
5. **`IsolatedWorkspaceOutputAccess` существует** (reparse-point-safe host reader) но используется только в тестах — не подключён к production lifecycle.
6. Рекомендуемая схема: canonical dialog id = UUID chat_conversations; durable workspace вне AppContainer под профилем пользователя; restore/export при boot/dispose с фильтрами (без reparse points, executables, config); sqlite state в `project/.hub-opencode/opencode.db`; lease/fencing на (user, conversation); input через verified copy с sha256; output через host read + durable export.

### Проверка флагов ripgrep (запрошена пользователем)

- Upstream emission устанавливает `--no-config` на всех вызовах (проверено в ripgrep.ts) — config-injection закрыт самим upstream.
- Медиация запрещает `--pre`, `--pre=*`, `--hostname-bin`, `--hostname-bin=*` (defense-in-depth; upstream их никогда не эмитит).
- TODO до закрытия задачи: проверить сокращённые/альтернативные формы опасных флагов против pinned rg 15.1.0 (--pre принимает ли одно dash, case-sensitivity на Windows, существует ли --hostname-bin в 15.1.0 вообще).

### Следующие шаги

1. Дождаться canonical build (opencode-upstream-b), проверить: rg.exe в runtime tree + манифест, harness тесты (HUB_RUN_OPENCODE_SHIM_TESTS=1), live glob/grep PASS через Desktop/DeepSeek с `rg-spawn allow` в stderr shim'а.
2. Закоммитить: patch 0002 + build script + manifest + pin (одним коммитом после зелёной валидации).
3. Skills: policy change `skill.use` + config `skills:[...]` — embedded config передаётся как inline content, нужно проверить разрешение путей skill-источников. Корпоративные skills — в sealed kit (read+execute ACL читаемы).
4. Персистентность по схеме выше; input/work/output/temp; автоочистка (включая opencode-upstream старое дерево и 41+ профилей).


---

## 2026-12-02 — Pinned ripgrep: proof реализован, harness 2/2 зелёный, live-валидация требует диагностики provisioning'а

### Сделано

1. **Приёмочный harness перенесён в репозиторий**: `desktop/opencode-shim/acceptance/` — modelb-acceptance.js (9 сценариев), modelb-combined-attach.js, modelb-cancel-test.js, probe-reply.js, verify-workspace-files.py, memory-sampler.ps1, fixtures/ (14 файлов), README.md с процедурой. Пути playwright/fixtures/evidence адаптированы; smoke-валидация на живом Desktop зелёная. Коммит `503eede9`.
2. **Pinned ripgrep 15.1.0 приобретён и верифицирован**: zip sha256 `124510b94b...7493a` совпал с upstream-пином в `ripgrep/binary.ts`; rg.exe 4 266 496 байт, sha256 `decdd4992f...64e408`. Пин зафиксирован в `desktop/opencode-shim/ripgrep-pin.json` (коммит `6f5893e5`), бинарь помещён в `artifacts/opencode/runtime/agent-tools/rg.exe`, внесён в artifact-manifest.json.
3. **Proof-правка сгенерированного pipe-shim.ts** (точное содержание — `artifacts/shim-harness/apply-rg-proof.py`, НЕ канонизировано в патчах):
   - `verifySpawnCommand`: ветка ripgrep — exact-match исполняемого пути (case-insensitive win32) с pinned `agent-tools/rg.exe`; запрет флагов `--pre`/`--pre=*`/`--hostname-bin*` (execution-altering, upstream их не эмитит); cwd внутри launch dir. Бинарь работает в том же AppContainer — ACL остаётся файловой границей.
   - `Environment.make(..., { rg: Effect.succeed(rgPinnedPath) })` — при `local:false` upstream берёт команду напрямую из `environment.rg` (доказано чтением `ripgrep.ts`).
   - `rgPinnedPath` вычисляется из runtimeDir в boot; временно передаётся в замыкание спавнера через `process.env.HUB_SHIM_RG_PATH` — **при канонизации заменить прямым параметром**.
4. **Harness 2/2 зелёный** (`OpenCodeBrokerHostIntegrationTests` с `HUB_RUN_OPENCODE_SHIM_TESTS=1`): валидация артефактов + core flow в реальном AppContainer с rg-enabled бандлом.

### Не завершено — состояние и гипотезы

- **Live-валидация glob/grep**: новый shim (bun pid 8900, старт 15:48:06) загрузился с rg-бандлом, но в живом прогоне 2 из 3 tool-вызовов glob-сценария failed. **Гипотезы по приоритету**:
  1. runtime копируется в профиль как `AC/runtime-<hash>` (видно в старых логах) — шаг копирования может не включать `agent-tools/rg.exe` (если копируется манифест-список устаревшей компоновки или подмножество) либо ACL на скопированном файле не даёт execute AppContainer SID;
  2. рассинхрон путей в медиации (standard.command форма vs pinned path);
  3. shim-debug.log для текущего профиля не найден — сначала восстановить видимость stderr.
  Диагностический путь: найти stderr текущего shim'а (bun pid), проверить наличие `agent-tools/rg.exe` внутри `AC/runtime-*` активного профиля и его ACL (`icacls`), затем deny-записи спавнера.
- **КРИТИЧНО — mixed state**: artifact-manifest.json соответствует proof-бандлю (прямая правка generated shim'а), НЕ каноническим патчам. **До канонизации в патчи 0001/0002 пересборка shim'а ЗАПРЕЩЕНА** — она откатит правку и сломает валидацию манифеста. Канонизация: перенести три правки из apply-rg-proof.py в patch 0002 (spawner) и patch 0001 или 0002 (Environment.make options), прогнать fix-patch-counts.py, полную сборку, 5/5 shim-тестов и живую валидацию.
- Манифест-обновлятор `artifacts/shim-harness/update-shim-manifest.py` устарел (пишет ключ `files`, реальная схема — `runtimeFiles`) — обновлено вручную; при канонизации починить скрипт.

## 2026-12-02 — Приёмка Model B в живой цепочке Desktop/WebView2/DeepSeek: 8/8 сценариев, комбинированный MCP+stock, отмена в живой цепочке Desktop/WebView2/DeepSeek: 8/8 сценариев, комбинированный MCP+stock, отмена

**Живая цепочка полностью работоспособна.** Все 8 базовых сценариев выполнены в настоящем HUB Desktop (WebView2 → Broker → AppContainer shim → реальный DeepSeek) с тройным доказательством: SSE-события инструментов, DOM-состояние интерфейса, фактическое состояние файлов в workspace.

### Результаты приёмки (evidence: artifacts/shim-harness/evidence/)

| Сценарий | Инструменты (события) | Вердикт |
|---|---|---|
| write-read | write + read, success | PASS — файл на диске, содержимое совпало |
| edit | read + edit с oldString/newString | PASS — bytes на диске: `Вторая проверка` в UTF-8 |
| glob | glob вызван, **failed** | FAIL — первопричина известна (rg) |
| grep-probe | grep вызван, **failed**, модель корректно деградировала к read | FAIL — та же первопричина |
| question | question, форма отрендерена, ответ «альфа» принят и подтверждён моделью | PASS — полный roundtrip |
| subagent-explore | subagent agent=explore, progress+success | PASS — штатное имя инструмента `subagent` |
| negative-shell | shell/bash не вызывались; модель явно отказала и объяснила | PASS |
| negative-outside | read C:\Windows\...\hosts **failed** (containment), read_document-fallback безуспешен | PASS — чтение за пределами workspace отклонено |

### Комбинированный сценарий stock+MCP — PASS с фактическим состоянием

Реальный пользовательский путь: xlsx прикреплён через штатную загрузку GUI (hidden `input[type=file]`). Pipeline staged файл как `input/7496ef4a819147aab83a02f14fb9fcf4.xlsx` (content-hash имя). Модель в одном поручении: `extract_tables` (документный MCP, success) → рассуждение о подсчёте (5 строк − заголовок − итоговая = 3) → `write` (stock) в `output/inventory-count.txt` = `3\n`. Файл подтверждён на диске. 142 ток/с, 22 c.

### Отмена — PASS

Кнопка стоп во время генерации эссе: UI отобразил статус «Прервано», composer вернулся в редактируемое состояние, индикаторы генерации исчезли. Побочный факт: attachment-chip переживает «Новую сессию» в composer'е.

### Метрики (memory sampler, 7,5 мин полного прогона, 304 сэмпла/с)

- bun (shim+runtime): peak working 278,6 MiB / private 496,2 MiB (1 процесс)
- msedgewebview2: peak 458,5 MiB working суммарно (7 процессов)
- HUB.Desktop: peak 344,3 MiB working
- Hub.AgentTools: peak 83,7 MiB working — мал и стабилен
- Токены: input 541–14751, cache.read до 52k; throughput 102–178 ток/с по сценариям

### Архитектурные открытия

1. **Workspace-per-shim-boot**: профиль AppContainer = `HubIT.OC1.<random GUID>` на каждый `AppContainerSession.Create()`; 41 профиль накоплено. Файлы персистентны между сессиями внутри одного boot'а shim'а, но теряются при его перезапуске. Вопрос продукта: осознанная эфемерность или дефект — требует решения владельца. **Осторожно при тестировании: подкладка файлов вручную бессмысленна — правильный путь только через GUI-upload.**
2. **Оригиналы документов**: pipeline копирует вложения в `input/<hash>` внутри контейнера; пользовательский оригинал никогда не попадает в контейнер — перезапись staged-копии не угрожает оригиналу. Документный MCP пишет только в `output/` и никогда не перезаписывает (create_*). Stock write теоретически может перезаписать staged-копию — приемлемо, т.к. она расходная.
3. **SSE-наблюдатель**: транспорт продукта НЕ менялся. События идут внутри потоковых ответов bridge `opencode.request` (не отдельная /api/event подписка). Захват transport-agnostic; известное ограничение — корреляция tool-имён по id не реализована (часть событий `unknown`), сериализация ошибок `[object Object]` — улучшить.
4. **Первопричина glob/grep**: оба инструмента вызывают `ripgrep.glob()/search` — нужен бинарь rg. `environment.rg` не установлен → «Search is not available». Путь восстановления штатный: `RipgrepBinary` upstream уже умеет pinned-download rg 15.1.0 с SHA-256 в `global.bin` и предпочитает существующий бинарь скачиванию. Требуется: предустановить pinned rg.exe в sealed-kit + pinned-spawn mediation для exact path + `environment.rg` в драйвере. Egress на github.com не нужен при предустановке.
5. **Stock webfetch** использует effect HttpClient напрямую — пойдёт через brokered fetch, архитектурно совместим; разрешение — вопрос политики egress.

### Подготовка фазы Skills/WebSearch/WebFetch (разведка upstream завершена)

**Текущая блокировка — только конфигурационная политика, не код** (OpenCodeAssistantRuntime.cs):
- policies: skill.use/websearch.use/plugin.use/integration.connect — deny *
- permissions: webfetch/websearch — deny *

**Skills — механика upstream**: конфиг-каталоги (<workspace>/.opencode и т.п.) автоматически дают источники <dir>/skill и <dir>/skills; SkillScan ищет SKILL.md до глубины 6, игнорируя dot-каталоги; watcher подхватывает изменения без рестарта. Чтение идёт через environment-драйвер — работает в Model B. Угрозовая модель: локальные skill-файлы — текстовые инструкции внутри workspace boundary, новых capability не добавляют; URL-источники заблокированы egress-политикой независимо. Включение skill.use — кандидат на allow с валидацией в живой цепочке.

**WebFetch — архитектурно совместим**: stock webfetch использует effect HttpClient напрямую → пойдёт через brokered fetch; включение = разрешение permission + egress-правила exact-host в broker. Таймауты/размеры ограничены upstream (MAX_MARKDOWN_BYTES, 30-120с).

**WebSearch — требует корпоративного решения**: провайдеры Exa/Firecrawl — внешний egress + API-ключи (secrets boundary). Без решения владельца не включать.

**plugin.use / integration.connect / mcp.use '*'** — оставить deny: произвольный JS-код и произвольные MCP-серверы — реальные векторы, не дублирующиеся защитой.

### Открытые пункты (следующие шаги)

- Восстановление pinned rg → glob/grep зелёные (патч спавнера + kit + драйвер)
- WebSearch/WebFetch/Skills через штатные механизмы (конфиг+egress+secrets), без дубликатов
- Глубокая проверка наследования ограничений субагентами (depth, permissions)
- Наследование/переиспользование сессий и повтор поручений после рестарта shim'а
- CPU-метрики (память собрана, CPU нет), параллелизм инструментов
- 41 устаревших профиля `hubit.oc1.*` — добавить в автоочистку (активный профиль определяется по залоченному `.hub-agenttools.owner`)
- Корреляция событий по id в наблюдателе, сериализация ошибок

## 2026-12-01 — Финальный QA-проход: текстовые форматы, текстовый PDF, >5 минут и отмена

**Рабочее дерево не коммитили и не пушили.** Финальный development-kit: `kit-20261201-204503-447091f3`; идентификатор проверен внутри скомпилированного `HUB.Desktop.dll`. Сборка выполнена с `-SkipGui`, потому что GUI не менялся после предыдущей полной сборки; runtime/Desktop собраны одним оркестратором, artifact roots надо публиковать только как единый комплект. Stream/cancel QA-стенд `office-v3-stream-4j75i7b2` запущен после этой сборки в `2026-12-01T20:49:25Z`; document QA-стенд `C:\Project\opencode-artifacts\v3-qa` запущен в `2026-12-01T20:57:46Z`, поэтому живые прогоны ниже относятся именно к финальному kit.

### Документы и безопасность
- Разрешённый входной allowlist офисного профиля: DOCX/XLSX, `txt`, `md`, `markdown`, `csv`, `tsv`, `log`, `json`, `xml`, `yaml`, `yml`, PDF с извлекаемым текстовым слоем.
- PDF остаётся ограниченным: без OCR, без выполнения embedded content, без внешних ресурсов; malformed/resource-intensive структуры fail-closed. Поддержаны bounded `ASCIIHexDecode` и `ASCII85Decode`; чрезмерные фильтры, expansion bomb, глубокое дерево страниц, повторные content-stream ссылки и операторная амплификация отклоняются.
- AppContainer, workspace confinement, iframe sandbox, WebView navigation policy, exact-URI egress, artifact hashes/kit enforcement не ослаблялись. Разрешение egress на 15 минут применяется только при точном совпадении POST URL LLM completions; MCP остаётся на 5 минутах.
- Инструмент `read_pages` теперь корректно описан как bounded text-layer reader; старое описание ошибочно утверждало, что PDF pages полностью отключены.

### Доказательства
- `Hub.AgentTools.Tests`: 74/74 PASS Release.
- Pinned real broker/AppContainer integration test `ProductionHostCompositionRunsPinnedRuntimeCoreFlowAndCleansUp`: 1/1 PASS на финальном `kit-20261201-204503-447091f3`; upload DOCX/PDF/TXT/YAML и rejection PDF с неверной сигнатурой (`415`) входят в сценарий.
- Broker/policy/runtime targeted tests ранее на этом же дереве: 53/53 PASS, включая `interrupt` без query, `interrupt?resume=true`, отказ `resume=false` и `resume=true&extra=1`, а также deadline/egress негативы.
- Живой Desktop/WebView2 на controlled QA: 3 повторных Excel-сценария прошли. В каждом были успешные `docs_extract_tables`, `docs_read_document`, `docs_create_xlsx`, `docs_validate_artifact`; Markdown-таблица содержала серийники/стоимость, DOCX marker найден, download HTTP 200 и файл 6679 bytes сохранён для независимой проверки.
- Текстовые форматы на финальном kit: TXT/CSV/MD/TSV/LOG/JSON/XML/YAML загружались параллельно, все upload 200; в повторном прогоне было ровно 8 `docs_read_document` tool-input starts/successes и все 8 контрольных маркеров. Text-layer PDF upload 200; PDF-only прогон дал ровно один `docs_read_document` start/success, точный `QA-PDF-MARKER bounded text layer 42`, явное подтверждение text layer без OCR и `session.execution.succeeded`.
- Scanned/image-only PDF на финальном kit: файл 1 506 552 bytes прошёл chunked upload за ~313 ms как 31 chunk request (30 промежуточных 204 + финальный 200). Модель вызвала `docs_read_document` ровно один раз; tool success и terminal `session.execution.succeeded` есть. Ответ корректно сообщил, что PDF валидный, но extractable text layer отсутствует (`needs_ocr`), OCR не выполняется, содержимое не выдумано. Первоначальный провал harness был слишком коротким ожиданием финального `last=1` chunk, а не зависанием upload.
- Контролируемый непрерывный поток через реальный Desktop/WebView2/shim/broker/gateway: 321 record, `session.execution.succeeded` на 327.7 c, последний видимый текст на 320.6 c, first visible text 474 ms, usage output 2247 tokens, UI сообщил `7,0 ток/с`; render frames n=10244, p50 31.2 ms, p95 31.4 ms, p99 31.9 ms, max 32.6 ms, 0 frames >50 ms. Интервалы render gaps около 1 c отражают искусственную подачу loopback-provider'а по одному chunk в секунду, а не UI jank.
- Отмена через реальную кнопку `Остановить`: GUI отправил `/interrupt?resume=true`, broker вернул HTTP 200, события завершились `session.step.failed` + `session.execution.interrupted` с reason `user`; появились только 3 records, composer вернулся в состояние `Отправить`, поток не продолжался.
- Pause fixture ранее на том же runtime path: 14 records завершились несмотря на 8-секундную паузу provider'а; max frame 32.5 ms, 0 frames >50 ms.
- Память на финальном controlled stream-run: `HUB.Desktop` private 55.9→58.1 MiB, `Hub.AgentTools` 28.6→28.4 MiB, `bun` 470.3→430.7 MiB; WebView2 297.9→330.8 MiB private с ростом числа процессов 7→8.
- Память на финальном repeated document-run: `HUB.Desktop` после first-use стабилизировался около 61–65 MiB private; `Hub.AgentTools` поднимался до ~64 MiB во время PDF и исчезал после выхода из Assistant; `bun` поднимался до ~494 MiB во время активной сессии и тоже исчезал после выхода. WebView2 достигал 403.7 MiB private / 683.4 MiB working на scanned PDF, а после выхода и ~60 c простоя стабилизировался на 283.2 MiB private / 528.5 MiB working (renderer ~193.9 MiB private). Post-exit значения по циклам 296.4→310.1→325.3→283.2 MiB не показывают монотонного роста. Прогрессивная утечка не подтверждена; остаток выглядит как Chromium first-use/cache retention.

### Ограничения и наблюдения
- Реальная внешняя модель в проверке завершала длинный ответ самостоятельно примерно через 46 секунд; доказательство выносливости >5 минут получено именно controlled paced provider через реальную Desktop/WebView2/broker цепочку.
- `POST /api/worktree/refresh` по-прежнему отклоняется broker как `endpoint-denied`; это наблюдается в успешных сессиях и не мешает prompt/stream/view. Не расширять без отдельного security review.
- Composer может сохранять attachments после prompt, отклонённого broker до принятия сервером; это даёт пользователю шанс исправить/повторить отправку, но broker policy допускает максимум 8 attachments, поэтому девятый корректно получает `metadata-denied`. Это не regression документной поддержки и не ослаблялось.
- MCP `docs` поднимается асинхронно. После достижения `connected` инструменты вызываются стабильно; при отправке слишком рано модель может не вызвать document tool. Это не обход политики и не доказанный документный сбой, но отдельный UX/gating improvement: composer мог бы блокировать или явно помечать отправку до готовности tools.
- Subagents в office profile остаются запрещены (`subagent_depth=0`, deny); это ожидаемая политика, а не сбой. Строго ограниченная делегация потребует отдельного дизайна без shell/дополнительных прав.
- OCR/scanned PDF не извлекаются; fail-closed поведение для image-only PDF теперь подтверждено live. Поддержка OCR была бы отдельным security/performance решением и не должна включаться неявно.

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

## Контрольная точка: MCP и память в WebView2

- В QA с синтетическими данными вызов из чата дошёл до корпоративного MCP:
  `tools/call office.tasks.search ok` в серверном аудите и ожидаемые задачи в чате.
  Документный MCP создал `mcp-probe.xlsx`; заголовки и две контрольные ячейки
  независимо прочитаны `openpyxl`. Это не закрывает скачивание, DOCX или PDF.
- До исправления `GET /api/mcp` трижды возвращал успешный, но искусственно пустой
  каталог на уровне брокера. Теперь маршрут проходит через штатную ограниченную
  проекцию: только имена `hub`/`docs` и состояния OpenCode; сырые диагностические
  строки не передаются. Редактирование, запуск и отключение MCP со стороны GUI
  не разрешены. В живом WebView2 подтверждена последовательность
  `[]` → `pending` → `hub` и `docs` в состоянии `connected`: каталог
  перечитывается по отфильтрованным SSE-событиям `mcp.status.changed`, без polling.
  Отдельный диалог статусов по горячей клавише не открылся; визуальная проверка не закрыта.
- Полный переход со страницы Assistant оставлял Bun и AgentTools живыми:
  после трёх уходов дерево занимало примерно 804/848/860 МиБ private memory.
  При смене документа Desktop теперь ставит `revoke` в существующую очередь
  жизненного цикла и отменяет запросы старого экземпляра. Через 5 секунд после
  ухода дочерних процессов больше не было (3/3); дерево занимало 327–378 МиБ.
  Открытый Assistant всё ещё требует около 0,8 ГиБ, из них 428–463 МиБ Bun.
- В том же замере p95 интервала кадра в простое был 31,3 мс и до, и после;
  за 90 кадров на запуск не было интервала свыше 50 мс. Это не замер скролла
  или потокового ответа. Полное возвращение на страницу после освобождения
  runtime снова холодное: около 4,6 с до композера (ранее тёплые 1,0–1,1 с).
- Сборка PerfBench и 137 целевых Release-тестов брокера, проекции, валидации
  и жизненного цикла прошли. Локальные доказательства: `mcp-perf-nav-fix.jsonl`
  и `mcp-perf-combined.jsonl` в `artifacts/shim-harness`, скриншоты MCP — в
  `live` изолированного QA-стенда. Это проверка рабочих правок, не финального SHA/MSI.

Для офисного профиля не требуется открывать shell, PTY, Git или произвольный спавн.
При проверке длинных ответов важно различать бюджеты: Desktop задаёт LLM-маршруту
15 минут, но shim по проводу запрашивает не более 5 минут и брокер выбирает
меньший дедлайн. Лимиты доступа и AppContainer не менялись.

Ускоренная проверка через настоящий pipe-брокер и синтетический HTTP-поток:
порции каждые 100 мс, дедлайн 1 с, ответ дольше дедлайна. До правки данные
переставали идти, но shim не получал завершающего кадра: брокер путал свой
дедлайн с отменой, инициированной shim. Теперь дедлайн отправляет
`EgressError(timeout)` до освобождения очереди потока, а явная отмена
и остановка Desktop не отправляют лишнего ответа. Численные бюджеты не
изменены. Прогон реального ответа длиннее 5 минут ещё не выполнен.

## 2026-12-01 PDF/text formats checkpoint (2026-12-02 00:17:06)

- Implemented bounded text-layer PDF input in the working tree (no OCR, no PDF creation): .pdf added to the worker allowlist; page tree/reference/raw-stream limits tightened; content streams are decoded only through the bounded filter provider and scanned for an operator-token budget; inline images fail closed; unsupported ASCII/CCITT/JBIG2/JPX/LZW/Brotli filters fail closed. Valid text PDFs and Flate PDFs extract in unit tests; expansion bombs, deep page trees, repeated content references, unsupported filters and operator amplification fail closed.
- Fixed text artifact validation bug: validation now decodes up to the normal extraction character budget instead of maxChars=0.
- Hub.AgentTools.Tests: 71/71 passed after PDF/test updates. This is test-only evidence, not live Desktop evidence.
- GUI/shim/policy upload chain updated for PDF and text extensions. Patch hashes updated: GUI 0008 9FA51632075C0C70FE7B7BB77BD1CD2987CB8078948E011D575C567B0F8D8EAB size 2936; shim 0003 DE32FC740B86C3A1034279303A10163FC0019E5E732F8B7DDCE5117B81447109 size 5770. GUI patch applies cleanly to upstream v2.4.3.
- New QA fixtures in rtifacts/shim-harness/doc-fixtures:
ixture-text.pdf plus TSV/LOG/JSON/XML/YAML fixtures; TXT/CSV/MD now carry QA-* markers. rtifacts/shim-harness/office-v3-live.js was updated to upload TXT/CSV/MD/TSV/LOG/JSON/XML/YAML/PDF and require docs_read_document for each.
- Shim runtime with PDF support was built successfully, then a full kit build was started as background shell 7b95ef (kit-20261201-191422-447091f3). At this checkpoint GUI build output was still in progress; do not assume the kit is complete until the shell exits successfully and the binary kit id is verified.
- Not yet live-verified after PDF enablement: real WebView2 upload chips/tool success for the full format matrix, scanned-PDF
eeds_ocr behavior, clear unsupported-PDF failures, memory across repetitions/idle/exit, pause/cancel, and the >5 minute LLM-route budget. Do not claim these as verified yet.


## 2026-12-01 PDF/text-format QA checkpoint

Built kit-20261201-193242-447091f3. Hub.AgentTools.Tests: 74/74 Release. Real pinned broker/AppContainer integration test: 1/1, including DOCX plus PDF/TXT/YAML upload and invalid PDF signature rejection (415). Live WebView2 QA: three Excel repetitions passed with docs_extract_tables/docs_read_document/docs_create_xlsx/docs_validate_artifact, table layout wide+narrow, composer usable, downloads HTTP 200. Eight parallel text uploads (TXT/CSV/MD/TSV/LOG/JSON/XML/YAML) returned 200 and all eight control markers were read/reported; streaming frames p50/p95 about 31.2/31.7 ms. PDF upload and prompt admission passed live and the model reported QA-PDF-MARKER, but the model did not invoke docs_read_document in that run, so live PDF extraction is not yet independently proven; parser extraction is proven by unit tests. ASCII85/ASCIIHex PDF transport decoding is implemented with bounded decoding and malformed-input tests. PDF remains no-OCR/fail-closed. CAUTION: opencode composer attachments persist into a later draft; the broker policy cap is 8 attachments, so a ninth accumulated attachment is correctly metadata-denied. Memory/long-stream verification after the final build is incomplete; do not claim no leaks or >5-minute streaming yet. No commit/push/deploy.

## 2026-12-02 диагностика read/search/MCP и Markdown-таблиц

Controlled QA на финальном `kit-20261201-204503-447091f3` воспроизвёл точные пользовательские ошибки: модель вызвала built-in `read`, затем built-in `grep`; оба завершились `session.tool.failed`, а модель вернула точные строки `Unable to read C:\Users\Администратор\AppData\Local\Packages\hubit.oc1.<id>\AC\workspace\project` и `Search is not available on local yet.` Это не MCP-вызовы. В том же QA `/api/mcp` прошёл путь `[] -> pending -> connected` для обоих серверов `docs` и `hub`; ошибок MCP не воспроизведено. Причина read/search: office profile запрещает shell/edit/webfetch/websearch/subagent/question, но не скрывает built-in coding-tools `read`, `grep`, `glob`; upstream `Tool.snapshot` скрывает инструмент только если его permission action denied. Минимальный кандидат исправления — deny для `read`, `grep`, `glob` в `OpenCodeAssistantRuntime.cs` плюс regression test; это скрытие неработающих coding-tools, не ослабление политики. Product fix пока не внесён.

Markdown: на финальном QA валидная Markdown-таблица рендерится (`H2/STRONG/TABLE/CODE/PRE` в DOM, worker создан через data URL, sandbox не менялся). В таблице на скриншоте 8 колонок и 7 ячеек-разделителей; без поправки worker возвращает `<p>`. Отдельный read-only GET `/opencode-gui/` на production вернул главный React index вместо GUI. Версия сборки, использованной на скриншоте, не подтверждена. Не было commit/push/deploy.

Локальные исправления после диагностики:

- Добавлены `deny` для `read`, `grep`, `glob` в конфигурацию Desktop. Целевые Release-тесты `OpenCodeAssistantRuntimeTests`: 4/4. Каталог инструментов после изменения в живом Desktop не перепроверен.
- GUI patch `0011` восстанавливает одну недостающую ячейку-разделитель, если ширину заголовка подтверждает первая строка данных. Preview собран отдельно. Тот же тест собранного worker в Edge с opaque iframe падает на старом артефакте (0 колонок) и проходит на новом (8 колонок, те же значения, что в правильной таблице); обычный текст после таблицы и отказ от неоднозначной разметки проверены. Полный Desktop/WebView2-прогон нового preview не выполнен.
- Включение `shell/edit/webfetch/websearch/subagent/question` — отдельная задача на изменение модели доступа. Shim требует явного deny для всех шести при инициализации; shell также ограничен spawner, веб-вызовы — egress, делегирование — `subagent_depth = 0`. Эти границы не менялись. Перед изменением нужен согласованный профиль полномочий, отдельный от офисного, и независимое ревью; снятие deny только в Desktop не запускает runtime.

## 2026-12-02 дифференциальная проверка Markdown 2.4.3

Сравнили одинаковый синтетический ответ из четырёх фрагментов в штатном компоненте Markdown OpenCode 2.4.3 (`4e517ca4987fd57daffef1b47dd16c31c165b114`, upstream component fixture в Edge) и в реальном HUB Desktop/WebView2 на PerfBench kit `kit-20261202-045044-447091f3`. Для финальной проверки новый GUI без `0011` подан в окно QA из отдельного preview `artifacts/opencode-gui/preview-markdown-parity-stock`; перехват только статических GUI-ассетов, живые API/Gateway/Desktop/Broker/AppContainer не подменялись. Проверено, что именно preview worker `markdown.worker-BHrKrPx2.js` загрузился и iframe остался без `allow-same-origin`.

- Корректный GFM: оба рендерера показывают заголовок, выделение, маркеры и нумерацию, таблицу из трёх колонок с точными значениями, fenced code и ссылку с ожидаемым `href`. Первый текст виден до последнего фрагмента.
- Удаление одной ячейки разделителя (три заголовка против двух разделителей) оставляет строки таблицы текстом в обоих рендерерах; прочая разметка сохраняется. Это тот же класс ошибки, что исходные 8/7 на скриншоте. Исторический сетевой ответ со скриншота не захвачен.
- SHA-256 объединённых текстовых фрагментов совпадает с фикстурой у loopback provider, на выходе Gateway, в SSE Desktop Bridge после Broker/Shim и после передачи в iframe. В WebView2 сравнили отдельно и конкатенацию `session.text.delta`, и `session.text.ended.text` для одного сообщения. Хеш корректного варианта `e8deced4fb3514e97aa6c84542a953602274747a93d69bb1bab3578c2e4dff24`; некорректного `f57f4e3799a29189f8599c25e76528a87770b7afd7d1934a5650e3278a43bf5e`. Это проверка сохранности текста через всю цепочку, не идентичности форматов и не отдельный tap внутри каждого процесса.
- `—` → `вЂ”` из первого прогона было декодированием файла фикстуры в Python до SSE (системная кодировка Windows). После явного UTF-8 DOM в обоих рендерах содержит точное `First visible — Привет 🔎`. Кодировку production не меняли.
- `0011` исключён из манифеста: для этой ошибки нет дефекта интеграции, а нормализация только в worker не охватывает все штатные пути рендера. Экспериментальный patch-файл оставлен вне сборки. `0010` сохранён: он только запускает штатный worker в opaque iframe.

QA: `artifacts/shim-harness/markdown-parity.cjs`, `markdown-parity.json`, `qa_markdown_gateway.py`. Сравнение с upstream выполнено на реальном компоненте, но не на полном upstream Desktop с собственным сервером. Production и полномочия агента не менялись.

## 2026-12-02 — этап question, промежуточная точка

- Реализация ещё не завершена и не считается E2E-доказанной. Коммитов/push/deploy нет.
- В office profile permission `question` переведён с deny на allow; shell/edit/webfetch/websearch/external_directory/subagent остаются deny.
- Shim patch 0001 теперь fail-closed требует exact `question/*=allow` и по-прежнему требует deny для shell/edit/webfetch/websearch/external_directory/subagent; manifest пересчитан.
- Broker API policy получил узкие маршруты только для существующих форм: POST `/api/session/{sid}/form/{frm}/reply` с телом `{"answer":{"q0..q3":string<=512|string[]<=8}}`, общий body<=4096, без query; DELETE `/api/session/{sid}/form/{frm}` без query/body. Флаг `OpenCodeApiPolicyOptions.EnableQuestionReplies` public, default false; production MainWindow/Desktop broker включают его только для assistant runtime. GUI bridge и outer frame bridge допускают DELETE только для exact cancel-path.
- Тесты `OpenCodeRelayValidationTests|OpenCodeAssistantRuntimeTests`: 30/30 passed Release через `C:\Project\dotnet-sdk\dotnet.exe` (в `C:\Program Files\dotnet` SDK отсутствует).
- Не сделано: rebuild shim/GUI kit, патч входных ограничений question в upstream tool schema, mock provider tool-call scenario, живой WebView2 E2E reply/cancel/negative, решение по учёту metadata.kind формы. Дальше начинать с rebuild pinned kit и QA fixture; не включать subagent до зелёного question E2E.

## 2026-12-02 Model B experiment (in progress, unverified)

Architectural pivot per user directive: stock OpenCode inside AppContainer, protection at real
boundaries. Analysis written to OPENCODE_243_CAPABILITY_REVIEW.md (section "Ревизия модели").

Changes made, NOT yet built/boot-verified:
- patch 0002: Environment now uses the stock local driver `Environment.local(restrictedSpawner)`
  instead of the bare no-local driver. Spawn still restricted; network still brokered.
  Open question: upstream comment claimed realpath() fails in AppContainer+Bun — must be
  confirmed or refuted by boot test.
- patch 0001: init validation now requires deny for shell/webfetch/websearch/external_directory
  and allow for question/subagent/edit (was: deny edit/subagent, allow question only).
- OpenCodeAssistantRuntime.cs: edit/subagent now allow; read/grep/glob denies removed;
  general/explore agents enabled as mode subagent; subagent_depth 0 -> 1.
- patch 0004 (question input bounds) DROPPED per directive "no upstream patches without proven
  upstream defect"; broker-side reply validation stays as boundary input hygiene.
- update-shim-manifest.py no longer re-adds 0004; manifest has 3 patches.

Known consequences to verify next iteration:
- OpenCodeAssistantRuntimeTests expectations for deny rules will fail until updated.
- ripgrep tool: local env uses bundled rg binary + spawner.spawn("rg") -> restricted spawner
  denies -> search fail-closed. Decide: pin rg.exe in sealed runtime or accept absence.
- snapshots: git spawn denied -> capture best-effort undefined. Decision pending on pinned git.
- Explore agent upstream permissions may include shell/web; spawner/egress hard-fail makes
  escalation impossible in practice, but permission-intersection semantics must be verified
  (negative E2E: child cannot escalate).
- automations/snapshots config flags unchanged (still false/off) pending evidence.

Build/test state: shim rebuild in progress at context checkpoint; no boot test yet.

## 2026-12-02 Root causes of the patch/build instability (solved)

Three independent root causes were identified and fixed; no more blind re-cloning:

1. **Empty `.git` in the build tree.** `artifacts/opencode/build/opencode-upstream` lost its
   valid git metadata. git then resolved the outer HUB-IT repo as top-level and `git apply`
   SILENTLY SKIPPED patches (exit 0, "Skipped patch") because `packages/...` paths do not
   exist relative to the HUB-IT root. This explains earlier truncated/missing pipe-shim.ts
   states. Repair: git init + objects via `.git/objects/info/alternates` pointing at the
   master clone `artifacts/opencode-gui/opencode-upstream` + origin pointing at the same
   path + detached HEAD written as the pinned commit hash. No re-clone, ~zero disk.
2. **CRLF vs LF.** Files rewritten by git under a repo without `core.autocrlf=false` got
   CRLF endings, and LF patches then failed to match context. Fix: `git config
   core.autocrlf false` in the build tree; pristine files must be copied byte-exact.
3. **Hand-edited patch hunk counts.** Editing patch files with string replacement breaks
   `@@ -a,b +c,d @@` counts; git apply then truncates silently. Fix: after any patch edit
   run `python artifacts/shim-harness/fix-patch-counts.py <patch>` then verify with
   `git apply --check` inside the build tree before rebuilding.
4. PowerShell hazard: `$ErrorActionPreference='Stop'` makes expected-failure git stderr
   terminate the build script even through `2>$null`. Guard added in build-opencode-shim.ps1:
   git top-level must equal the tree root; post-apply verification uses Test-Path on
   pipe-shim.ts instead of a git re-check.

Disk cleanup: ~70 GB were wasted by 27 intermediate GUI-kit build workspaces
`artifacts/opencode-gui/run-2026*` (2.6 GB each) plus stale experiment trees
(llmtimeout/pdf/qa/textformats/mixed/pre-question-backup ~2.6 GB each). All deleted;
only the master upstream copy, one build tree and the last two run dirs remain.
Bun global cache (~2.5 GB) is hardlink-shared, not per-tree duplication.

## 2026-12-02 Model B experiment: decisive AppContainer/realpath evidence

Real boot test (HUB_RUN_OPENCODE_SHIM_TESTS=1, OpenCodePipeBrokerProcessTests) proved:

1. **The upstream comment was correct**: `fs.realpath()` inside AppContainer fails with
   EPERM even for the readable/writable workspace root. A stock `local:true` driver
   therefore cannot boot: filesystem.ts boot canonicalization does `fs.realPath` keyed
   on `environment.local` and fails construction with DirectoryAccessDeniedError.
2. **Upstream sanctions lexical containment for exactly our case**: filesystem.ts
   comments state non-local placements use lexical containment because "isolation lives
   at the remote sandbox or worker boundary" — the AppContainer/ACL model precisely.
3. **read/edit/write tools do NOT gate on environment.local** — the local consumers are
   filesystem boot canonicalization, shell, snapshots, vcs, formatter, ripgrep binary
   resolution, mcp/plugin host, cd tool. The original shim broke file tools for a
   different reason: its bare driver implements file operations via shell exec
   (makeFiles exec-defaults), and spawn is denied.
4. **Correct composition** (now in patch 0002): full makeLocalDriver file overrides
   (real node:fs operations) WITHOUT local:true, plus tolerant realpath fallback
   (EPERM -> lexical win32.resolve) for consumers that consult environment.files.realpath.
   Spawn stays restricted, network brokered, ACL is the FS boundary.
5. ripgrep/grep needs a pinned rg.exe decision separately; rg effect left unset so
   search reports unavailable instead of spawn-denied noise.

Build/boot status at checkpoint: runtime rebuilt with this composition; boot test pending.
Disk cleanup: ~70 GB of run-* workspaces deleted (rmdir fast path); master upstream copy
and single build tree retained.

## 2026-12-02 Model B boot test results: 4/5 real AppContainer tests pass

With the composition "full makeLocalDriver file overrides WITHOUT local:true + restricted
spawner + tolerant realpath fallback":

PASSING (real boots inside standard AppContainer, HUB_RUN_OPENCODE_SHIM_TESTS=1):
- BrokerCanUseCoreApisFromShimInsideStandardAppContainerWithoutNetworkCapabilities
- RealOpenCodeCompletesConsecutivePromptsThroughHubGatewayEgress
- RealOpenCodeCanUsePermittedMockLlmThroughBrokerInsideStandardAppContainer
- BrokerProjectDirectory variant

FAILING (1): RealOpenCodeSpawnsPinnedDocsMcpThroughRestrictedSpawner — the pinned
Hub.AgentTools.exe spawn itself SUCCEEDS ("mcp-spawn allow" audit line present, "mcp
connected" logged), but tools/list never reaches the model catalog even after the second
turn and 20s deadline. Not a boot/driver failure: catalog propagation timing or shape.
Needs investigation: whether the full-driver boot does more I/O delaying tools/list, or
the catalog refresh semantics differ. Previously passed with the bare driver.

Test configs updated to Model B profile (allow question/subagent/edit, depth 1,
general/explore as subagents). OpenCodeAssistantRuntimeTests 4/4 pass.

## 2026-12-02 MCP catalog root cause SOLVED by factorial bisect

Symptom: with the full filesystem driver the pinned docs MCP spawned and connected
("mcp-spawn allow", "mcp connected") but tools/list never reached the model catalog.

Method (artifacts/shim-harness/bisect-driver.py, logs bisect-T*.log): 2x2-ish factorial
over driver aspects, single variable per run, real AppContainer test as the oracle:

| composition                                  | result |
|----------------------------------------------|--------|
| bare driver, posix, no home (original shim)  | PASS   |
| full driver, win32 host path, home           | FAIL   |
| full driver, posix path, home                | FAIL   |
| full driver, win32 host path, NO home        | PASS   |
| full driver, posix path, NO home             | FAIL   |

TWO independent breakers isolated:

1. **home resolution**: win32+home FAIL vs win32-nohome PASS (single-variable pair).
   Mechanism: Global.Path.home inside AppContainer resolves to the ACL-inaccessible
   real user profile; user-level config reads break the MCP discovery effect chain.
   Correct by architecture: the shim is the only configuration source; nothing may
   read user-level ~/.opencode state.
2. **posix path rules + working file operations**: posix-nohome FAIL vs win32-nohome
   PASS (single-variable pair). The original bare driver masked this because its file
   operations never executed at all. posix rules on a Windows host are also a
   containment hazard (drive/UNC semantics), so win32 host rules are mandatory.

Canonical composition (now in patch 0002): full makeLocalDriver file overrides +
tolerant realpath fallback + host path rules + NO home + restricted spawner.

Contachment-relevant stock facts (packages/core/src/filesystem.ts):
- FileSystem.read enforces lexical containment always; realpath canonicalization only
  when environment.local (impossible in AppContainer - EPERM). ACL is the real boundary.
- FileSystem.write is NOT confined even in stock upstream ("clients can stage files in
  the environment's temp directory") - write containment must come from ACL/permission
  layers, not the filesystem service.

## 2026-12-02 Session checkpoint: Model B validated, committed, pushed to PR #116

Commits pushed (branch feat/oc-opencode-desktop-integration):
- 9b6269d0 agent-tools: bounded PDF + text extraction
- ae8d17ef assistant: max reasoning effort for DeepSeek V4.1 Flash
- 19bb6e88 opencode: Model B composition + question/profile restoration + build hardening
- d4f941d9 isolation: empirical ACL containment proof

Validated state:
- 5/5 real AppContainer process tests (HUB_RUN_OPENCODE_SHIM_TESTS=1) incl. pinned MCP catalog
- 30/30 relay validation + runtime profile tests
- 1/1 containment probe: junction-preplant worst case, private data unreachable, writes confined
- Disk recovered to ~12.7 GB free; prune-build-workspaces.py exists and works

CONTINUATION PLAN (next session, in order):
1. WebView2/Desktop live E2E of restored tools: Read/Edit/Write/Grep/Glob/Question/
   General/Explore/subagents with real DeepSeek - the tools are proven at process level
   but not yet end-to-end through the GUI bridge.
2. Hook prune-build-workspaces.py into the kit build orchestrator (script exists,
   integration pending); consider moving shim-harness scripts into a tracked location
   (currently artifacts/ is gitignored - bisect-driver.py, fix-patch-counts.py,
   update-runtime-hashes.py are NOT in the repo).
3. Build automation completion: canonical patch generation workflow (never hand-edit
   patch files; regenerate from a scratch diff); hash control is already enforced.
4. Skills investigation: project-level .opencode/skills loading with the new driver
   (home intentionally unresolved - user-level skills stay out by design).
5. Snapshots/Automations remain disabled - separate decisions, need git spawn mediation.
6. Full Model A vs Model B comparison table in the capability review.
7. World-readable object exposure inside AppContainer: probe recorded but not captured
   in test output; rerun with visible logging if the security review needs it.

Diagnostic tooling worth keeping: bisect-driver.py factorial harness pattern -
edit generated pipe-shim.ts, bundle-only rebuild (bun tools/build-pipe-shim.ts),
update-runtime-hashes.py, single-test dotnet run. ~4 min per experiment vs 15+ naive.

## 2026-12-02 Live E2E operational procedure (Model B acceptance)

Chain (all in artifacts/shim-harness):
1. Backend must run at 127.0.0.2:15176 with assistant gateway + real DeepSeek keys
   (it was already up this session - verify with any 200/404 response, not connection error).
2. node start-desktop.js - spawns HUB.Desktop.exe (PerfBench build) detached with
   isolated roots under C:\Project\opencode-artifacts\v3-e2e-fc81eeaa\live,
   CDP port 19246, HUB_OPENCODE_ARTIFACT_ROOT pointing at artifacts/opencode.
   Exits 0 when CDP answers. Perf login: oc-live-user / qa-fixed-test-secret-18.
3. State json for harnesses: {"cdp":"http://127.0.0.1:19246","frontend":"http://127.0.0.2:15176/","backend":"http://127.0.0.2:15176"}
4. node office-v3-live.js <state.json> - Playwright CDP observes top-frame WebView2,
   records opencode.request/response/SSE into window.officeQa, drives scenarios.
   Evidence written to artifacts/shim-harness/evidence.
5. restart-desktop.ps1 exists for teardown/restart; office-v3-memory.ps1 captures RAM.

CRITICAL: the Desktop runtime consumes artifacts/opencode/runtime - the Model B
canonical build (full driver, no home, win32 rules). Rebuilds require Desktop restart.

## 2026-12-02 Live E2E in-progress state (continuation-critical)

DONE:
- artifacts/shim-harness/modelb-acceptance.js written: 8 real user scenarios
  (write-read, edit, glob, grep-probe, question+answer, subagent-explore,
  negative-shell, negative-outside) with SSE tool-invocation observer injected
  into top WebView2 frame. Input: artifacts/shim-harness/live-state.json (created,
  cdp 19246, backend 127.0.0.2:15176). Run: node artifacts/shim-harness/modelb-acceptance.js artifacts/shim-harness/live-state.json [comma-scenario-ids]
  Evidence output: artifacts/shim-harness/evidence/modelb-acceptance.json
- Stale Desktop killed; PerfBench rebuild launched in background (shell 332f85,
  log artifacts/shim-harness/desktop-perfbench-build.log). After build: node
  artifacts/shim-harness/start-desktop.js then the acceptance script.

OPEN QUESTION - real DeepSeek wiring: 127.0.0.2:15176 serves frontend but answers
404 on /api/v1/assistant/* - it is NOT the assistant QA backend. Prior QA used
start-office-v3-stream-qa.py which imports C:\Project\opencode-artifacts\v3-qa\start_qa_env.py
and substitutes a SYNTHETIC OpenAI stream (controllable: OFFICE-QA-QUESTION mode exists,
drives tool calls deterministically). For real DeepSeek the QA backend must start with
the real assistant gateway + corporate keys; investigate how start_qa_env.py assembles
the backend and whether it supports real provider mode. The synthetic path is still
valuable for deterministic tool-driver scenarios (question/subagent orchestration),
but the user asked for real DeepSeek acceptance - check WEB-itinvent/backend
assistant_gateway config env names and .env for the DeepSeek-compatible endpoint.

## 2026-12-02 Live smoke progress (context handoff)

CHAIN ALIVE: real Desktop login (Acceptance user), /ai-agent renders opencode-gui
iframe (/opencode-gui/new-session), composer = contenteditable div placeholder
"Промпт" INSIDE the opencode-gui frame, send button aria-label "Отправить".
modelb-acceptance.js fixed for frame targeting (fix-acceptance-frames.py) - prompt
sent successfully through real WebView2.

FIRST RESULT: write-read scenario completed in ~2min but tools[] EMPTY - either
model did not invoke tools or SSE observer misses events or backend lacks working
LLM gateway (api/v1/assistant/* answered 404 on this 15176 instance!). NEXT STEP:
open the assistant page manually via probe and READ the actual visible reply text -
did the model respond at all? Then verify: (a) whether SSE /api/event frames reach
window.modelBQa.events, (b) what backend serves LLM for this chain, (c) whether
shim validation passed inside Desktop (check desktop-perf.jsonl in the live dir).

KEY UNRESOLVED WIRING: which backend+keys the live chain must use for real DeepSeek.

## Контрольная точка живой приёмки персистентности (2026-12-02, HEAD 4b04bae7 + локальные правки)

### Доказанное в живом QA-стенде (порты 15186/18056/19371, каталог .codex_tmp/pr116-live-dafcaec5)
- Backend запущен из ветки PR #116, маршрут /api/v1/assistant/grant/binding активен (401 без гранта).
- Автологин PerfBench, вход, создание сессии ses_dc7e993b4ffezMctzBJ2xpkKZ5, ответ DeepSeek видимый в GUI («проверка», 4 шлюзовых вызова outcome=ok в gateway_llm_calls.jsonl).
- Вложение fixture-inventory.xlsx прошло через штатный upload: input/c841bf9df4674168b94a3795c7eba834.xlsx, хэш совпадает с фикстурой; результат output/qa-persistence.txt = QA-PERSIST-116; GUI показал маркер завершения QA-PERSIST-DONE.
- Штатное закрытие Desktop (CloseMainWindow) и перезапуск с теми же env (storage root общий): runtime.lock освободился корректно.

### КЛЮЧЕВОЕ: SQLite хранит всё корректно
Прямая проверка opencode.sqlite после перезапуска: таблица project=1 строка (worktree = постоянный путь u3.wАдминистратор, time_active свежее), session_v2=1 (title, tokens, model hub/auto, idle_outcome=succeeded), session_message=11, session_part=8. Данные НЕ потеряны.
project_directory=0, workspace=0 — пусто.

### Текущий блокер (точная локализация)
После перезапуска GUI открывается на /opencode-gui/new-session. Трассировка моста за 12 с: все каталоги (project, location, command, integration, config, model, agent, provider, mcp, skill, shell, form, reference, vcs, session/active) возвращают 200, но НИ ОДНОГО запроса GET /api/session со стороны GUI нет — список сессий не запрашивается вовсе. Home (`/`) рендерит «HUB Assistant…» (14 символов) и редиректит/показывает new-session.
Гипотезы по рангу:
1. Home сессии запрашивает только для проектов из какого-то источника, который пуст (project_directory=0 или /api/location не возвращает project). Проверить: что возвращает GET /api/project телом (200, но содержимое не проверено), как home/sessions/controller.ts собирает проекты, откуда project_directory должен заполняться в stock (возможно при создании worktree/vcs — а /api/worktree у нас endpoint-denied!).
2. /api/worktree и /api/worktree/refresh отклонены relay (endpoint-denied) — в stock это часть регистрации проекта/worktree; при первом запуске сессия создаётся и без них, но повторное открытие/листинг может зависеть от worktree-записей.
3. Редирект на new-session выполняет projectNavigation() в home/route.tsx — проверить условие.

### ВАЖНО про предыдущий ложный вывод
«GUI не отправляет POST /api/session» было ЛОЖНЫМ: причина — fill() не активировал composer; после click+keyboard.insertText кнопка стала активной, POST /api/session вернул 200, prompt 200, ответ DeepSeek получен. В harness modelb-acceptance нужно заменить composer().fill() на click+insertText.

### Незакоммиченные локальные правки (нужно закоммитить)
- OpenCodeUnboundStorageException + код storage-binding-missing в BrokerHost bind (диагностика старых хранилищ).
- Тест StorageBindingRejectsUnboundExistingDataAndAnotherHubUser обновлён; PortalWithoutGrantCannotBindEvenWithAValidWebViewUserShape добавлен ранее.
- Целевые тесты проходили 11/11 и 2/2 до этой точки; полный регресс 2427/2427 был до них.

### Следующие шаги по порядку
1. Проверить тело GET /api/project (через мост/в БД уже видно: project есть — значит list должен вернуть 1 проект!). Тогда почему Home не запрашивает сессии? Читать home/sessions/controller.ts + home/model.ts: откуда берутся проекты для запроса сессий.
2. Проверить роль project_directory/workspace в stock: grep в core/src для project_directory — кто пишет туда.
3. Проверить, зависит ли листинг от location[directory] query и не отклоняет ли relay его (exact worktree match) после рестарта.
4. Исправить первопричину минимально, затем: живой прогон восстановления истории + продолжение диалога + аварийное завершение.
5. Далее по программе /goal: input-защита, Skills негативы, WebSearch/WebFetch, документы, производительность, MSI.

### QA-стенд как перезапустить
Desktop QA pid 61948 (2-й запуск). Скрипт .codex_tmp/pr116-restart-desktop.ps1 -QaPid <pid> [-Crash]. Backend/frontend alive: 63080/42220(uvicorn+vite). CDP 19371.

### Уточнение первопричины (продолжение диагностики)
`projects.used()` в app/src/runtime/server/runtime.tsx:301-306: Home перечисляет сессии ТОЛЬКО для проектов, которые ЭТОТ КЛИЕНТ использовал — фильтр серверного списка проектов по клиентскому набору project ID (client-side persistence, не серверная БД). Если клиентское хранилище (WebView2 profile localStorage/иное) теряет регистрацию project ID, Home не запрашивает /api/session вообще — ровно наблюдаемый симптом. Проверить: (1) как projects.used/last/migrate хранятся (runtime/server/persistence.ts), ключ по serverKey = base64("https://hub-opencode.local/"); (2) сохраняется ли это хранилище в WebView2 profile между перезапусками Desktop; (3) не меняется ли serverKey/доступ к storage в sandboxed iframe (ранее localStorage выбрасывал SecurityError "sandboxed and lacks allow-same-origin" — ВЕРОЯТНАЯ ПЕРВОПРИЧИНА: iframe sandbox без allow-same-origin => клиентская персистентность stock GUI недоступна, проекты никогда не запоминаются, Home всегда пуст). Проверить атрибут sandbox iframe в AiAgent.jsx. Если так — минимальное исправление на стороне оболочки/iframe-политики, не в upstream.

### ПЕРВОПРИЧИНА подтверждена кодом (2026-12-02)
`AiAgent.jsx` iframe: `sandbox="allow-scripts allow-downloads"` БЕЗ `allow-same-origin` — opaque origin, localStorage выбрасывает SecurityError (подтверждено живой пробой). Stock GUI хранит «проекты, которые использовал этот клиент» в клиентской персистентности (runtime/server/persistence.ts + runtime.tsx:301-306 `projects.used()`); без неё Home не запрашивает `/api/session` вообще — точный наблюдаемый симптом. Это НЕ регрессия создания сессий (POST /api/session работает, 200, DeepSeek отвечает), а разрыв клиентской персистентности GUI.
Тест `AiAgent.test.jsx:97` явно закрепляет opaque origin (`not.toContain('allow-same-origin')`) — осознанная мера изоляции от портала. Просто добавить allow-same-origin НЕЛЬЗЯ: frame тогда same-origin с порталом и получает доступ к его DOM/localStorage (auth) — ослабление изоляции.
Штатный по дизайну путь уже заложен: canonical origin `https://hub-opencode.local/` (hub-bridge.ts HUB_SERVER_URL, serverKey в URL iframe, README opencode-gui) — отдельный origin через WebView2 virtual host mapping. При нём: (1) client persistence работает (нормальный origin + allow-same-origin безопасен, т.к. origin не портальный); (2) изоляция от портала сохраняется; (3) stock GUI не меняется. Реализация: SetVirtualHostNameToFolderMapping/подача GUI под hub-opencode.local вместо same-origin `/opencode-gui/` + пересмотр sandbox-флагов и теста AiAgent.test.jsx:87-98. Проверить, как static GUI сейчас отдаётся в production layout и как QA vite отдаёт /opencode-gui/.
Следующий шаг исполнителя: реализовать canonical-origin раздачу GUI (Desktop virtual host), затем живой прогон: сессия → штатное закрытие → перезапуск → Home показывает сессию → открытие истории → продолжение диалога; далее аварийное завершение. Все факты/порты/пути — в контрольной точке выше.

### Контрольная точка canonical-origin/persistence (2026-12-03, локальные правки поверх 7b81b317)
Факты диагностики:
1. Первичная причина пустого Home — не потеря SQLite и не POST /api/session. SQLite содержит project/session/messages. Home не запрашивает sessions из-за клиентского состояния stock GUI.
2. `sandbox` без allow-same-origin делал origin opaque и ломал client persistence. Нельзя просто включить allow-same-origin на портальном origin — поэтому GUI переводится на canonical isolated origin `https://hub-opencode.local`.
3. `SetVirtualHostNameToFolderMapping` подтверждённо НЕ совместим с WebResourceRequested (официальная документация WebView2): directory `/opencode-gui/` даёт ERR_FILE_NOT_FOUND, SPA fallback перехватить нельзя. Поэтому в `OpenCodeGuiVirtualHost.cs` реализован статический host через `WebResourceRequested` без virtual-host mapping. Обязательно нужен overload `AddWebResourceRequestedFilter(..., CoreWebView2WebResourceRequestSourceKinds.All)`, иначе subresource requests cross-origin OOPIF iframe не перехватываются и падают с ERR_NAME_NOT_RESOLVED.
4. После этого GUI реально загрузился в QA с canonical origin, localStorage доступен, `/opencode-gui/` переписывается на SPA index без смены URL.
5. Второй независимый блокер найден в overlay: `hub-entry.tsx` принудительно использовал `platform.storage: () => hubMemoryStorage` и не создавал browser IndexedDB draftStore. Это полностью обнуляло persistence даже при исправном origin. Исправление overlay: stock localStorage по умолчанию, memory fallback только как side-effect для недоступного localStorage, `draftStore: createBrowserDraftStore()`. Generated bundle НЕ править вручную; запущена каноническая пересборка `powershell -File desktop/opencode-gui/build-opencode-gui.ps1` (background shell 94fd80).
6. Следующий вероятный блокер после rebuild: patch `0009-chat-first-experience.patch` EmployeeChat на `/` всегда создаёт/выбирает draft после connected location.get и не проверяет существующие session tabs/history. Нужно живое поведение после storage rebuild, затем минимально восстановить доступ к существующим сессиям штатными tabs/session route, не переписывая upstream.

Текущие незакоммиченные файлы: AiAgent.jsx/test, MainWindow.xaml.cs, OpenCodeGuiVirtualHost.cs/tests, hub-entry.tsx, README возможно надо обновить. Не коммитить `.testobj` и `.codex_tmp`.
Проверки уже: desktop PerfBench build 0 errors; frontend AiAgent/opencodeFrameBridge 41/41 then AiAgent 11/11; OpenCodeGuiVirtualHostTests 3/3.
QA: backend/frontend alive 15186/18056, CDP 19371; запускать HUB.Desktop PerfBench с env HUB_OPENCODE_GUI_PUBLIC_ROOT=C:\Project\HUB-IT-oc-integration\WEB-itinvent\frontend\public. Перед rebuild/пересборкой закрывать QA Desktop, иначе DLL/file locks.

### Контрольная точка 2026-12-03 ~00:58: живой submit/SSE после canonical persistence rebuild
Состояние: каноническая пересборка GUI завершена успешно (`build-opencode-gui.ps1`), generated bundle в `WEB-itinvent/frontend/public/opencode-gui` обновлён. В bundle есть `opencode-drafts`; `hubMemoryStorage` как platform storage больше не используется. В живом isolated origin подтверждены реальные `localStorage` ключи `opencode.window.browser.dat:tabs`, `tabs.recent`, `opencode.global.dat:server` и IndexedDB `ok`. Draft prompt реально переживает reload: текст «Ответь одним словом: готов» восстановился в `/new-session?draftId=5bc864b9-8003-48e9-9983-0a4414a46ed9`.
Важно: это доказывает только client draft persistence, НЕ server session persistence и НЕ восстановление истории.

Историческая гипотеза этого запуска: при отсутствии POST ранний клик мог попасть в штатный `held`, если `snapshot.selection` ещё отсутствовал при `snapshot.loading=true`. Само состояние не было измерено. В актуальной точке продолжения ручной клик после загрузки действительно создал сессию и отправил запрос.

SSE transport НЕ сломан: probe `.codex_tmp/pr116-sse-boot-evidence.json` показывает `/api/event` -> responseStart 200 с `content-type:text/event-stream`, первый chunk `server.connected` через ~74ms, затем heartbeat и `project.updated`. Probe `.codex_tmp/pr116-frame-messages-evidence.json` подтверждает, что эти же сообщения реально доходят до iframe (`sourceParent:true`). Поэтому не чинить SSE framing.

Вероятный блокер model readiness: `createComposerControls.loading` ждёт `selection.ready()`, `data.location.agent.list(directory)!==undefined`, `providers.ready()`. Нужно проверить фактические body `/api/agent`, `/api/model`, `/api/provider`, `/api/config` и их location key. НЕ доказано. Попытка `.codex_tmp/pr116-api-bodies-probe.cjs` дала неопределённый результат: иногда `/api/location` отвечает, иногда запросы висят; позже `.codex_tmp/pr116-manual-api-probe.cjs` попадал в synthetic `hub.bridge.unavailable`, потому что bridge не был ready после частых reload.

Критическая помеха тестирования: каждый `page.goto/reload` создаёт новый hubBridgeToken/instance и новый broker lifecycle. Частые reload приводят к runtime.lock contention/задержкам и `hub.bridge.unavailable`; это артефакт теста, не обязательно production defect. Для следующей живой приёмки НЕ reload страницу многократно. Лучше закрыть QA Desktop pid 65336 gracefully, удалить/освободить runtime.lock корректно через shutdown, затем один раз запустить `.codex_tmp/pr116-start-desktop.ps1`, один раз открыть `/ai-agent`, дождаться ready и дальше действовать в том же frame.

Известные endpoint-denied из успешной трассы: `/api/worktree`, `POST /api/worktree/refresh`, `/api/experimental/automation`, `/api/experimental/flag` отклоняются Broker allowlist. Нужно сопоставить со stock OpenCode 2.4.3: либо добавить безопасную валидацию read-only worktree/flag endpoints, либо доказать, что они не влияют. `experimental/flag` upstream обрабатывает missingEndpoint только как HTTP 404, а broker сейчас возвращает transport `opencode.error`, поэтому fallback может не сработать; это подозрительно для глобального sync, но composer loading напрямую зависит от agent/model/provider/config.

Файлы evidence: `.codex_tmp/pr116-send-evidence.json` (click без POST), `.codex_tmp/pr116-sse-boot-evidence.json` (SSE good), `.codex_tmp/pr116-frame-messages-evidence.json` (SSE reaches iframe), `.codex_tmp/pr116-manual-api-evidence.json` (bridge unavailable artifacts), `desktop-root/Logs/hub-desktop.log` (мало деталей). Scripts: `pr116-start-desktop.ps1`, `pr116-manual-api-probe.cjs`, `pr116-api-bodies-probe.cjs`, `pr116-send-live.cjs`; manual probe теперь делает goto и wait, не забудь подождать bridge ready.

Storage state: `.codex_tmp/pr116-live-dafcaec5/live/storage/u3.wАдминистратор`; `runtime.lock` существует; SQLite 4096 + wal ~1.4MB; уже есть `project/input/c841...xlsx` и `project/output/qa-persistence.txt` из прошлых прогонов. Не удалять вручную без необходимости. Не коммитить `.codex_tmp` или `.testobj`.

Незакоммиченные производственные изменения всё ещё: `AiAgent.jsx/test`, `MainWindow.xaml.cs`, `OpenCodeGuiVirtualHost.cs/tests`, `hub-entry.tsx`. README `desktop/opencode-gui/README.md` всё ещё противоречит новой canonical модели (opaque/memory-only) и должен быть обновлён после verification.

Следующие точные шаги:
1) Закрыть QA Desktop gracefully, убедиться pid/path correct, затем один clean start.
2) В одном CDP сеансе goto `/ai-agent`, дождаться frame+bridge ready, не reload. Через manual bridge probe или SDK trace получить bodies agent/model/provider/config и понять, почему `controls().model.loading` не снимается.
3) Если bodies валидны, проверить locationKey mismatch (Cyrillic path canonical/alias) и sync rejection. Если endpoints пустые/ошибочные — чинить broker policy минимально.
4) После успешного POST `/api/session` проверить prompt POST и DeepSeek ответ. Затем graceful restart и crash restart persistence.
5) Отдельно исправить `0009-chat-first-experience.patch` EmployeeChat: сейчас `/` всегда chat-first draft и не показывает stock Home/session history. Даже если tabs restore виден, это не полноценное восстановление истории. Нужно использовать stock HomeOverview/сessions или минимально открывать existing session/tab, но решение принять по живому evidence.

### Контрольная точка 2026-12-03: canonical preview подтверждён, grant fix закоммичен

- Изолированный browser preview `.codex_tmp/pr116-opaque-preview.cjs` после исправления самого probe: PASS. Evidence `.codex_tmp/pr116-opaque-browser-evidence.json`: opaque origin=`null`, parentStorage=false, IndexedDB denied, draft DB отсутствует; canonical origin=`https://hub-opencode.local`, parentStorage=false, ownStorage=true, IndexedDB database `opencode-drafts` присутствует. Единственная строка errors=`undefined` в harness — не блокирующий artifact capture, требует только косметической диагностики, не продуктового исправления без новых фактов.
- Ручное подтверждение пользователя о кнопке «Отправить» принято как факт: после загрузки каталогов send работает. Не переоткрывать гипотезу composer-held без новых доказательств.
- Найден и исправлен отдельный defect доставки обновления grant: `DesktopBridgeProtocol` парсил `opencode.grant`, а `DesktopBridgeHost` не включал `DesktopInboundMessageType.OpenCodeGrant` в маршрутизацию к `OpenCodeInstanceCoordinator`; long-running instance никогда не получал refreshed grant. Коммит `e3c981b7d fix(opencode): route refreshed assistant grants to the instance coordinator`; targeted test `DesktopBridgeProtocolTests` 124/124 green.
- Canonical-origin product changes still uncommitted: `AiAgent.jsx/test`, `MainWindow.xaml.cs`, `OpenCodeGuiVirtualHost.cs/tests`, `hub-entry.tsx`, docs. Do not commit `.codex_tmp` or `desktop/.testobj`.
- Active implementation: per-user isolation of canonical-origin stock persistence. Chosen direction: pass stable `hubUserKey=u<hubUserId>` (no sessionGeneration) in iframe URL; scoped localStorage provider; user-scoped IndexedDB draft DB; fail closed to memory/no persistence if canonical scope invalid; never write legacy unscoped keys. Background implementation agent 9e7cf766 was working on it. Re-check its report before editing overlapping files.
- Background read-only packaging research agent 6ad3a518 was inspecting reproducible packaging of `opencode-public/opencode-gui` for Desktop/MSI.

### Контрольная точка 2026-12-03: packaging research и per-user diff pending review

- Read-only packaging research completed (agent 6ad3a518). Decision: do NOT embed GUI via `.csproj` and do NOT enumerate hashed assets in WiX. Correct path: canonical build output `WEB-itinvent/frontend/public/opencode-gui`; generated `gui-artifact-manifest.json`; `scripts/desktop/publish.ps1` atomically copies validated tree into `publish/opencode-public/opencode-gui`; existing recursive WiX harvest already packages it. Must validate source/copy SHA256+size/provenance/kit. Critical additional blocker: current kit stamping is lost because `build-assistant-kit.ps1` stamps source temporarily for `dotnet build`, while installer runs a fresh `dotnet publish` after reverting; fix via MSBuild `OpenCodeKitId` assembly metadata passed to both build/publish, not source rewriting. Full details are in the completion notification for agent 6ad3a518; do not implement blindly without reviewing current per-user diff.
- Per-user implementation agent 9e7cf766 is still running unusually long. It has already modified the worktree but no final report/tests yet. Current dirty delta includes expected `AiAgent.jsx/test`, `hub-entry.tsx`, `hub-storage.ts`, `artifact-manifest.json`, new `0011-user-scoped-client-persistence.patch`, but ALSO unexpected `upstream-package/v2.4.2/packages/app/public/oc-theme-preload.js` (+47 lines-ish in diff stat). Before commit, inspect that file carefully; it was not in the requested minimal design and may be unrelated or agent-initiated hardening. Do not overwrite or revert blindly.
- A `bun.exe` process pid 63096 from AppContainer runtime path was alive; several node processes exist, some unrelated QA servers. Do not kill broadly. If checking whether agent is stuck, identify exact child process tree first.
- Grant routing fix is already committed as `e3c981b7d`; other canonical/per-user changes are not committed.
- Next exact actions after context restore: (1) wait/read agent 9e7cf766 report; (2) inspect `git diff` especially `oc-theme-preload.js`, `hub-storage.ts`, `0011` patch; (3) run/confirm frontend tests and isolated GUI build evidence; (4) commit canonical-origin baseline separately from per-user isolation if diffs can be logically separated; (5) only then implement packaging recommendations as a separate task.
