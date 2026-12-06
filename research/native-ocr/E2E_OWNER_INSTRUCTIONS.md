# Native OCR — инструкция владельцу для интерактивного UI E2E

Цель: полный пользовательский E2E через настоящий HUB Desktop → WebView2 → broker →
AppContainer shim → document-MCP → isolated OCR worker. Все компоненты собраны из ветки
`feat/native-ocr-hub-integration` (PR #118), включающей точный research head PR #115.

## 1. Что уже подготовлено

- Release-сборка HUB Desktop из интеграционной ветки:
  `C:\Project\HUB-IT-ocr-int\desktop\Hub.Desktop\bin\Release\net8.0-windows10.0.17763.0\win-x64\HUB.Desktop.exe`
- OpenCode kit runtime (645.7 MiB, включает OCR payload 466.3 MiB, целостность проверена —
  273/273 файлов по manifest): `C:\Project\HUB-IT-ocr-int\artifacts\opencode\runtime`
- Acceptance harness: `desktop/opencode-shim/acceptance/modelb-acceptance.js`
- OCR fixtures: `desktop/opencode-shim/acceptance/fixtures/` (fixture-text.pdf — электронный,
  fixture-scanned.pdf — скан, плюс docx/xlsx)
- Backend уже работает на `http://127.0.0.2:15176`.

## 2. Запуск тестовой сессии (владелец проекта)

Запустите PowerShell и выполните:

```powershell
C:\Project\HUB-IT-ocr-int\research\native-ocr\scripts\start-e2e-desktop.ps1
```

Скрипт выставляет переменные и запускает собранный exe:

- `HUB_DESKTOP_ENABLE_OPENCODE_DEV=1` — разрешает dev-resolution kit-артефактов из репозитория
  (без копирования 645 MiB в production layout).
- `HUB_OPENCODE_ARTIFACT_ROOT=C:\Project\HUB-IT-ocr-int\artifacts\opencode\runtime`
- `HUB_DESKTOP_WEBVIEW2_CDP_PORT=9222` — CDP-диагностика WebView2 (только loopback, development).
- `HUB_DOCUMENTS_OCR_ENABLED=1` — включает OCR feature flag **только для этой сессии**.

Если нужен прогон с выключенным OCR (feature flag OFF-сценарий) — запустите
`start-e2e-desktop.ps1 -OcrOff`.

## 3. Авторизация

В открывшемся окне HUB Desktop войдите в портал своими обычными учётными данными.
Harness не запрашивает и не сохраняет пароль — вход интерактивный, однократный.
Сессия сохраняется в user-data-folder профиля WebView2 тестового экземпляра.

## 4. Подтверждение готовности среды

После входа откройте HUB Assistant (OpenCode GUI) внутри Desktop. Затем в PowerShell:

```powershell
cd C:\Project\HUB-IT-ocr-int
node desktop/opencode-shim/acceptance/modelb-acceptance.js `
  C:\Project\ocr-research-artifacts\e2e-state.json
```

Harness подключится к CDP `http://127.0.0.1:9222`, найдёт WebView на loopback-origin
и прогонит tool-level сценарии (write-read, edit, glob, grep). Их успех подтверждает,
что цепочка GUI → broker → isolated worker жива. Дальше выполняются OCR-сценарии
(см. раздел 5). Скриншоты и correlation IDs пишутся в `C:\Project\ocr-research-artifacts\e2e-evidence\`.

## 5. OCR-специфичные сценарии (через GUI, не сервисные тесты)

После smoke-проверки — интерактивно или harness-доводкой:

1. Загрузка электронного PDF (fixture-text.pdf) — извлечение текста/таблиц.
2. Загрузка сканированного PDF (fixture-scanned.pdf) — OCR-распознавание.
3. Таблица из накладной; поиск серийного номера; mixed PDF; конкретные страницы.
4. Документ с кириллическим именем.
5. Отмена из интерфейса во время OCR.
6. Отсутствие OCR-моделей (временно переименовать models-dir в копии kit — только в копии).
7. Превышение лимита ресурсов.
8. Два независимых пользовательских запроса одновременно (два окна/сессии).
9. Feature flag OFF — OCR недоступен, обычные документы работают.

## 6. Примечания

- CDP-порт слушает только 127.0.0.1 и активируется явной development-переменной —
  в production-сборке без неё он выключен.
- 42 устаревших AppContainer-профиля (`hubit.oc1.*`, 6.9 GB) — residue тестовых прогонов;
  не удалять во время активных тестов.
