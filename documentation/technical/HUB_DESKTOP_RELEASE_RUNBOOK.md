# HUB Desktop — release runbook

## Назначение

Этот runbook описывает воспроизводимый выпуск HUB Desktop через MSI/Setup и стабильный update feed.
Web frontend, backend, авторизация, WebSocket и WebView2 profile этим процессом не публикуются и не
изменяются.

Production update feed:

```text
https://hubit.zsgp.ru/desktop-updates/stable/latest.json
https://hubit.zsgp.ru/desktop-updates/stable/<version>/HUB-Desktop-Setup-<version>-win-x64.exe
https://hubit.zsgp.ru/desktop-updates/agents/HUB-Agent-<kitId>-win-x64.zip
https://hubit.zsgp.ru/desktop-updates/agents/HUB-OCR-<kitId>-win-x64.zip
```

## Обновление без встроенного агента и OCR

Для небольшого Setup используйте `-OnDemandAgent` во всех этапах: `test-release.ps1`,
`build-installer.ps1`, `validate-release.ps1` и `publish-update.ps1`. Не поднимайте лимит Stable.
На машине сборки всё равно нужен полный комплект одной версии, включая модели OCR.
Вместе с `WEB-itinvent/frontend/public/opencode-gui` сохраняйте локальную запись сборки
`artifacts/opencode-gui/provenance.json` (схема 2). Упаковка проверяет манифест, патчи,
overlay и содержимое GUI, включая имена файлов. При несовпадении пересоберите GUI штатным
`desktop/opencode-gui/build-opencode-gui.ps1` без `-PreviewOutputRoot`, не правьте хеши вручную.
Запись сборки не предназначена для публикации. Для проверки кандидата без публикации:

```powershell
pwsh -File scripts/desktop/test-release.ps1 -Distribution Stable -OnDemandAgent
```

В MSI остаются интерфейс, `opencode/artifact-manifest.json`, `agent-package.json` и
`ocr-package.json`, но нет `opencode/runtime`. В `package` два независимых ZIP с `.sha256`.
Первый содержит только файлы исполнения агента, второй — только `ocr/**`. Сначала разверните
совместимый интерфейс портала, понимающий `opencode.packageStatus`. Публикация Desktop размещает
оба архива в `agents/` до переключения `stable/latest.json`. IIS должен выдавать их напрямую
по HTTPS без перенаправлений. Не удаляйте пакеты ранее выпущенных версий при откате или обновлении:
установленные клиенты могут обратиться к ним впервые позднее.

На чистом профиле проверьте обновление клиента без обращений к `agents/`. В разделе ассистента
без нажатия кнопок загрузки тоже нет. Выберите «Скачать ассистента», проверьте запуск и работу
с текстом без OCR. Затем выберите «Скачать OCR» и проверьте скан. Порядок установки произвольный.
После установки каждого пакета интерфейс получает новый грант. Кеш `%LOCALAPPDATA%\HUB-IT\Desktop\AgentPackages`
привязан к SHA-256 каждого ZIP: одинаковые архивы повторно не загружаются при смене версии клиента.
Метаданные и хеши берутся из установленного клиента. Проверяйте также обрыв передачи и повтор
по кнопке, повторный запуск без сети к `agents/` и отсутствие дублирующих загрузок.

Наличие каталога не означает готовность компонента. Если при проверке отсутствуют файлы
агента или нарушена их контрольная сумма, предложите повторно скачать ассистента. Для OCR
при открытии проверяются состав, размеры и манифест; полная проверка моделей отложена до
распознавания. При отсутствии или ошибке описания OCR чат остаётся доступен, но кнопку
загрузки OCR клиент не предлагает. При восстановлении компонента старая папка остаётся
на месте до проверки новой копии, после успешной замены сохраняется с суффиксом `.damaged`.
Проверьте свободное место для архива, распакованного компонента и предыдущей копии.

## Доверенная подпись manifest

- алгоритм: `RSA-PSS-SHA256`;
- `key_id`: `hubit-zsgp-ru-tls-2027-05`;
- сертификат: `CN=*.zsgp.ru`;
- thumbprint: `B3D1AF5755A8A337BB7E5F293F6411B152691348`;
- store: `Cert:\LocalMachine\My`;
- срок действия: до 23 мая 2027 года;
- public certificate встроен в `DesktopUpdateTrust.cs`;
- private key не экспортируется и не копируется в Git, package или IIS content root.

Это прикладная подпись update manifest. Она не является Authenticode. До получения Code Signing
сертификата Setup/MSI имеют ожидаемый статус `NotSigned`, а UAC показывает «Неизвестный издатель».

## Предварительные условия

1. Рабочее дерево и release scope просмотрены ответственным за выпуск.
2. Версия в `desktop/Hub.Desktop/Hub.Desktop.csproj` имеет формат `major.minor.patch`.
3. Release notes не содержат секретов, URL с query и пользовательский контент.
4. На release-машине доступны private key production TLS-сертификата и отдельная release-учётная
   запись с минимальными правами на ключ.
5. До окончания сертификата больше 30 дней.
6. IIS-каталог update feed находится вне frontend mirror/MIR-каталога.
7. Путь публикации пуст для новой версии: version folder после публикации неизменяемый.

## Локальный release gate

Из корня репозитория:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\desktop\test-release.ps1 -Distribution Stable -OnDemandAgent
```

Для повторного запуска с уже восстановленными зависимостями:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\desktop\test-release.ps1 -Distribution Stable -OnDemandAgent -NoRestore
```

Команда последовательно выполняет Desktop tests/build, проверку известных NuGet-уязвимостей,
валидацию ADMX/ADML, выбранную frontend-регрессию, production frontend build, сборку
ZIP/MSI/Setup, генерацию CycloneDX SBOM и `validate-release.ps1`. Проверка уязвимостей требует
доступа к официальному NuGet audit source и fail-closed при сетевой ошибке.

Отдельные проверки:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\desktop\inspect-msi.ps1 `
  -Path desktop\Hub.Desktop\bin\Release\net8.0-windows10.0.17763.0\win-x64\package\HUB-Desktop-<version>-win-x64.msi

powershell -ExecutionPolicy Bypass -File scripts\desktop\validate-release.ps1 -Distribution Stable -OnDemandAgent

powershell -ExecutionPolicy Bypass -File scripts\desktop\test-dependencies.ps1

powershell -ExecutionPolicy Bypass -File scripts\desktop\generate-sbom.ps1

powershell -ExecutionPolicy Bypass -File scripts\desktop\publish-update.ps1 `
  -IisUpdateRoot C:\unused `
  -ValidateSigningCertificateOnly
```

`validate-release.ps1` обязан подтвердить:

- точную версию, ProductCode и постоянный UpgradeCode MSI;
- наличие обязательных runtime-файлов;
- отсутствие `.pdb`, private keys, `.partial` и `.tmp` в publish;
- совпадение SHA-256 sidecar;
- валидный детерминированный CycloneDX 1.5 SBOM и его SHA-256 sidecar без абсолютных путей и
  маркеров секретов;
- ожидаемый Authenticode status `NotSigned` либо `Valid` после отдельного перехода на Code Signing.

### Полный комплект с OCR

Режим по умолчанию `Stable` сохраняет предел Setup 480 МиБ. Установленные
клиенты и веб-портал отклоняют манифесты с Setup больше 500 МиБ. Для
проверки полного комплекта вне канала обновлений используйте:

```powershell
.\scripts\desktop\test-release.ps1 -Distribution Offline -OpenCodeArtifactRoot '<каталог с runtime>'
.\scripts\desktop\validate-release.ps1 -Distribution Offline
```

`Offline` проверяет комплект для отдельной установки (Setup до 1 ГиБ),
а не готовность к публикации в `stable`. Режим не меняет `publish-update.ps1`,
клиентскую проверку или правила пилота. Проверяйте `Distribution` и
`SetupWithinStableLimit` в отчёте. Файлы `runtime` должны совпадать с
`desktop/opencode-shim/artifact-manifest.json`; не подменяйте манифест
контрольными суммами непроверенных файлов.

В Desktop с меткой комплекта OCR доступен без переменной окружения.
`HUB_DOCUMENTS_OCR_ENABLED=0` отключает его после перезапуска Desktop.
В сборке без метки требуется явное `1` или `true`. Без проверенного
комплекта и канала брокера OCR не включается. Подготовка рабочего
процесса выполняется при первом распознавании, не при открытии чата.

## Публикация update

Для защищённой publish-share после успешного `test-release.ps1` на той же ревизии.
При `-NoBuild` нужен уже собранный в Release `Hub.Desktop.UpdateVerifier` из этого комплекта:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\desktop\publish-update.ps1 `
  -IisUpdateRoot '\\hubit-server\hub-desktop-updates$' `
  -ReleaseNotes 'Краткое изменение 1','Краткое изменение 2' `
  -OnDemandAgent -NoBuild
```

Перед обращением к IIS publish-скрипт заново создаёт SBOM и запускает полный локальный
`validate-release.ps1`, в том числе при `-NoBuild`. Затем скрипт:

1. Проверяет production TLS-сертификат, SAN, EKU, срок, self-signed status и private key.
2. Считает размер и SHA-256 уже проверенного Setup.
3. Формирует canonical payload строгого manifest.
4. Подписывает payload отдельным минимальным signer-процессом через Windows certificate store.
5. Выполняет локальную RSA-PSS self-check.
6. Копирует Setup и version manifest во временный каталог.
7. Через `verify-update-manifest.ps1` проверяет копию Setup и подпись манифеста по встроенным
   сертификатам клиента. При несовпадении останавливается до публикации архивов и смены канала.
8. Для `-OnDemandAgent` проверяет и размещает отдельные ZIP ассистента и OCR с `.sha256`.
9. Перемещает каталог в immutable `stable/<version>`.
10. Последним атомарно заменяет `stable/latest.json`.

Уже существующий version folder скрипт не перезаписывает.

Локальный release archive должен сохранять вместе:

- Setup, MSI и portable ZIP с `.sha256`;
- `HUB-Desktop-prerequisites.json`;
- `HUB-Desktop-Policy-Templates.zip` с `.sha256`;
- `HUB-Desktop-<version>-win-x64.cdx.json` с `.sha256`;
- опубликованный `manifest.json` и release notes.

## Проверка опубликованного пакета тем же UpdateCore

```powershell
powershell -ExecutionPolicy Bypass -File scripts\desktop\verify-update-manifest.ps1 `
  -ManifestPath '<update-root>\stable\latest.json' `
  -SetupPath '<update-root>\stable\<version>\HUB-Desktop-Setup-<version>-win-x64.exe'
```

Затем проверить HTTPS без redirect:

```powershell
curl.exe -I --max-redirs 0 https://hubit.zsgp.ru/desktop-updates/stable/latest.json
curl.exe -I --max-redirs 0 https://hubit.zsgp.ru/desktop-updates/stable/<version>/HUB-Desktop-Setup-<version>-win-x64.exe
```

## Rollout

Результаты фиксируются по обязательному шаблону
[`HUB_DESKTOP_COMPATIBILITY_MATRIX.md`](./HUB_DESKTOP_COMPATIBILITY_MATRIX.md). `Not run` в
обязательной ручной строке не заменяется успешной автоматической сборкой.

1. Проверить update на 2–3 пилотных ПК.
2. Отдельно записать результат Windows 10 и Windows 11.
3. Проверить открытое, свёрнутое и скрытое в tray приложение.
4. Проверить UAC accept/cancel и Setup failure.
5. Убедиться, что сохранены WebView2 profile/session, autostart и текущий маршрут.
6. Только после этого оставить `latest.json` доступным массовой группе.

## Аварийное отключение

Убрать или переименовать только `stable/latest.json`. Не публиковать downgrade под тем же URL и не
перезаписывать version folder. Работа HUB продолжится; уже скачанный проверенный пакет может
оставаться в локальном update cache до штатной очистки.

При компрометации TLS private key одновременно выполнить аварийное отключение feed, замену/отзыв
TLS-сертификата и процедуру из `HUB_DESKTOP_UPDATE_KEY_ROTATION.md`.
