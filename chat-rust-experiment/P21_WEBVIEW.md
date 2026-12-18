# P21. Реальное окно WebView2: lifecycle bridge v1

**PASS: 72/72 случая, 48 доставок и 24 отбрасывания C#, 0 лишних доставок.** В одном WPF-окне прошли две серии по 36 случаев с разными поколениями. На границе **120 000 мс включительно** решения C# и JS совпали. Проверка дополняет [P21_DESKTOP.md](P21_DESKTOP.md): здесь настоящие Runtime и двусторонний транспорт, а не только компиляция окна или Node.

| Возраст от целой секунды JSON | Готовое окно: дошло через broadcaster | Отдельно переданный JSON: вызов при поздней подписке |
|---|---:|---:|
| 119 999 мс | 24/24 | 24/24 |
| 120 000 мс | 24/24 | 24/24 |
| 120 001 мс | 0/24 | 0/24 |

## Что прошло через окно

- Реальный `desktop.ready` из [desktopBridge.js](../WEB-itinvent/frontend/src/lib/desktopBridge.js#L710) → `WebMessageReceived` → `DesktopBridgeProtocol.TryParseInbound` → `CreateHostReadyMessage(false, null)` → `PostWebMessageAsJson` → JS подтвердил готовность. В локальный модуль объединены исходные `desktopLifecyclePolicy.js` и `desktopBridge.js` без одной строки импорта. Страница, адаптер `IDesktopHubWindow`, управление часами и ответы с результатами тестовые. Обратная связь не добавляет ACK в продуктовый протокол.
- Серия: `resume`, `network.changed` с `available=true/false` × дробь исходной секунды `.000/.001/.750/.999` × три возраста из таблицы. Ручные часы C# и `Date.now()` только внутри страницы; возраст отсчитывается от [переданной секунды UTC](../desktop/Hub.Desktop/Interop/DesktopBridgeProtocol.cs#L382). Например, для `.750` ожидания 119 249/119 250/119 251 мс. Это проверка границы, не замер задержки IPC.
- Слева: настоящий `DesktopWindowManager` + [broadcaster](../desktop/Hub.Desktop/Lifecycle/DesktopSystemLifecycleBroadcaster.cs#L111). Сначала `Publish` при неготовом адаптере, затем сдвиг времени, **5** `NotifyBridgeReady` и повторный `Publish` того же поколения. Справа: отдельная отправка заранее сериализованного события в обход broadcaster, **в том числе просроченного**, пока нет подписчика. После сдвига часов — две последовательные подписки через [subscribeDesktopLifecycle](../WEB-itinvent/frontend/src/lib/desktopBridge.js#L1038). Повтор подписки не выдал событие второй раз. JS возвращал сырые и нормализованные сообщения и решение политики; C# проверял порядок, число, поля, `isRecoveryAttempt` и TTL. `available=false` не означает попытку восстановления.
- Дополнительно **24/24**: повторно отправили JSON с границы 120 000 мс при часах JS 120 001 мс. Активный слушатель получил событие, но `isLifecycleEventFresh` вернул `false`. Это разные этапы: [прямая диспетчеризация](../WEB-itinvent/frontend/src/lib/desktopBridge.js#L382) сама не фильтрует TTL; [контроллер](../WEB-itinvent/frontend/src/lib/desktopLifecycle.js#L124) проверяет поколение и свежесть отдельно. Контроллер, авторизацию и сетевое восстановление не запускали.

```text
Handshake OK
pass=1 cases=36 live=24 pending=24 rejected=12 lateCallbacksWithFalseTTL=12 cumulativeReplies=84
pass=2 cases=36 live=24 pending=24 rejected=12 lateCallbacksWithFalseTTL=12 cumulativeReplies=168
closed=True nav=1 resource=0 denied=0 failed=0
BrowserProcessExited pid=60816 kind=Normal
PASS
```

168 ответов — это 72 отчёта о доставке, 72 о поздней подписке и 24 о пересечении границы, а не 168 продуктовых событий.

## Изоляция и завершение

Runtime `158.0.4370.61`, SDK WebView2 `1.0.4078.44`. Перед запуском проверены ключи политик WebView2, унаследованный параметр удалённой отладки исключён только для дочернего запуска. Новый эксклюзивный `userDataFolder` на попытку, проверены фактический путь и наличие параметров у собственного браузерного процесса до навигации: `--host-resolver-rules="MAP * ~NOTFOUND"`, `--disable-background-networking`, `--no-proxy-server`, отключение фоновой синхронизации, обновления компонентов и QUIC. Без отключения защит Runtime или ОС. `WebResourceRequested` для всех контекстов и источников → 403; CSP `default-src 'none'`, скрипт только по SHA-256, `connect-src 'none'`; запрещены новые окна, загрузки, разрешения и дополнительные переходы. Запросов страницы в обработчике — 0. Это не перехват пакетов и не доказательство отсутствия любого системного фонового трафика.

Особенность Runtime: фильтр `e.Uri != "about:blank"` из `.codex_tmp/p21-desktop/WindowCompileOnly.cs:24` отменил первую навигацию. Для `NavigateToString` событие `NavigationStarting` передаёт `data:text/html;charset=utf-8;base64,…`. В успешном запуске стенд декодировал и сверил **весь** HTML с локальным оригиналом (58 399/58 399 символов). Источник загруженного документа и ответов — `about:blank`. Произвольные `data:` не разрешались.

Оба окна закрыты через `Dispose`/`Close`, оба `BrowserProcessExited` — `Normal` (83996 и 60816). После завершения проверены оба PID и процессы WebView2 по двум уникальным именам профилей: **0 активных**. Профили оставлены на диске, не используются повторно. Файлы не удалялись. Портал, его профиль, сон, смена сети, приложения и службы продакшена не задействованы.

## Локальный стенд

Только `.codex_tmp/p21-wvlocal/`: `Probe.cs`, `page.js`, `Probe.runtimeconfig.json`, `run.ps1`, `check-options.ps1` и локальные артефакты. Пути локальные, не часть продуктовой сборки. `csc` из `C:\Project\dotnet-sdk` 8.0.428, WPF .NET 8.0.34, готовые Release DLL из `.codex_tmp/p21-desktop/`. Проверено совпадение SHA-256 четырёх исходников C# с изолированной копией. При подготовке потребовалась также локальная `Microsoft.WindowsAppRuntime.dll` для инициализатора `HUB.Desktop.dll`. Сборка без NuGet/restore: 0 ошибок, два CS1701 (`PresentationFramework`, `System.Runtime`).

При наличии обеих локальных папок из корня репозитория, каждую команду — в отдельном процессе:

```powershell
pwsh -NoProfile -NonInteractive -File .codex_tmp/p21-wvlocal/run.ps1
pwsh -NoProfile -NonInteractive -File .codex_tmp/p21-wvlocal/run.ps1 -Launch
```
