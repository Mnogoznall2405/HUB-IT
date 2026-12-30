# HUB-IT Agent (C#) — экспериментальный parity-тракт

.NET 8-кандидат Windows-агента **Inventory + Scan** для проверки совместимости с `agent.py`. Текущие исходники C# — **1.4.31**, предыдущий миграционный пакет — **1.4.28**; эталон Python — **1.4.26**. Старый проект `agent-dotnet/installer` остаётся отдельным пилотным MSI; migration-only пакет замены Python находится в [installer/migration](installer/migration/README.md) и не является clean-install каналом.

Версия EXE, отчёта агента и собираемого MSI задаётся в `agent-dotnet/Directory.Build.props`; миграционный пакет `1.4.28` — отдельная сборка, не переиздание pilot `1.4.27` и не изменение Python/legacy release. При сборке установщика версия переданного EXE проверяется до упаковки. Серверная раздача пакета использует ProductVersion и SHA-256 локального MSI; для внешней ссылки версия и хэш задаются явно в конфигурации сервера.

## Учётные записи Windows в полном отчёте

При `ITINV_SECURITY_POSTURE_ENABLED=1` полный снимок включает необязательный раздел `windows_accounts` (до 256 записей). Heartbeat его не отправляет. На контроллере домена или при неизвестной роли сбор пропускается. Для доменных профилей на этом ПК агент не запрашивает парольную политику пользователя. Разрешение имени профиля через Windows может обращаться к домену.

При недоступности основного источника агент пытается вернуть неполный список локальных записей (`partial=true`). Неизвестные свойства не означают `false`, а `password_required=false` не доказывает отсутствие пароля. В отчёт попадают только выбранные признаки и даты, без паролей, SID и исходного текста событий. Для просмотра через портал нужно право `computers.manage`.

## 1.4.30 — историческая проверка кандидата

По умолчанию полный отчёт отправляется раз в час, heartbeat — через 150–180 секунд, ПО собирается раз в сутки. Явные значения в конфигурации сохраняют приоритет. Между обычными циклами короткий heartbeat пропускает Outlook и профили. Паспорт оборудования и печать собираются в одном фоновом задании: ожидание в основном отчёте ограничено остатком секундного бюджета, запоздавшие данные могут прийти со следующим полным отчётом. Нет данных не означает ноль.

«Запросить отчёт» доступен при поддержке агента и правах чтения и управления ПК. Запрос живёт 10 минут, дубли объединяются. На heartbeat агент получает идентификатор; только сохранённый полный отчёт с этим идентификатором подтверждает обновление. Очередь HTTP сама по себе не подтверждает завершение. Управление требует настроенной БД приложения. Обновите оба обработчика Inventory до начала пилота.

Панель парка лишь разделяет кандидатов по последнему отчёту и показывает причины отложить обновление. Она не проверяет Windows Installer, задачу или права локально и ничего не устанавливает. История ресурсов хранит до 192 часовых точек за восемь суток. Прогноз требует данных не менее чем за семь разных дней и устойчивого снижения свободного места. Portable-копии не подтверждают установку. Сверка ITINVENT и черновик МПЗ не изменяют учёт или 1С.

Автозадачи выключены по умолчанию. Администратор включает правило отдельно на ПК с однозначным ответственным. Нужны три независимых часовых наблюдения и подтверждение свежим полным отчётом. При смене привязки нужна повторная проверка. Отключение не отменяет создание, которое уже началось. Повтор после остановки обработчика или переполнения очереди возможен при следующем полном отчёте. Восстановление показателей не закрывает задачу автоматически.

Для 723 синтетических ПК с 192 точками на ПК за 30 прогонов расчёта правил и совпадений мониторов p50 = 128 мс, p95 = 146 мс. Это не скорость API, сети, БД или агента.

Собраны и проверены без установки два MSI. [Протокол 1.4.30, контрольные суммы и границы проверки](scripts/ACCEPTANCE-1.4.30.md). Для тестовых запусков `--skip-outlook` пропускает поиск хранилищ и профилей Outlook, а `--skip-profiles` отдельно отключает обход для расчёта размеров профилей. Эти флаги не отключают остальную инвентаризацию.

Следующий этап — [приёмка на изолированных Windows-клонах со снимками](installer/migration/README.md). До неё не архивировать Python, не выдавать эти MSI через `self_update` и не распространять их на парк.

В 1.4.29 обычный цикл отправляет основной отчёт без ожидания пересчёта профилей. При устаревшем или отсутствующем кэше `agent_runtime.profile_refresh_pending=true`, поле `user_profile_sizes` пропущено, старые размеры остаются на сервере. После подтверждения отчёта запускается один фоновый обход. Результат доставляется через очередь Inventory как heartbeat. Для немедленной записи и обновления поиска сначала обновите обработчик Inventory; старый сервер может отложить сохранение до штатного цикла. `agent_runtime.collector_ms` и `collection_ms` — время синхронного сбора в мс без HTTP, `user_profile_sizes.duration_ms` — длительность самого обхода. Разовые режимы `--once` и `--dry-run` не откладывают расчёт. Миграционный MSI 1.4.28 не является обновлением 1.4.28 → 1.4.29.

Кэш `scan_agent_state.json` заполняется только после подтверждённой сервером доставки документа. При смене версии анализа, набора шаблонов или фильтра расширений документ будет проверен повторно; повреждённый или нечитаемый state не перезаписывается. Файл состояния рассчитан на одного писателя — активного scan-агента.

Текущая целевая компоновка процесса: **Inventory + Scan**. `fs_egress`, история
браузеров, интерактивный browser probe и Telegram/MAX probes не входят в рабочий
runtime и не устанавливаются MSI. Исходники старых probe/receipt-модулей сохранены
в репозитории для архива и исторических тестов, но исключены из сборки
`Hub.Agent.Core`.

## Структура

```text
agent-dotnet/
├── Hub.Agent.sln
├── src/
│   ├── Hub.Agent.Core/          # конфиг, inventory/scan, транспорт, спул, логи
│   │   ├── BrowserProbe/        # архивный DLP-код, исключён из Core
│   │   └── FsEgress/            # архивный DLP-код, исключён из Core
│   ├── Hub.Agent/               # ITInventAgent.exe (entrypoint, CLI)
│   ├── Hub.ScanHandoff/         # одноразовый возврат журналированной Scan-очереди Python
│   └── Hub.BrowserProbe/        # legacy standalone probe, вне solution
├── installer/                   # WiX v5 candidate MSI, не deployment artifact
├── tests/Hub.Agent.Tests/       # xunit: конфиг, очередь, ACK, scan/PDF, коллекторы
└── scripts/                     # локальные parity/measurement scripts
```

`BrowserProbeTests.cs` и `FsEgressTests.cs` сохранены как архивные источники, но
исключены из тестового проекта. `Hub.BrowserProbe` оставлен отдельным проектом
вне `Hub.Agent.sln`, чтобы исторический код можно было исследовать без включения
в текущий агент.

## Текущий перенос

| Блок | Python | C# | Комментарий |
|---|---|---|---|
| Конфиг `.env`, defaults, клампы | `load_config` | `AgentConfig` | имена переменных сохранены |
| Лог `itinvent_agent.log` + ротация | `setup_logging` | `AgentLog` | 10 МБ, 3 файла |
| Очередь `Spool/inventory/pending|dead_letter` | `send_data` | `InventorySpool` | формат item совместим |
| HTTP + `X-API-Key` + ACK `success:true` | `_post_payload` | `InventoryClient` | ретраи 0/2/5/15 с; scan использует тот же strict ACK |
| Host/OS/CPU/RAM/серийник | `agent.py` | `HostCollector`, `SystemCollector` | WMI вместо PowerShell |
| Диски, мониторы, сеть, ПО, security, USB | `agent.py` | collectors | parity по полям текущего inventory payload |
| Outlook PST/OST и размеры профилей | `agent.py` | `OutlookCollector`, `ProfileSizesCollector` | те же state/cache-механизмы |
| Reboot reminder | `maybe_notify_reboot_required` | `RebootReminder` | msg.exe, окно 9–18, состояние |
| Scan | `scan_agent/agent.py` | `ScanAgentService` | patterns, PDF-срезы, document upload, outbox, задачи, heartbeat, ротация ключей, пакетные загрузки |
| `agent_runtime.sidecars` | `collect_sidecar_health` | `InventoryCollector` | `scan.alive` динамический; DLP sidecars всегда `false` |

Scan поддерживает `ping`, `scan_now`, `rotate_key`, `self_update`,
`install_package` и legacy `disable_message_probes`. Команда
`disable_message_probes` только удаляет старые scheduled tasks и останавливает
старые probe-процессы; она ничего не включает.

`scan_now` сначала атомарно сохраняет marker в `ScanAgent/outbox/task_results` и
имена локально созданных outbox-событий. Текущая версия полного анализа —
`scan-ocr3-text10-rus-v9`: изменилось только правило `dsp_with_exclusion` в bundled YAML;
выборки без этого правила по-прежнему подписываются и кэшируются как
`scan-ocr3-text10-rus-v8` и не переанализируются из-за этой смены. Oversized PDF/text
отправляются как metadata-only `analysis_incomplete` без чтения содержимого. Пока
подтверждены не все события задачи,
агент сообщает `acknowledged/agent_outbox` с `ingest_complete:false`; после
последнего ingest ACK и checkpoint сообщает `acknowledged/server_processing` с
`ingest_complete:true`, а решение об OCR принимает только сервер. Result marker
удаляется только после строгого HTTP 2xx с JSON `success:true`. Доставка
документов at-least-once: при аварии в коротком окне между ingest ACK и
локальным commit/delete событие может быть повторено с тем же `event_id`, но
потеря только `/result` ACK не требует повторной отправки документов. Общий
lease `delivery.lock` не допускает одновременную обработку одного Scan data root
двумя процессами. Перед передачей очереди Python-агент должен быть остановлен.
C# подхватывает сохранённый Python `task_result` даже без повторной выдачи задания.
Он записывает исходный список ожидаемых файлов и передаёт итог после их подтверждения.
Если количество файлов не совпадает или копии итога противоречат друг другу,
оставшиеся документы отправляются, а задание получает `SCAN_INTERRUPTED`. Если очередь
нельзя прочитать, перенос откладывается. Эта проверка не устанавливает MSI:
`python agent-dotnet/scripts/check-python-scan-handoff.py <candidate-exe>`.

### Ручной возврат Scan-очереди Python 1.4.26

`Hub.ScanHandoff` — отдельная одноразовая консольная команда для отката на Python:
она доставляет только уже журналированные в `task_results` Scan-документы и строго
подтверждённые `/result`, затем завершается. Она не запускает Inventory или Scan
agent, не опрашивает сервер, не импортирует новые legacy-группы и не входит в MSI
как автоматический шаг установки или rollback.

Предусловия: C# и Python writers остановлены оператором, команда запускается на том
же ПК с точным существующим каталогом `...\ScanAgent`. Общий `delivery.lock`
не даёт двум обработчикам одновременно изменять одну очередь, но сам по себе не
останавливает Python. Inventory, чужие файлы и неподтверждённая Scan-очередь не
переносятся и не удаляются.

```powershell
$env:SCAN_AGENT_SERVER_BASE='https://scan-server.example/api/v1/scan'  # или loopback HTTP
$env:SCAN_AGENT_API_KEY='<scan-api-key>'
Hub.ScanHandoff.exe --scan-root 'C:\ProgramData\HUB-IT\ScanAgent'
```

Ключ принимается только через переменную окружения процесса, не через командную
строку; discovery, Registry, `.env` и URL по умолчанию не используются. За один
запуск обрабатывается не более 20 документов с наступившим сроком retry, без
принудительных повторов. Код `0` означает, что доказанная очередь пуста и strict
ACK финального результата сохранён; `2` — неверные аргументы, каталог или конфигурация;
`3` — нужно устранить причину и повторить позже либо разобрать очередь вручную.
Команда заранее останавливается без сети при corrupt marker, dead-letter,
untracked/unowned payload, missing/wrong-owner evidence, failed или inconsistent
receipt. Постоянное HTTP-отклонение документа не считается доставкой и не
перезаписывает evidence: файл остаётся в `pending` для ручного разбора. Даже после
`0` OCR и финальный статус задачи проверяются на Scan server; `0` означает только
доставку и подтверждение ingest, а не завершение OCR.

Функциональный loopback gate:

```powershell
python agent-dotnet/scripts/check-scan-delivery.py $new
```

Остаётся отдельный VM gate: установка поверх Python, сохранность ключей и обеих
очередей, major upgrade/self-update и откат на Windows-ВМ со снимком.

PDF worker использует PDFium 152.0.7961 для текстового слоя до 10 страниц;
PDFsharp создаёт срез первых 3 страниц. Это не OCR: изображения распознаёт
на **Scan server** процесс `python -m scan_server.worker_main`.
`scan_server/worker.py:_ocr_pdf_job` вызывает `scan_server/ocr.py:ocr_pdf_bytes_detailed`
(рендер PyMuPDF, Tesseract через `pytesseract`; по умолчанию `rus`, 300 DPI).
Замеры PDF и ограничения: [отчёт](scripts/PDFIUM-TEXT.md).

## Portable-программы и версии

В кандидате C# откройте **Компьютеры → карточка ПК → Программы и версии → Только portable**.
В «Поиск ПО» portable-копии тоже помечены отдельно. Например, если установлена 2.0,
а в portable-папке лежит 3.2 той же программы, поиск покажет обе версии, а проверка
установки для развёртывания — только 2.0. Старый агент без этих данных не равнозначен
агенту, проверившему папку и не нашедшему программ.

По умолчанию проверяется `%SystemDrive%\PortableApps`, **не весь диск**.
`ITINV_PORTABLE_SOFTWARE_PATHS` переопределяет список: через `;` задаются локальные
каталоги portable-ПО или конкретные `.exe`, например
`D:\PortableApps;C:\Tools\Editor\Editor.exe`. В корне каталога читаются метаданные EXE,
а в самом каталоге и непосредственных подкаталогах — пакеты PortableApps.com с
`App\AppInfo\appinfo.ini` и существующим лаунчером. Для пакета берётся `DisplayVersion`
(затем `PackageVersion`), **не версия лаунчера**; для EXE — `ProductVersion`, затем
`FileVersion`. Если версии нет, UI показывает «Не указана». Ничего не исполняется.

В 1.4.37 для непосредственных подпапок без манифеста проверяется одноимённый
EXE: `Editor\Editor.exe`, а также `Editor-2.0\Editor.exe` или `Editor v2.0\Editor.exe`.
Сначала проверяется полное имя папки. Версия берётся из файла, не из пути.
Дальнейшего обхода нет; при несовпадающих именах укажите путь к EXE явно.
Копии с теми же именем и издателем без учёта регистра и той же версией
объединяются, разные версии сохраняются отдельно.

Каталог означает «здесь лежат portable-программы»: Windows не имеет общего признака
portable. Не указывайте общие каталоги загрузок или установок. Сетевые пути, корни
дисков и reparse points пропускаются. Предел на снимок: 32 источника, 2048 просмотренных
записей каталогов, 256 portable-программ; при исчерпании лимита UI предупреждает.
Неучтённый файл, отсутствующая флешка или недоступная папка **не доказывают отсутствие
программы на ПК**.

Сбор идёт вместе с инвентаризацией ПО (по умолчанию раз в 24 часа, не в heartbeat).
`ITINV_SOFTWARE_INVENTORY_INTERVAL_HOURS=0` отключает плановый сбор, `--force-software`
форсирует один сбор. Реестр и Store остаются в `software_inventory.items`, portable —
в необязательном `software_inventory.portable.items` без путей и дат установки.
Счётчик и хэш установленного ПО сохраняют прежнее значение. Python 1.4.26 не изменён.
Проверка и сопоставление версий: [протокол](scripts/PORTABLE-RECHECK.md).

## Исторические фазы и измерения

Ранее прототип проходил фазы с `fs_egress`, history-only browser probe и
интерактивным `ITInventBrowserProbe.exe`. Эти результаты относятся к старой
экспериментальной компоновке и **не описывают текущий runtime**. Текущий MSI не
содержит browser probe, startup-ярлык или DLP-свойства/reестр-значения.

Историческое сравнение на одной Windows Server 2022 VM давало совпадение базовых
inventory-полей (hostname, MAC, serial, OS, disks, network, security, software,
USB, Outlook, profile sizes). Это точечное прошлое измерение, а не текущая
сертификация и не основание для rollout. Для свежей проверки используются скрипты
в `scripts/` на изолированной машине.

## Сборка и тесты

SDK в этом окружении: `C:\Project\dotnet-sdk\dotnet.exe` (.NET 8).

```powershell
C:\Project\dotnet-sdk\dotnet.exe build agent-dotnet\src\Hub.Agent\Hub.Agent.csproj -c Release
C:\Project\dotnet-sdk\dotnet.exe test agent-dotnet\tests\Hub.Agent.Tests\Hub.Agent.Tests.csproj -c Release
```

Свежий self-contained single-file EXE для измерения или candidate MSI:

```powershell
C:\Project\dotnet-sdk\dotnet.exe publish agent-dotnet\src\Hub.Agent\Hub.Agent.csproj `
  -c Release -r win-x64 --self-contained true `
  -p:PublishSingleFile=true -p:IncludeNativeLibrariesForSelfExtract=true `
  -o <candidate-dir>\agent-win-x64
```

Исполняемый файл не сжимается внутри single-file; MSI сохраняет сжатие CAB. Замеры: [отчёт](scripts/PDF-PERFORMANCE.md).

`agent-dotnet\dist` никогда не является fallback-источником для нового MSI:
WiX-проект требует явный `AgentExeSource`, указывающий на свежий publish EXE.
Команда сборки MSI здесь намеренно не документируется: предыдущий вариант с
`OutputPath` мог перезаписать стандартную копию в `installer\bin\Release`.
Для сравнения размера MSI собирались только из отдельных копий проекта WiX
со своими `bin`/`obj`, без установки и публикации. Это не проверка обновления.

Старый MSI в `agent-dotnet/installer` остаётся отдельным пилотным продуктом
(`UpgradeCode`, каталог `Agent (C#)`, задача `HUB-IT Agent (C#)`) и не удаляет
Python-агент. Это защитная изоляция кандидата, а не план production cutover.
Отдельный migration-only пакет описан в [installer/migration/README.md](installer/migration/README.md):
он использует семейство Python upgrade code, не поддерживает clean install/downgrade,
не создаёт и не перенастраивает canonical task, проверяет controlled maintenance
preconditions embedded read-only gate и требует заранее provisioned protected staging.
Установку любого MSI не выполнять без отдельного решения и изолированного snapshot clone.

Для scan-загрузок реализован общий resumable downloader: relative
`agent-package`/`install-package?...` разрешаются от `SCAN_AGENT_SERVER_BASE`,
scan API key добавляется только к same-origin endpoint; при cross-origin redirect
credential не передаётся. Поддержаны `Range`/`206` только после проверки
`Content-Range` на точное продолжение, `200` перезаписывает partial, `416`
передаёт уже скачанный файл на обязательную проверку SHA-256; общий предел —
512 МиБ, partial сохраняется при сетевом обрыве. Внешние HTTP(S) self-update URL
остаются возможными, но без scan credentials.

После перезапуска агент проверяет локальный файл `AgentUpgrade/pending_update.json`
и код завершения установки из доверенного каталога `AgentUpgrade/package`.
Коды успеха `0/1641/3010`, timeout 45 минут, grace после exit
180 секунд. `completed` возможен только при совпадении наблюдаемой версии с
`expected_version`. Terminal result повторяется до строгого JSON ACK
`{"success":true}`; пустой ответ, HTML/proxy page, malformed JSON, `success:false`
и другое нестрогое подтверждение не удаляют marker. Хвосты MSI-логов и
credentials не отправляются.

При ошибке 1603 агент читает журнал той же попытки (до 64 МиБ). В
`msi_diagnostic` попадает только имя известного действия и, при наличии,
числовой код. До отправки агент сохраняет результат ошибки в маркере.
Если ответ потерян и журнал с файлом кода уже удалены, агент повторяет
сообщение об ошибке для того же задания, пакета и попытки. Маркер ошибки
не даёт подтвердить успех установки.

Для автономной проверки закрытых журналов есть
`installer/migration/build-log-reader.ps1`. При запуске без параметров скрипт
компилирует утилиту и проверяет её на синтетических файлах. Локальный
`ReadMsiFailure.exe` принимает метку попытки из имени
`msiexec-<метка>.exitcode` в основном каталоге `HUB-IT/AgentUpgrade/package`.
Поддерживаются десять цифр Python и 32 строчных hex-символа .NET. Он проверяет права доступа и соответствующий
журнал, выдаёт только известное действие с кодом или причину отказа.
Эта утилита не входит в MSI и не запускает установку.

Self-update использует detached fixed worker: родительская single-file команда
атомарно обновляет доверенную копию `AgentUpgrade/Hub.UpdateWorker.exe`,
записывает marker с уникальным `attempt_id` и запускает только
`--finish-msi-update <attempt>`. Это не общий installer CLI: worker принимает
ровно один attempt, выводит каталог только из собственного `ProcessPath`,
проверяет trusted chain/ACL/reparse, строгий marker, deterministic
`agent-<sha>.msi` и производные `msiexec-<attempt>.log/.exitcode`, после чего
единственный durable claim `msiexec-<attempt>.claim` исключает повторный запуск
той же попытки. Используются только системный `msiexec.exe` и фиксированные
аргументы `/i <msi> /qn /norestart /l*v <log>`; scripts, shell, PATH lookup,
temp fallback и произвольные команды/пути запрещены. Родитель не ждёт и не
останавливает worker при своём shutdown, не передаёт API keys и оставляет только
минимальный allowlist системных переменных.

`AgentUpgrade/update.lock` сериализует чтение/checkpoint marker, download,
commit marker и spawn; heartbeat без marker не создаёт lock. До атомарной записи
журнала и успешного запуска worker задача остаётся у сервера в delivered:
premature `downloading` или busy ACK не отправляются. Установщик внутри
worker ограничен 15 минутами ожидания; исключение или timeout не создают
ложного успеха и не создают exit code. После аварии worker/хоста автоматического replay
нет: обычный агент остаётся единственным reporter, marker ждёт до 45-минутного
timeout, а claim/log/exit требуют ручного разбора перед любым повтором.
Повторный task для того же pending update не запускает installer повторно, а
task другого update явно завершается ошибкой конфликта.

Runtime **не создаёт, не чинит и не расширяет ACL** staging-каталогов и не
меняет владельца/настройки Windows. Каталоги `AgentUpgrade`, `AgentUpgrade/package`
и install-package cache должны быть заранее provisioned с доверенным владельцем
и ACL на disposable VM/изолированном образе. Проверка включает local fixed path,
parent chain, reparse points, владельца и write/delete/ChangePermissions/TakeOwnership
права каталога, а также уже существующие destination/marker/log/exit files до
open/resume/hash/execute. Если eligibility нельзя надёжно установить, операция
fail-closed с нейтральной ошибкой. Поэтому на неподготовленной машине package
execution может быть намеренно недоступен до provisioning и VM-проверки.
Для `install_package` в installed build ожидается pre-provisioned `PackageCache`
под защищённым installation root; в dev-layout используется pre-provisioned
ProgramData cache. Download ограничен общим timeout 30 минут.

Нерешённые блокеры перед любым rollout: скоординированная MSI-миграция и rollback,
end-to-end проверка реального MSI и restart/power loss поведения worker на
изолированной VM. Python-агент и его архив нельзя удалять или заменять до
успешного прохождения полного сценария на изолированной VM.

MSI-свойства текущей компоновки:

| Property | Default |
|---|---|
| `ITINV_AGENT_SERVER_URL` | `https://hubit.zsgp.ru/api/v1/inventory` |
| `ITINV_AGENT_API_KEY` | — (обязателен) |
| `ITINV_AGENT_INTERVAL_SEC` | `3600` |
| `ITINV_AGENT_HEARTBEAT_SEC` | `600` |
| `ITINV_AGENT_HEARTBEAT_JITTER_SEC` | `120` |
| `ITINV_USB_INVENTORY_ENABLED` | `1` |
| `ITINV_SECURITY_POSTURE_ENABLED` | `1` |
| `ITINV_SOFTWARE_STORE_APPS_ENABLED` | `1` |
| `ITINV_SOFTWARE_INVENTORY_INTERVAL_HOURS` | `168` (`0` отключает плановый сбор ПО) |
| `ITINV_PORTABLE_SOFTWARE_PATHS` | `%SystemDrive%\PortableApps` (только C#) |
| `ITINV_SCAN_ENABLED` | `1` |
| `SCAN_AGENT_SERVER_BASE` | `https://hubit.zsgp.ru/api/v1/scan` |
| `SCAN_AGENT_API_KEY` | — (нужен для scan) |
| `SCAN_AGENT_POLL_INTERVAL_SEC` | `600` |
| `SCAN_AGENT_OUTBOX_DRAIN_INTERVAL_SEC` | `10` (независимый верхний интервал outbox drain между poll; retry и handoff-only не меняются) |
| `ITINV_OUTLOOK_SEARCH_ROOTS` | `D:\` |

## Безопасный локальный запуск

- Установленный под `Program Files\HUB-IT\Agent (C#)` бинарь использует
  изолированный `C:\ProgramData\HUB-IT-CSharp\Agent`.
- Dev-сборка вне Program Files пишет в `%LOCALAPPDATA%\HUB-IT\Agent` и по
  умолчанию отказывается от сетевых операций без `--allow-send`.
- Переопределение данных: `--data-dir <path>` или `ITINV_AGENT_DATA_ROOT`.

```powershell
# ничего не отправляет, пишет JSON и не трогает state-файлы
ITInventAgent.exe --dry-run --force-software `
  --data-dir C:\Temp\hub-agent-test --out C:\Temp\payload.json

# проверка URL/DNS/health/API-key, без отправки инвентаря
ITInventAgent.exe --check --allow-send

# один полный снапшот и отправка (только осознанно, не против production)
ITInventAgent.exe --once --allow-send
```

## Известные расхождения и обязательная VM-проверка

- `snapshot_hash` в `software_inventory`/`usb_devices` стабилен, но не совпадает
  побайтово с Python из-за другой канонической формы.
- `ip_primary` — первый адрес в порядке `NetworkInterface`, порядок может
  отличаться от psutil.
- Store-приложения перечисляются через один вызов `Get-AppxPackage`.
- До rollout на VM нужно отдельно проверить: установку и обновление реального
  MSI, перезапуск службы/задачи после `1641/3010`, чтение Python-written marker,
  ACL staging-каталогов под service/system identity, rollback при неудачном MSI,
  координированную замену Python runtime и повторную загрузку прерванного пакета
  на медленном/нестабильном канале. Текущие тесты используют fabricated bytes и
  fake HTTP handler; они не выполняют `msiexec` и не являются сертификацией
  installer path.

## Inventory identity в кандидате 1.4.31

Агент хранит `Agent/inventory_identity.json` с локальным UUID v4 и исходным MAC карточки. Файл нужно сохранять при обслуживании и восстановлении; фактически наблюдаемый MAC передаётся отдельно и не выбирает карточку. Сервер хранит соответствие UUID исходному MAC и не объединяет ПК по имени или серийному номеру. Прежние записи автоматически не заполняются.

Сначала требуется обновить сервер: старый сервер не обеспечивает защиту новой identity. Конфликт UUID, изменённое оборудование, потеря ID или неподтверждённое переименование блокируют отчёт; ключ, привязанный к hostname, при переименовании по-прежнему требует перевязки. Клоны с полностью одинаковыми идентификаторами оборудования могут быть неразличимы. Испытания и новый MSI — только на изолированном стенде со снимком.

При первом создании якорь — первый допустимый MAC по прежнему правилу, не обязательно активный адаптер или MAC последнего отчёта; до миграции сверить существующую карточку. Если файл потерян после смены MAC, новый ID может создать другую карточку: автоматическая связь не гарантируется.

Откат к 1.4.30 или Python без ID после регистрации требует согласованного восстановления серверного состояния identity и локального состояния до регистрации из изолированной резервной копии. Не удаляйте ID для обхода проверки.

## Пилот WebSocket для запроса отчёта

По умолчанию канал выключен. Для пилота в веб-бэкенде и в сервисе Inventory нужно задать один и тот же `ITINV_INVENTORY_WS_PILOT_ID` — постоянный UUID зарегистрированного агента (32 строчные шестнадцатеричные цифры без дефисов). Оба процесса должны использовать одну базу PostgreSQL. На компьютере нужен индивидуальный ключ, а в сохранённом отчёте — аппаратный хэш. Не подставляйте MAC или имя ПК вместо UUID.

Сигнал прерывает ожидание очередного отклика агента. Только ответ на штатный HTTP-запрос Inventory может инициировать сбор. Успех в карточке означает, что сервер сохранил полный отчёт с идентификатором этого запроса. Сигнал и постановка отчёта в очередь не означают завершения.

Обычная сборка включает подключение при `ITINV_AGENT_REFRESH_WS_ENABLED=1` и только для точного HTTPS-пути `/api/v1/inventory`, преобразованного в WSS. Для частного удостоверяющего центра можно указать сертификат в `ITINV_AGENT_CA_BUNDLE`. Доверие ограничено соединением, имя сервера проверяется. При недоступном сертификате, `PersistState=false`, незашифрованном HTTP, параметрах запроса, фрагменте, имени пользователя или другом пути канал WSS недоступен. Перенаправления запрещены. Если ключ, регистрация или разрешения не подтверждаются, соединение закрывается; обычные heartbeat и локальный spool продолжают работать без изменений.

Для отдельной пилотной сборки свойство MSBuild `InventoryWakePilotSha256` задаёт SHA-256 от 32 ASCII-символов постоянного ID без дефисов и перевода строки (не от бинарного GUID). В сборку не передаются сам ID и ключ. Автоматический запуск возможен только для совпадающего ID с аппаратным хэшем, при штатном адресе `AgentConfig.DefaultServerUrl`, без собственного CA и после успешной отправки Inventory. Любое явно заданное значение `ITINV_AGENT_REFRESH_WS_ENABLED` имеет приоритет: `0` запрещает автозапуск. Файл настроек на ПК не переписывается. Уже установленная 1.4.34 этот механизм не поддерживает.

`agent_runtime.inventory_ws_connected` и `inventory_ws_sampled_at` описывают состояние сокета в момент подготовки отчёта, не гарантируют связь сейчас и не доказывают доставку конкретного запроса. Первый отчёт отправляется до подключения. Отсутствие этих полей означает «нет данных».

Сервер допускает не более одного активного pilot socket на процесс и только bound per-agent key, не shared key. Подключение не принимает Origin и query string. Сервер перечитывает control state и повторно проверяет UUID, hardware hash, hostname, MAC и привязку ключа перед каждым событием; при timeout повторная проверка выполняется каждые 30 секунд. Канал передаёт только фиксированные кадры `inventory.refresh` и `inventory.keepalive`; любой другой кадр или входящее сообщение недопустимы. Обновления, arbitrary commands, файлы и другие действия через этот канал не поддерживаются.

PostgreSQL `LISTEN/NOTIFY` является только hint после durable operator request. Потеря уведомления или недоступность relay не отменяет запрос: агент узнает о нём в следующем HTTP heartbeat. Внешняя связность PostgreSQL/IIS/WSS в этой локальной проверке не испытывалась; перед пилотом требуется отдельная стендовая проверка реального маршрута. Fallback без WebSocket является штатным режимом и не требует действий оператора.
