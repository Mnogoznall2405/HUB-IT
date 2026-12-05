HUB Assistant Diagnostic — сборка win-x64
=========================================

Назначение:
- изолированная диагностическая установка рядом с production HUB Desktop;
- проверка OpenCode runtime, broker isolation, WebView2, сети и корпоративных политик на санкционированной тестовой станции;
- сбор исследуемых артефактов без включения диагностических возможностей в production MSI.

Состав папки:
- HUB.Desktop.exe и self-contained desktop runtime;
- opencode\artifact-manifest.json и точное содержимое opencode\runtime;
- diagnostics\HUBIT.Assistant.Preflight.exe и self-contained runtime preflight checker;
- manifests\payload-manifest.json и payload-manifest.json.sha256 с размером, SHA-256, Authenticode-статусом и источником каждого файла payload.

Отличия diagnostic MSI от production:
- product name: HUB Assistant Diagnostic;
- каталог: C:\Program Files\HUB-IT\HUB Assistant Diagnostic;
- AppUserModelID ярлыков: HUBIT.Assistant.Diagnostic;
- HUB.Desktop.UpdateRunner.exe не вкладывается;
- MSI записывает существующие machine-wide HUB Desktop policy values UpdatesEnabled=0 и AutostartMode=ForcedOff;
- Explorer taskbar-pinning policy keys не записываются.

Важно:
1. Policy key Software\Policies\HUB-IT\Desktop в текущей архитектуре клиента является machine-wide и не различает production/diagnostic исполняемые файлы. Пока diagnostic-сборка установлена, эти политики также действуют на production HUB Desktop на той же станции. Для production-разделения требуется compile-time Diagnostic flavor из D-14.
2. Нельзя переносить только HUB.Desktop.exe или HUBIT.Assistant.Preflight.exe: нужны все файлы соответствующей папки.
3. Не запускайте diagnostic kit с повышением прав без необходимости; preflight сам сообщит, какие проверки доступны без elevation.
4. Записи в payload-manifest.json — инвентаризация целостности, а не подтверждение доверия Authenticode. На момент этой сборки MSI/EXE могут быть не подписаны корпоративным сертификатом.
5. Диагностический комплект не предназначен для production update channel и не должен публиковаться в stable feed.
