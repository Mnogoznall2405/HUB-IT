# Подключение нативных пакетов HUB-IT

Сгенерировано командой `npm run native:check -- --write`. [Назначение и настройка](NATIVE_MODULES.md).

Expo обозначает подключение через Expo Modules, RN через React Native CLI. Классы перечислены без пространства имён. «—» означает отсутствие регистрации на данной платформе. Пакеты разработки могут отсутствовать в релизном бинарном файле.

| Пакет | Версия | Зависимость | iOS | Android |
| --- | --- | --- | --- | --- |
| @expo/dom-webview | 57.0.1 | вложенная | DomWebViewModule, Expo | DomWebViewModule, Expo |
| @expo/log-box | 57.0.4 | вложенная | Expo | Expo |
| @expo/ui | 57.0.15 | вложенная | Expo, ExpoUIModule | Expo, ExpoUIModule |
| @react-native-masked-view/masked-view | 0.3.2 | вложенная | RN | RN |
| expo | 57.0.19 | прямая | Expo, ExpoFetchModule, RN | Expo, ExpoFetchModule, RN |
| expo-application | 57.0.2 | прямая | ApplicationModule, Expo | ApplicationModule, Expo |
| expo-asset | 57.0.16 | прямая | AssetModule, Expo | AssetModule, Expo |
| expo-audio | 57.0.4 | прямая | AudioModule, Expo | AudioModule, Expo |
| expo-background-task | 57.0.15 | прямая | BackgroundTaskAppDelegateSubscriber, BackgroundTaskModule, Expo | BackgroundTaskModule, Expo |
| expo-camera | 57.0.4 | прямая | CameraViewModule, Expo | CameraViewModule, Expo |
| expo-clipboard | 57.0.1 | прямая | ClipboardModule, Expo | ClipboardModule, Expo |
| expo-constants | 57.0.17 | прямая | ConstantsModule, Expo | ConstantsModule, Expo |
| expo-contacts | 57.0.6 | прямая | ContactAccessButtonModule, ContactsModule, ContactsNextModule, Expo | ContactsModule, ContactsNextModule, Expo |
| expo-crypto | 57.0.2 | прямая | AesCryptoModule, CryptoModule, Expo | AesCryptoModule, CryptoModule, Expo |
| expo-dev-client | 57.0.19 | прямая | Expo | Expo |
| expo-dev-launcher | 57.0.20 | вложенная | DevLauncherModule, Expo (debug), ExpoDevLauncherAppDelegateSubscriber, ExpoDevLauncherReactDelegateHandler | Expo, ExpoDevLauncherModule |
| expo-dev-menu | 57.0.18 | вложенная | DevMenuModule, DevMenuPreferences, Expo (debug) | DevMenuModule, Expo |
| expo-dev-menu-interface | 57.0.0 | вложенная | Expo | Expo |
| expo-document-picker | 57.0.1 | прямая | DocumentPickerModule, Expo | DocumentPickerModule, Expo |
| expo-file-system | 57.0.6 | прямая | Expo, FileSystemBackgroundSessionHandler, FileSystemLegacyModule, FileSystemModule | Expo, FileSystemLegacyModule, FileSystemModule |
| expo-font | 57.0.3 | прямая | Expo, FontLoaderModule, FontUtilsModule | Expo, FontLoaderModule, FontUtilsModule |
| expo-glass-effect | 57.0.1 | вложенная | Expo, GlassEffectModule | — |
| expo-haptics | 57.0.2 | прямая | Expo, HapticsModule | Expo, HapticsModule |
| expo-image | 57.0.5 | прямая | Expo, ImageModule | Expo, ExpoImageModule |
| expo-image-loader | 57.0.1 | вложенная | — | Expo |
| expo-image-manipulator | 57.0.15 | прямая | Expo, ImageManipulatorModule | Expo, ImageManipulatorModule |
| expo-image-picker | 57.0.15 | прямая | Expo, ImagePickerModule | Expo, ImagePickerModule |
| expo-intent-launcher | 57.0.1 | прямая | — | Expo, IntentLauncherModule |
| expo-json-utils | 57.0.2 | вложенная | Expo | Expo |
| expo-keep-awake | 57.0.1 | вложенная | Expo, KeepAwakeModule | Expo, KeepAwakeModule |
| expo-linking | 57.0.9 | прямая | Expo, ExpoLinkingModule, LinkingAppDelegateSubscriber | Expo, ExpoLinkingModule |
| expo-local-authentication | 57.0.2 | прямая | Expo, LocalAuthenticationModule | Expo, LocalAuthenticationModule |
| expo-location | 57.0.20 | прямая | Expo, LocationModule | Expo, LocationModule |
| expo-manifests | 57.0.2 | вложенная | Expo | Expo |
| expo-media-library | 57.0.5 | прямая | Expo, MediaLibraryModule, MediaLibraryNextModule | Expo, MediaLibraryModule, MediaLibraryNextModule |
| expo-modules-core | 57.0.15 | вложенная | Expo | Expo |
| expo-modules-jsi | 57.0.7 | вложенная | Expo | — |
| expo-navigation-bar | 57.0.2 | прямая | — | Expo, NavigationBarModule |
| expo-notifications | 57.0.16 | прямая | BackgroundModule, BadgeModule, CategoriesModule, EmitterModule, Expo, HandlerModule, NotificationsAppDelegateSubscriber, PermissionsModule, PresentationModule, PushTokenModule, SchedulerModule, ServerRegistrationModule | AndroidXNotificationsChannelsProvider, BadgeModule, Expo, ExpoBackgroundNotificationTasksModule, ExpoNotificationCategoriesModule, ExpoNotificationPresentationModule, NotificationChannelGroupManagerModule, NotificationChannelManagerModule, NotificationPermissionsModule, NotificationScheduler, NotificationsEmitter, NotificationsHandler, PushTokenModule, ServerRegistrationModule, TopicSubscriptionModule |
| expo-print | 57.0.1 | прямая | Expo, ExpoPrintModule | Expo, PrintModule |
| expo-router | 57.0.18 | прямая | Expo, ExpoHeadAppDelegateSubscriber, ExpoHeadModule, LinkPreviewNativeModule, RouterToolbarModule | Expo, ExpoRouterModule |
| expo-screen-capture | 57.0.2 | прямая | Expo, ScreenCaptureModule | Expo, ScreenCaptureModule |
| expo-secure-store | 57.0.3 | прямая | Expo, SecureStoreModule | Expo, SecureStoreModule |
| expo-sharing | 57.0.17 | прямая | Expo, SharingModule | Expo, SharingModule |
| expo-splash-screen | 57.0.8 | прямая | Expo, SplashScreenAppDelegateSubscriber, SplashScreenModule | Expo, SplashScreenModule |
| expo-status-bar | 57.0.1 | прямая | — | Expo |
| expo-symbols | 57.0.2 | вложенная | Expo, SymbolModule | — |
| expo-system-ui | 57.0.3 | прямая | Expo, ExpoSystemUIModule | Expo, SystemUIModule |
| expo-task-manager | 57.0.15 | прямая | Expo, TaskManagerAppDelegateSubscriber, TaskManagerModule | Expo, TaskManagerModule |
| expo-updates-interface | 57.0.2 | вложенная | Expo | Expo |
| expo-video | 57.0.3 | прямая | Expo, VideoModule | Expo, VideoModule |
| hubit-device-health | 1.0.0 | свой | Expo, HubitDeviceHealthModule | Expo, HubitDeviceHealthModule |
| hubit-file-preview | 1.0.0 | свой | Expo, HubitFilePreviewModule | — |
| hubit-folder-zip | 1.0.0 | свой | Expo, HubitFolderZipModule | Expo, HubitFolderZipModule |
| hubit-ios-push | 1.0.0 | свой | Expo, HubitIosPushModule | — |
| hubit-share-intent | 1.0.0 | свой | — | Expo, HubitShareIntentModule |
| lottie-react-native | 7.3.8 | прямая | RN | RN |
| react-native-gesture-handler | 2.32.0 | прямая | RN | RN |
| react-native-keyboard-controller | 1.21.9 | прямая | RN | RN |
| react-native-reanimated | 4.5.1 | прямая | RN | RN |
| react-native-safe-area-context | 5.7.0 | прямая | RN | RN |
| react-native-screens | 4.26.2 | прямая | RN | RN |
| react-native-webview | 13.16.1 | прямая | RN | RN |
| react-native-worklets | 0.10.1 | прямая | RN | RN |
| unimodules-app-loader | 57.0.1 | вложенная | Expo | Expo |
