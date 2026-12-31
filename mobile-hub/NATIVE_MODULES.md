# Нативные возможности HUB-IT на iOS и Android

[Реестр пакетов, версий и классов](NATIVE_AUTOLINKING.md) построен по фактическому выводу Expo Modules и React Native autolinking. В этой версии найдено **65 уникальных пакетов**, из них 55 общих и по 5 специфичных для каждой платформы. В число входят зависимости инструментов разработки. Для точного состава конкретного бинарного файла нужны его Gradle dependency report или Podfile.lock и архив Xcode.

## Сборка и совместимость

| Параметр | iPhone и iPad | Android |
| --- | --- | --- |
| Общая основа | Expo SDK 57, React Native 0.86.3, React 19.2.3, Hermes | Та же |
| Поддерживаемая версия | iOS и iPadOS 16.4 и выше | API 24 и выше, compile и target 36 |
| Идентификатор | `ru.zsgp.hubit.mobile` | `ru.zsgp.hubit.mobile` |
| Сборка | Xcode и CocoaPods на macOS либо EAS. Симулятор через профиль `ios-simulator` | JDK 17, Android SDK 36, CMake 3.22.1. ABI armeabi-v7a и arm64-v8a |
| Распространение | Внутренняя подписанная сборка, TestFlight или App Store | Внутренний preview APK, профиль production создаёт AAB |
| Навигация | `hubit://`, системный возврат и жесты приложения. Для диалога чата работает один собственный жест | `hubit://`, системная кнопка и жест возврата. HTTPS App Links включаются отдельно после проверки домена и подписи |
| Загрузка | Светлая и тёмная заставки по оформлению ОС до восстановления сохранённой темы | Тёмный начальный кадр до чтения настроек. Системная клавиатура работает в режиме resize |

Номер версии и сборки задаёт [package.json](package.json) через [mobile-version.cjs](scripts/mobile-version.cjs). Параметры генерируются из [app.config.ts](app.config.ts) и [eas.json](eas.json). Изменения Swift, Kotlin, podspec, манифеста, Expo-плагинов и нативных пакетов требуют новой нативной сборки. Expo Go не содержит мосты HUB-IT.

## Пять собственных модулей

Код находится в [modules](modules). В каждой папке `expo-module.config.json` объявляет платформы и классы, `index.ts` задаёт интерфейс JavaScript. Каталог автоподключения задан в `package.json → expo.autolinking.nativeModulesDir`. Поддержку функции проверяют по платформе и наличию метода.

| Модуль и имя моста | iOS | Android | Вызовы и поведение |
| --- | --- | --- | --- |
| [hubit-device-health](modules/hubit-device-health) · HubitDeviceHealth | Swift, Network.NWPathMonitor | Kotlin, ConnectivityManager | `getConnectivityAsync` и `onConnectivityChanged`. До первого достоверного события сеть неизвестна. При запоздалом ответе приоритет у более свежего события. Уровень связи не гарантирует доступ к API. |
| [hubit-folder-zip](modules/hubit-folder-zip) · HubitFolderZip | UIDocumentPicker, временный доступ к каталогу, NSFileCoordinator с forUploading | Системный выбор дерева документов, потоковая архивация | `pickAndZipFolderAsync`. Пределы 20 000 файлов, 1 ГиБ и ограниченная глубина вложения. Отмена не создаёт вложение. Имя для пользователя отделено от имени файла в кэше. |
| [hubit-file-preview](modules/hubit-file-preview) · HubitFilePreview | Quick Look, только доступные локальные файлы | Вместо этого системный ACTION_VIEW с временным доступом к URI | `previewAsync`. Для неподдерживаемого типа или отсутствующего Android-просмотрщика доступно меню «Поделиться». Ошибки чтения остаются видимыми. |
| [hubit-ios-push](modules/hubit-ios-push) · HubitIosPush | FirebaseCore и FirebaseMessaging ветки 12.x, ExpoModulesCore | Токен FCM предоставляет expo-notifications | `getFcmTokenAsync` принимает шестнадцатеричный APNs-токен. При отсутствии подходящей конфигурации Firebase регистрация отключается. APNs-токен не отправляется как FCM. |
| [hubit-share-intent](modules/hubit-share-intent) · HubitShareIntent | Расширение expo-sharing и App Group | ACTION_SEND и ACTION_SEND_MULTIPLE | Android выдаёт событие `onShareIntent`, методы `getPendingShareAsync`, `copySharedFilesAsync`, `discardSharedFilesAsync`, `clearPendingShareAsync`. При неполном импорте приложение сохраняет возможность повторить выбор. |

**Дополнительные методы HubitDeviceHealth на Android**

- `lowRamDevice` ограничивает декоративные эффекты на устройствах с малым объёмом памяти. `setDarkStatusBarIconsAsync` меняет контраст значков.
- `getHistoricalProcessExitInfoAsync` читает причины завершения процесса на Android 11+. При отсутствии поддержки диагностика сообщает о недоступности.
- `isIgnoringBatteryOptimizationsAsync` и `openBatteryOptimizationSettingsAsync` проверяют ограничения фона и открывают системные настройки.
- `startUpdateWorkAsync`, `getUpdateWorkAsync`, `hashUpdateAsync`, событие `onUpdateVerification` обслуживают загрузку и сверку APK. Используется AndroidX WorkManager KTX 2.9.1. На iOS встроенный установщик APK скрыт.

**Файлы и «Поделиться»**

Обе платформы ограничивают входящий набор 50 вложениями и 1 ГиБ. Android ограничивает и фактически прочитанные байты при неизвестной длине. На iOS расширение сначала сохраняет данные в общей группе, HUB проверяет размер перед второй копией в кэш. Для одноимённых файлов расширение создаёт разные каталоги. Ошибка копирования не должна вести в неполный черновик. Проверять [приём](src/share), [работу с файлами](src/files) и открытие в чате, задаче и почте.

## Внешние модули и их назначение

| Область | Пакеты и роль |
| --- | --- |
| Среда | `expo`, `expo-modules-core`, `expo-modules-jsi` (Apple), `unimodules-app-loader` обеспечивают запуск и регистрацию. `expo-application` даёт идентификаторы и версию, `expo-constants` предоставляет конфигурацию. |
| Навигация | `expo-router`, `expo-linking`, `react-native-screens` отвечают за маршруты и стек. `react-native-gesture-handler`, `react-native-safe-area-context`, `react-native-keyboard-controller` обслуживают жесты, вырезы и клавиатуру. |
| Анимация | `react-native-reanimated`, `react-native-worklets`, `lottie-react-native`, `expo-haptics`. Карточка профиля читает гравитацию с интервалом 50 мс только при показе. При уменьшении движения, потере фокуса или уходе в фон эффект отключается. |
| Оформление | `expo-asset`, `expo-font`, `expo-splash-screen`, `expo-system-ui`, `expo-status-bar`, `expo-navigation-bar`. Последний специфичен для Android. На iOS StatusBar работает через React Native, отдельная запись expo-status-bar есть только у Android. |
| Интерфейс зависимостей | `@expo/ui`, `@react-native-masked-view/masked-view`, а также Apple-пакеты `expo-symbols` и `expo-glass-effect` приходят транзитивно. Их присутствие не означает применения каждого эффекта на экранах HUB. |
| Вход и защита | `expo-secure-store` хранит защищённые значения, `expo-local-authentication` вызывает системную биометрию, `expo-crypto` обслуживает криптографические операции и UUID, `expo-screen-capture` применяется на защищаемых экранах с учётом возможностей ОС. |
| Уведомления и фон | `expo-notifications`, `expo-background-task`, `expo-task-manager`. Фоновая синхронизация и отправка очереди зависят от планировщика ОС. `expo-keep-awake` подключается транзитивно. |
| Съёмка и галерея | `expo-camera` сканирует QR, `expo-image-picker` открывает камеру и выбор фото, `expo-media-library` работает с галереей. `expo-image` отображает изображения, `expo-image-manipulator` поворачивает и сжимает. `expo-image-loader` подключается на Android. |
| Общение | `expo-audio` записывает и воспроизводит звук, `expo-video` показывает видео, `expo-contacts` работает с контактами, `expo-location` передаёт выбранную геопозицию, `expo-clipboard` копирует значения. |
| Документы | `expo-document-picker`, `expo-file-system`, `expo-sharing`, `expo-print` отвечают за выбор, кэш, обмен и печать. `expo-intent-launcher` запускает системные действия и настройки Android. |
| Встроенный веб-интерфейс | `react-native-webview` открывает OpenCode и HTML-письма. `@expo/dom-webview` входит в дерево Expo. |
| Разработка и метаданные | `expo-dev-client`, `expo-dev-launcher`, `expo-dev-menu`, `expo-dev-menu-interface`, `@expo/log-box` нужны инструментам разработки. `expo-json-utils`, `expo-manifests`, `expo-updates-interface` обслуживают метаданные SDK. Их наличие само по себе не включает OTA-обновления. |

`expo-build-properties` настраивает Gradle и CocoaPods при генерации. React Native и Hermes образуют среду выполнения. `@expo/vector-icons`, `react-native-paper`, `@react-navigation/native`, `fflate` и `qrcode` используют уже подключённые возможности или JavaScript. Отдельных записей этих пакетов в реестре мостов нет.

## Системные права и конфигурация

| Сценарий | iOS | Android |
| --- | --- | --- |
| Вход | NSFaceIDUsageDescription, Keychain | USE_BIOMETRIC, USE_FINGERPRINT, Keystore |
| Камера и звук | NSCameraUsageDescription, NSMicrophoneUsageDescription | CAMERA, RECORD_AUDIO, MODIFY_AUDIO_SETTINGS. Запись в фоне отключена |
| Фото и видео | NSPhotoLibraryUsageDescription и NSPhotoLibraryAddUsageDescription | READ_MEDIA_IMAGES, READ_MEDIA_VIDEO, READ_MEDIA_VISUAL_USER_SELECTED. До API 32 действуют READ_EXTERNAL_STORAGE и WRITE_EXTERNAL_STORAGE. READ_MEDIA_AUDIO исключено |
| Контакты | NSContactsUsageDescription | READ_CONTACTS. WRITE_CONTACTS исключено, сохранение через штатную форму |
| Геопозиция и наклон | NSLocationWhenInUseUsageDescription и NSMotionUsageDescription для наклона карточки | ACCESS_COARSE_LOCATION и ACCESS_FINE_LOCATION. Фоновая геолокация не включена |
| Сеть и оповещения | Push Notifications, UIBackgroundModes с fetch, processing и remote-notification. BGTaskSchedulerPermittedIdentifiers включает com.expo.modules.backgroundtask.processing | INTERNET, ACCESS_NETWORK_STATE, POST_NOTIFICATIONS, RECEIVE_BOOT_COMPLETED, VIBRATE. Канал по умолчанию hubit_default |
| Установка | Штатное распространение iOS | REQUEST_INSTALL_PACKAGES для обновления внутреннего APK. SYSTEM_ALERT_WINDOW исключено. Перед магазинной публикацией отдельно проверить вариант сборки и разрешения |

Это карта используемых возможностей. В итоговый AndroidManifest дополнительные записи могут добавить зависимости Gradle. Для релиза отдельно сверять merged manifest и подписанные entitlements. Разрешение NSLocalNetworkUsageDescription в конфигурации разработки добавляет Expo Dev Launcher для поиска локального сервера.

### Push и обмен данными

1. Для Android задайте путь `EXPO_GOOGLE_SERVICES_FILE` к google-services.json. Для iOS укажите `EXPO_IOS_GOOGLE_SERVICES_FILE` для GoogleService-Info.plist с правильным Bundle ID. Храните файлы вне исходников. На стороне Firebase требуется рабочая связь с APNs.
2. Для iOS подпишите приложение и расширение `ru.zsgp.hubit.mobile.expo-sharing-extension` в одной Apple Developer Team. Для обоих нужна App Group `group.ru.zsgp.hubit.mobile`. Проверьте Push Notifications у приложения и соответствие aps-environment типу подписи. Значение development при генерации не подтверждает доставку в TestFlight.
3. FirebaseMessagingAutoInitEnabled и FirebaseAppDelegateProxyEnabled выключены. Expo принимает APNs, локальный модуль передаёт его в Firebase. Серверу по `/settings/notifications/native-push-token` передаётся FCM-токен с платформой ios или android. В монорепозитории `WEB-itinvent/backend/services/native_push_service.py` формирует секцию apns и добавляет категорию для чатов и писем с действиями.
4. [Обработка событий](src/notifications/notificationNavigation.ts) читает content.data либо payload удалённого push. Идентификаторы двух источников не смешиваются. Одновременные фоновые проверки объединяются в рамках сессии. Уже отправленный сетевой запрос при выходе может завершиться, его запоздалый результат не должен записываться в новую сессию.

### Плагины и патчи

- [withHubitIosShare](plugins/withHubitIosShare.js) дополняет сгенерированный Share Extension поддержкой файлов и раздельных каталогов. После обновления Expo сверить Swift-шаблон.
- [withHubitAndroidShortcuts](plugins/withHubitAndroidShortcuts.js) добавляет фильтры SEND и SEND_MULTIPLE, ярлыки сканера QR, чата, задач и Scan Center.
- [withHubitAndroidSecurity](plugins/withHubitAndroidSecurity.js) выключает резервное копирование и открытый HTTP, регистрирует OPEN_HUBIT. [withAndroidSplashExit](plugins/withAndroidSplashExit.js) управляет уходом заставки.
- [patch-package](patches) при установке применяет три изменения. Expo Modules Core восстанавливает регистрацию Android ActivityResultLauncher. Android WebView передаёт признак основного фрейма. React Native Text применяет размер по умолчанию с учётом вложенности текста. При смене версий перепроверить все три патча.

## Как воспроизвести проверку

В каталоге `mobile-hub` используйте чистую установку с devDependencies и включённым postinstall.

```sh
npm ci
npm run native:check
npm run lint
npx jest --preset jest-expo/ios --runInBand src/notifications src/share src/files src/lifecycle
npx jest --preset jest-expo/android --runInBand src/notifications src/share src/files src/lifecycle
npx expo export --platform ios --platform android --output-dir ../mobile-export
```

[Скрипт проверки](scripts/native-inventory.cjs) сопоставляет локальные объявления с результатами autolinking, сравнивает версии и реестр, проверяет параметры Expo, сообщения о разрешениях и ограничения Android. После намеренного изменения зависимостей запустите `npm run native:check -- --write`, проверьте разницу в таблице и обновите описание. Экспорт Hermes проверяет JavaScript. Для компиляции нативной части используйте [инструкции сборки](README.md).

### Приёмка на устройствах

- На iPhone с вырезом, iPad в двух размерах окна и Android с жестами и кнопками проверьте запуск обеих тем, смену аккаунта, 2FA, отмену биометрии, уменьшение движения и возврат из фона.
- В чате прокрутите историю, откройте нужное сообщение, фото и профиль. Закройте меню касанием вне него. При возврате должны сохраниться список диалогов и его позиция. Проверьте клавиатуру и боковые отступы просмотра фото в почте.
- Примите push на закрытом, открытом и фоновом приложении. Проверьте переход, тихий режим открытого чата, ответ, смену аккаунта в процессе регистрации и повторное открытие системных настроек в двухоконном режиме.
- Передайте из другого приложения два одноимённых файла, ссылку и текст. Проверьте отмену, файл без подходящего просмотрщика, ограниченную галерею, папку ZIP с длинным именем и сбой копирования. При отказе разрешения должен оставаться доступен выход.
- Проверьте QR и камеру, голосовые сообщения, печать, передачу геопозиции и контакта, потерю сети при отправке, восстановление очереди и отсутствие повторной отправки. Для Android отдельно проверьте прогресс загрузки, сверку и установку обновления на тестовом канале.
