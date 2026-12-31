# HUB-IT Mobile для Android и iOS

[Нативные модули, разрешения и приёмка на устройствах](NATIVE_MODULES.md) · [Реестр пакетов, версий и классов по платформам](NATIVE_AUTOLINKING.md)

HUB-IT использует Expo SDK 57, React Native 0.86 и общий сервер `/api/v1`. На обеих платформах доступны нативные экраны, вход с 2FA, SecureStore и уведомления. Старые ссылки `/web` и `/portal` ведут в соответствующий раздел или в меню. Вкладка OpenCode открывает `/mobile/opencode` во встроенном WebView. [Карта экранов](../documentation/technical/MOBILE_HUB_NATIVE_SCREEN_MIGRATION_MAP.md).

Идентификатор приложения на обеих платформах — `ru.zsgp.hubit.mobile`. Версия и номер сборки берутся из [package.json](package.json). Android использует target/compile SDK 36. Минимальная версия iOS и iPadOS — 16.4.

## Сборка для iPhone и iPad

Для локальной нативной сборки нужны macOS, совместимый с Expo SDK 57 Xcode, CocoaPods и Node.js. Установите зависимости в `mobile-hub` командой `npm ci`. Папку `ios/` генерирует Expo из [app.config.ts](app.config.ts), локальных модулей и плагинов. Изменения в сгенерированном проекте не сохраняются при повторной генерации.

1. Для push зарегистрируйте iOS-приложение в том же проекте Firebase, что использует сервер. Перед генерацией проекта задайте `EXPO_IOS_GOOGLE_SERVICES_FILE` как путь к файлу `GoogleService-Info.plist`. В EAS используйте переменную типа file. В Firebase Cloud Messaging привяжите ключ APNs вашей команды Apple. Файл ключа и сертификаты в репозиторий не добавляйте. Без plist приложение собирается, но регистрация push недоступна.
2. Выполните `npm run prebuild:ios`, затем `npm run ios` для симулятора или `npm run ios -- --device` для устройства. После изменения плагина или plist перегенерируйте проект. Для облачной сборки симулятора есть профиль `eas build --platform ios --profile ios-simulator`. Для устройств используются профили `preview` и `production`.
3. Для подписи выберите одну Apple Developer Team для приложения и расширения `ru.zsgp.hubit.mobile.expo-sharing-extension`. Оба используют App Group `group.ru.zsgp.hubit.mobile`. Основному приложению нужны Push Notifications и фоновые режимы из сгенерированного Info.plist. Перед отправкой в App Store Connect проверьте уникальность номера сборки.
4. Для проверки без Xcode выполните `npm run lint` и `npm run export:ios`. Экспорт проверяет сборку JavaScript для Hermes. Компиляцию Swift, подключение CocoaPods и подпись проверяют в Xcode или EAS.

Сервер должен поддерживать отправку FCM с конфигурацией APNs для записей `platform=ios`. Приложение регистрирует токен Firebase. Токен APNs используется локальным модулем для связи с Firebase. Ответ из уведомления на iOS открывает приложение. Фоновая работа зависит от ограничений системы. Обновления iOS распространяются через TestFlight или App Store.

### Приёмка iOS на устройстве

- Проверьте вход после 2FA через Face ID и Touch ID, отмену системного диалога, холодный старт и смену пользователя.
- В OpenCode переключите клавиатуру на эмодзи, скройте и верните её. На iPad проверьте плавающую клавиатуру. Убедитесь, что есть выход кнопкой «Назад».
- Через «Поделиться» передайте текст, ссылку и два одноимённых документа в чат, задачу и письмо. Проверьте отмену, выбор папки в «Файлах», создание ZIP и предпросмотр вложения через Quick Look.
- Проверьте камеру, QR-коды, микрофон, галерею и отказ в разрешениях. Смените Wi‑Fi на мобильную сеть, включите авиарежим и верните подключение.
- На реальном устройстве проверьте получение push с закрытым приложением, ответ, отметку о прочтении и открытие нужного письма или чата. Повторите в сборке TestFlight.

## Установка и запуск

Требуются Node.js с npm и доступный HUB-IT backend. Для локального Android build дополнительно нужны JDK 17, Android SDK 36 и CMake 3.22.1.

```powershell
cd mobile-hub
npm ci
npm run native:check
npx expo-doctor
npx expo start
```

API по умолчанию: `https://hubit.zsgp.ru/api/v1`. Для локального backend создайте некоммитируемый `.env`:

```env
EXPO_PUBLIC_API_URL=http://10.0.2.2:8001/api/v1
EXPO_PUBLIC_NATIVE_CHAT_ENABLED=true
EXPO_PUBLIC_NATIVE_TASKS_ENABLED=true
EXPO_PUBLIC_NATIVE_NOTIFICATIONS_ENABLED=true
```

`10.0.2.2` — loopback хоста из стандартного Android Emulator. Для физического телефона укажите доступный ему HTTPS/LAN-адрес.

В Expo Go доступна только часть интерфейса. Для проверки собственных модулей, уведомлений и системного меню «Поделиться» используйте нативную development или preview сборку нужной платформы.

## Развёртывание сборки на новой машине

Клон репозитория самодостаточен: `android/` генерируется `expo prebuild`, `patches/` применяются `npm ci` через patch-package. В Git не хранятся только secrets — release keystore и `google-services.json` берутся из защищённого хранилища.

1. Машина: Windows 10/11 с включённой виртуализацией (эмулятору нужен WHPX/Hyper-V; на Windows Server и VMware-гостях без nested virtualization он не запускается), Node.js, Git.
2. `git clone https://github.com/Mnogoznall2405/HUB-IT.git` → `cd HUB-IT\mobile-hub` → `npm ci`.
3. JDK 17: `powershell -ExecutionPolicy Bypass -File scripts\install-jdk.ps1` ставит Temurin в `..\tools\jdk-*` — `build-apk.ps1` находит его сам. Либо свой JDK 17 через `HUBIT_JAVA_HOME`.
4. Android SDK: установить Android Studio (включает cmdline-tools и adb) или отдельно SDK Command-line Tools. Нужные пакеты (`sdkmanager`): `platform-tools` ≥ 37.0.1, `platforms;android-36`, `build-tools;36.0.0`, `ndk;27.1.12297006`, `cmake;3.22.1`. Путь к SDK через `HUBIT_ANDROID_SDK_ROOT` или стандартный `%LOCALAPPDATA%\Android\Sdk`.
5. `.env` — только если API не продовый (см. выше); для `https://hubit.zsgp.ru` не нужен.
6. Сборка по назначению:
   - preview с постоянной подписью — 4 переменные `HUBIT_ANDROID_*` + `npm run build:apk:local`;
   - debug для разработки — `npm run build:apk:local:debug` (release keystore не нужен);
   - APK под эмулятор — `powershell -ExecutionPolicy Bypass -File scripts\build-apk.ps1 -Local -Variant emulator -Architectures x86_64 -AllowDebugSigning`.
7. Эмулятор: `scripts\setup-android-emulator.ps1` ставит emulator + system image и создаёт AVD `HubIT_Pixel_API34`; `scripts\start-emulator-and-expo.ps1` запускает его и Metro одной командой.
8. Проверки перед пушем: `npm run lint`, `npm run test:ci`, `npx expo-doctor`.

Правки мобильного приложения коммитим и пушим в `main`; на второй машине — `git pull` и пересборка. `dist/`, `*.apk`, `android/`, `tools/` в репозиторий не попадают — артефакты сборки распространяются через preview-канал (`scripts/mobile/publish-apk.ps1`).

Preview APK регистрирует notification task в module scope: `Ответить` и `Прочитано` могут выполняться в фоне без открытия интерфейса приложения. Быстрый ответ обновляет исходный Android notification identifier, чтобы RemoteInput штатно сменился со статуса отправки на итоговый; при временной ошибке точный текст хранится в ограниченной SecureStore-очереди, а Android WorkManager повторяет безопасную синхронизацию с минимальным интервалом 15 минут. Реальная частота зависит от Doze, производителя и Force stop; поэтому background/killed сценарии обязательно проверяются на физическом устройстве.

## Приёмка на физическом Android

Если USB недоступен, для проверки DNS/TCP/сертификата/HTTP с телефона есть
отдельный [диагностический APK](connection-diagnostics/README.md). Он устанавливается
рядом с HUB-IT и позволяет отправить отчёт без входа в аккаунт.

Подключите телефон с включённым USB debugging и сначала выполните безопасную read-only проверку уже установленной версии:

```powershell
npm run smoke:device
```

Установка поверх предыдущей версии и полный clean install запускаются явно:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/device-smoke.ps1 -InstallMode Upgrade -Interactive
powershell -ExecutionPolicy Bypass -File scripts/device-smoke.ps1 -InstallMode Clean -AllowDataReset -Interactive
```

Если подключено несколько устройств, передайте `-Serial <adb-serial>`. Скрипт проверяет package/version, запуск, возврат из фона и нативные deep links, после чего проводит по ручной матрице 2FA, задач, Chat, push и почты. Отдельно фиксируются подготовка offline-списков, cache miss, восстановление плашки, Android validated network, переход в настройки батареи и серия из 20 cold-start/offline-online циклов. Обезличенный JSON со статусами `passed`, `failed` и `not_run` сохраняется в `artifacts/mobile/`: serial, credentials, токены, cookie, тексты сообщений, screenshots, logcat, SSID, IP и оператор не собираются.

## Локальная сборка APK

Автономный внутренний preview APK со встроенным JS-бандлом и постоянной release-подписью:

```powershell
$env:HUBIT_ANDROID_KEYSTORE_FILE = 'C:\secure\hubit-mobile-release.jks'
$env:HUBIT_ANDROID_KEYSTORE_PASSWORD = '<из защищённого хранилища>'
$env:HUBIT_ANDROID_KEY_ALIAS = '<alias>'
$env:HUBIT_ANDROID_KEY_PASSWORD = '<из защищённого хранилища>'
npm run build:apk:local
```

Для первоначального создания постоянного ключа и двух backup используйте `scripts/prepare-release-signing.ps1`; скрипт требует пути вне Git, не перезаписывает существующие файлы и не принимает пароль через CLI. Подробная процедура и переход с debug-preview описаны в `documentation/technical/MOBILE_HUB_APK_DISTRIBUTION.md`.

Готовый внутренний preview APK: `dist/hubit-mobile-preview.apk`. Для публикации рядом с HUB Desktop используется `scripts/mobile/publish-apk.ps1`; manifest и версионный APK размещаются под `/desktop-updates/mobile/preview/`. Preview 1.1.28 (30) опубликован 2026-09-08; внешний manifest/APK и SHA-256 проверены. Проверка установки на Android остаётся отдельной. Подробности и rollback: `documentation/technical/MOBILE_HUB_APK_DISTRIBUTION.md`.

Результат: `dist/hubit-mobile-preview.apk`; рядом создаётся `dist/hubit-mobile-preview.audit.json` с package/version, размером, SHA-256 APK, SHA-256 сертификата и режимом подписи. Сборка без четырёх `HUBIT_ANDROID_*` переменных завершается fail-fast.

Только для обновления уже установленного внутреннего debug-signed APK 1.1.3 допускается явно совместимый кандидат с тем же сертификатом:

```powershell
npm run build:apk:local:compat
```

Этот режим помечается `debug-preview`, подходит лишь для внутреннего перехода и не считается стабильным signing-каналом.

Debug APK для разработки с Metro:

```powershell
npm run build:apk:local:debug
```

Результат: `dist/hubit-mobile-debug.apk`.

Build script выполняет чистый `expo prebuild`, фиксирует совместимый Gradle 8.13 и учитывает Windows-пути с кириллицей. На Windows с не-ASCII профилем Gradle-кэш автоматически размещается в коротком игнорируемом пути `../.gradle-hub`, чтобы CMake/Ninja не упирались в лимит 260 символов. При нестандартном окружении доступны переменные:

```powershell
$env:HUBIT_JAVA_HOME = 'C:\path\to\jdk-17'
$env:HUBIT_ANDROID_SDK_ROOT = 'C:\path\to\Android\Sdk'
$env:HUBIT_GRADLE_USER_HOME = 'C:\path\to\gradle-cache'
npm run build:apk:local
```

На Windows Server используйте Android Platform-Tools 37.0.1 или новее. В 37.0.0 `adb.exe` мог завершаться с кодом `-1073741515` из-за жёсткой зависимости от отсутствующего `wlanapi.dll`; начиная с 37.0.1 библиотека загружается только при необходимости.

## EAS preview

Профиль `preview` в `eas.json` создаёт внутренний APK с production API URL. Credentials хранятся в EAS/CI, а не в Git.

```powershell
npx eas-cli login
npx eas-cli init
$env:EXPO_EAS_PROJECT_ID = '<UUID из eas init>'
npm run build:apk
npx eas-cli build:list
```

`EXPO_EAS_PROJECT_ID` передаётся в `extra.eas.projectId` при разрешении `app.config.ts`. Для CI используйте защищённый `EXPO_TOKEN`. Production-профиль собирает AAB и требует отдельной release-подписи.

## Firebase Cloud Messaging

`google-services.json` не хранится в репозитории. Перед prebuild/build передайте путь к защищённому файлу:

```powershell
$env:EXPO_GOOGLE_SERVICES_FILE = 'C:\secure\google-services.json'
npm run build:apk:local
```

Package в Firebase должен совпадать с `ru.zsgp.hubit.mobile`. Для реальной доставки также должны быть настроены backend FCM credentials и включён native push runtime. Backend этого релиза использует Alembic-миграцию `20260822_0101` и durable `app.push_outbox` для почты, задач и системных уведомлений; Chat остаётся на собственной outbox.

## Проверки

```powershell
npm run lint
npm run test:ci
npx expo install --check
npx expo-doctor
npm audit
```

Auth использует `X-Auth-Client: mobile`, Bearer JWT и `expo-secure-store`. Logout останавливает Chat reconnect, отзывает зарегистрированный push token, вызывает backend logout и очищает access/refresh token даже при сетевой ошибке.

После native login Android открывает native shell и маршрутизирует только включённые нативные модули. Клиент не передаёт auth-состояние в общий портал; одноразовая mobile-web-session создаётся только для встроенного OpenCode и ведёт строго на `/mobile/opencode` без доступа WebView к native токенам. Итоговый состав APK: [MOBILE_HUB_NATIVE_SCREEN_MIGRATION_MAP.md](../documentation/technical/MOBILE_HUB_NATIVE_SCREEN_MIGRATION_MAP.md).

При уходе с вкладки WebView закрывается. При возврате приложение получает новый одноразовый код, а историю загружает из общего OpenCode. Несохранённый ввод на странице может не сохраниться. Перед выпуском APK сначала опубликуйте веб-маршрут и проверьте на Android переход OpenCode → HTML-письмо → OpenCode.

Для Android нужен `npm ci` с обычным `postinstall`: патч `react-native-webview` передаёт `WebResourceRequest.isForMainFrame()` в проверку переходов. Без явного признака вложенного фрейма переход в интерфейс OpenCode запрещён. После изменения патча пересоберите нативное приложение.

Внутренние preview/debug APK не регистрируют `https://hubit.zsgp.ru/*` в Android URL resolver, чтобы после login/2FA не появлялся выбор «Открыть в HUB». Verified HTTPS App Links разрешено включать через `HUBIT_ANDROID_ENABLE_APP_LINKS=1` только для постоянной release-подписи после публикации совпадающего `/.well-known/assetlinks.json`.

После успешного 2FA приложение предлагает добровольно включить вход по биометрии. Это локальная разблокировка: онлайн серверная сессия всё равно проверяется через `/auth/me`/refresh, а `401/403` удаляет локальный credential. Без сети доступны только ранее загруженные GET-данные в режиме чтения; они шифруются AES-GCM ключом из биометрически защищённого SecureStore. Нативный logout очищает токены, биометрию, очереди, черновики и локальные файловые кэши независимо от доступности сети.

Локальный отчёт содержит фиксированные коды, агрегаты и короткую сводку с раздельными периодами UI/API, истории завершений Android и счётчиков push; без переписки, URL, токенов и пользовательского содержимого. На Android 11+ собственный Expo-модуль читает ограниченную системную историю завершений процесса (`ApplicationExitInfo`) и показывает ANR, Java/native crash и low-memory без description, trace, PID, токенов и пользовательского содержимого.

Подтверждённые пользователем действия в нативных Android-настройках могут вызывать только короткую системную тактильную обратную связь `selection`, `success` или `error`. Произвольные паттерны, автоматическая вибрация при загрузке/навигации и фоновые haptics не поддерживаются; текстовый статус остаётся основным для доступности.

Нативные файловые поля используют системные Android picker, chooser, камеру и галерею. Выбранные `content://` URI обрабатываются только нативными файловыми адаптерами; камера и реальные загрузки проверяются в device smoke.

Состояние сети APK получает от Android `ConnectivityManager`: поле online означает сеть с `NET_CAPABILITY_VALIDATED`, без SSID/IP и другой сетевой идентификации. Для доступа к внутренним ресурсам учитывается также connected: подключённая сеть или VPN не обязаны проходить публичную Android-проверку интернета. После недавнего успешного запроса авторизации потеря сети перепроверяется по окончании 8-секундного grace-интервала; вне этого интервала включается read-only. Более новое событие сети отменяет результат старой перепроверки. После возврата сети приложение восстанавливает офлайн-сессию с backoff. На общей странице Android-настроек можно вручную запросить ограниченный снимок: подтверждён ли интернет, транспорт и metered-режим — без SSID, IP и оператора.

Когда активный транспорт — VPN и сервер перестаёт отвечать (офлайн-режим) или отклоняет сеть, shell показывает плавающую карточку над нижней навигацией: прямой текст про отключение VPN и кнопку перехода в системные настройки VPN. Работающий через VPN сервер карточку не поднимает; скрытая вручную карточка вооружается заново только после реального восстановления связи.

Очистка снимков при выходе блокирует новые записи пользователя и дожидается выполняющихся операций хранилища перед удалением файлов и ключа. Очередь отметок прочтения изменяется последовательно; очистка инвалидирует незавершённую отправку. Карточки оборудования и публикаций изолируют состояние по пользователю и идентификатору записи, а поздние ответы загрузок отбрасываются. Аналитика задач и управление папками почты не загружают данные при известном офлайне; при возвращении сети загрузка возобновляется.

«Сохранить для офлайна» обновляет доступные пользователю списки и показывает результат для каждого раздела. В каталог оборудования входят текстовые сведения и идентификаторы для поиска по QR. Фотографии и миниатюры с сервера не скачиваются.

Новые снимки с объекта хранятся отдельно, в локальной очереди. Они отправляются автоматически при восстановлении связи в запущенном приложении или при следующем открытии с доступом к серверу. Дождитесь отправки перед выходом из учётной записи: выход очищает очередь владельца.

Там же доступна кнопка системных настроек батареи и фоновой работы HUB-IT. Приложение сначала открывает app-specific battery screen, а на несовместимых OEM-прошивках — системную карточку приложения. HUB-IT не запрашивает исключение из battery optimization автоматически: решение остаётся за пользователем и политиками устройства.

Нативный shell и рабочие экраны используют safe-area и собственный keyboard avoidance. Нижняя Android navigation bar скрывается приложением; окончательное поведение жестовой панели зависит от версии Android и проверяется на физическом устройстве.

`react-native-webview` остаётся изолированным движком содержимого: безопасное отображение HTML-писем, воспроизведение отдельных видео-вложений Chat, технический экспорт результата редактора изображения и единственный встроенный OpenCode. Почтовые, чатовые и редакторские компоненты не открывают HUB-портал, не получают web-session и не участвуют в навигации приложения; OpenCode использует отдельный мобильный маршрут, строгий same-origin navigation policy и не получает native токены или JavaScript-injection.

Фото и превью Chat отображает через `expo-image`, сохраняя постоянные файлы в существующем `hubit-attachments-v2`; повторный дисковый кэш для этих локальных файлов не создаётся. Обложки ленты и фото структуры компании используют общий `AuthenticatedRemoteImage` с дисковым кэшем `expo-image`: ключ включает пользователя и полный URL с серверной версией изображения, а локальная копия проверяется до запроса токена. Logout и «Очистить кэш файлов» очищают также память и диск `expo-image`. Этот нативный модуль требует пересборки APK. Дисковый кэш превью управляется библиотекой и может вытесняться; он не заменяет постоянное хранение черновиков или предзагрузку всех картинок для офлайна. Счётчик файлов в настройках пока учитывает существующие файловые хранилища, без размера внутреннего кэша `expo-image`.

Нативные экраны Login/2FA/биометрии, блокировки и обязательного обновления имеют TalkBack-заголовки и объявляемые ошибки. Login переводит фокус на первое пустое поле, прогресс загрузки APK объявляется как progressbar, а app-lock и updater прокручиваются при увеличенном системном шрифте. Ручная приёмка TalkBack и масштабов 100/130/200% всё равно обязательна на телефоне.

В объектах строительства и направлениях доступна вкладка «Ход работ»: просмотр сводки, плана/факта, сроков, выполнения за смену и комментариев. Дата учёта и архив запрашиваются через существующий `work-progress`, фильтр разделов применяется локально. Ссылки `?tab=work` открывают эту вкладку. Открытые данные сохраняются в зашифрованные снимки отдельно по пользователю, объекту, направлению, дате и архивному режиму. Без сети доступна сохранённая копия; общая подготовка автономного режима заранее строительные работы не загружает. Редактирование плана и журнала остаётся в веб-версии.

Фактический статус сборки и ручной приёмки: [MOBILE_HUB_PROTOTYPE_ACCEPTANCE.md](../documentation/technical/MOBILE_HUB_PROTOTYPE_ACCEPTANCE.md). Полный чек-лист: [MOBILE_HUB_CHECKLIST.md](../documentation/technical/MOBILE_HUB_CHECKLIST.md).

## Регистрация нового нативного модуля

Каждый пункт обязателен — пропуск любого звена даёт скрытый баг (маршрут открывается, но таб/навбар/deep-link ломается):

1. `app/(shell)/<module>/_layout.tsx` + `index.tsx` — route-стек модуля.
2. `app/(shell)/_layout.tsx` — `Tabs.Screen name="<module>"` (пропуск = пустой таб или падение).
3. `src/navigation/mobileNavItems.ts` — `navigationItems` (path, label, icon, permission, group) + feature-флаг `NATIVE_<MODULE>_ENABLED`.
4. `src/navigation/moduleRegistry.ts` — `hrefForPortalPath`/`openPortalPath` маппинг веб-пути → нативного.
5. `src/navigation/nativeAccountRoutes.ts` — если модуль живёт внутри account/menu области.
6. `src/navigation/systemIntent.ts` — deep-link/push destination при необходимости.
7. `hideBottomNav` паттерны в `app/(shell)/_layout.tsx` — если у модуля есть саброуты, где навбар должен прятаться.
8. Проверка: `resolveActiveBottomNavPath` подсвечивает модуль (prefix-матч саброутов уже общий) или отводит в `/menu`.

Общий выбор базы данных: `src/components/database/NativeDatabasePickerSheet.tsx` — единый bottom-sheet для всех модулей (Инвентарь, Статистика); не добавлять параллельных fullscreen-пикеров.

### Уведомление об обновлении Android

Начиная со сборки 97, после входа и разблокировки приложения обычное обновление из preview-канала появляется во всплывающем окне. Проверка выполняется при запуске, возвращении в приложение и раз в 30 минут активной работы с учётом времени последней проверки. При восстановлении сети проверка повторяется. Периодический опрос манифеста работает только в активном приложении.

«Позже» скрывает предложение этой сборки до перезапуска приложения или смены учётной записи. Скачать её можно через меню. «Свернуть» оставляет загрузку в WorkManager. После проверки размера и SHA-256 появится предложение «Установить». Подтверждение установки остаётся за пользователем в Android. Для обязательного обновления отложить установку нельзя. APK-канал не используется на iOS.

Публикация исходного кода не обновляет манифест. Для перехода со сборки 96 используйте «Меню» → «Обновление HUB-IT» после публикации совместимого APK через IIS. Новое окно станет доступно для последующих обновлений.
