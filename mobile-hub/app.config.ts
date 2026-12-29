import type { ExpoConfig } from 'expo/config';

const { buildAndroidHttpsAppLinksConfig } = require('./android-app-links.cjs') as {
  buildAndroidHttpsAppLinksConfig: (value: string | undefined) => Partial<NonNullable<ExpoConfig['android']>>;
};
const { readMobileVersionMetadata } = require('./scripts/mobile-version.cjs') as {
  readMobileVersionMetadata: () => { version: string; versionCode: number };
};

const iosGoogleServicesFile = process.env.EXPO_IOS_GOOGLE_SERVICES_FILE?.trim();
const googleServicesFile = String(process.env.EXPO_GOOGLE_SERVICES_FILE || '').trim();
const easProjectId = String(process.env.EXPO_EAS_PROJECT_ID || '').trim();
const androidHttpsAppLinks = buildAndroidHttpsAppLinksConfig(
  process.env.HUBIT_ANDROID_ENABLE_APP_LINKS,
);
const mobileVersion = readMobileVersionMetadata();
// Android draws before encrypted user preferences are available. Match the first BrandedLoader.
const androidLaunchBackground = '#0a1523';

const config: ExpoConfig = {
  name: 'HUB-IT',
  slug: 'mobile-hub',
  version: mobileVersion.version,
  orientation: 'portrait',
  scheme: 'hubit',
  userInterfaceStyle: 'automatic',
  icon: './assets/icon.png',
  ios: {
    bundleIdentifier: 'ru.zsgp.hubit.mobile',
    buildNumber: String(mobileVersion.versionCode),
    supportsTablet: true,
    ...(iosGoogleServicesFile ? { googleServicesFile: iosGoogleServicesFile } : {}),
    infoPlist: {
      CFBundleDevelopmentRegion: 'ru',
      FirebaseMessagingAutoInitEnabled: false,
      FirebaseAppDelegateProxyEnabled: false,
      NSContactsUsageDescription: 'Разрешить HUB-IT выбрать контакт для отправки в чат.',
    },
  },
  android: {
    package: 'ru.zsgp.hubit.mobile',
    versionCode: mobileVersion.versionCode,
    softwareKeyboardLayoutMode: 'resize',
    backgroundColor: androidLaunchBackground,
    ...androidHttpsAppLinks,
    permissions: [
    'android.permission.REQUEST_INSTALL_PACKAGES',
    // F-CONTACT: read-only contact picking; the expo-contacts plugin would
    // also add WRITE_CONTACTS, which we don't need.
    'android.permission.READ_CONTACTS',
  ],
    blockedPermissions: [
      'android.permission.SYSTEM_ALERT_WINDOW',
    ],
    ...(googleServicesFile ? { googleServicesFile } : {}),
    adaptiveIcon: {
      foregroundImage: './assets/adaptive-icon.png',
      backgroundColor: '#071d30',
    },
  },
  plugins: [
    'expo-router',
    './plugins/withHubitAndroidShortcuts',
    'expo-background-task',
    'expo-secure-store',
    [
      'expo-local-authentication',
      {
        faceIDPermission: 'Разрешить HUB-IT использовать биометрию для входа.',
      },
    ],
    'expo-asset',
    ['expo-font', {
      ios: { fonts: ['./assets/Manrope-Bold.ttf', './assets/Manrope-ExtraBold.ttf'] },
      android: {
        fonts: [{
          fontFamily: 'Manrope',
          fontDefinitions: [
            { path: './assets/Manrope-Bold.ttf', weight: 700 },
            { path: './assets/Manrope-ExtraBold.ttf', weight: 800 },
          ],
        }],
      },
    }],
    'expo-video',
    [
      'expo-camera',
      {
        cameraPermission: 'Разрешить HUB-IT использовать камеру для сканирования инвентарных QR-кодов.',
        recordAudioAndroid: false,
        barcodeScannerEnabled: true,
      },
    ],
    [
      'expo-audio',
      {
        microphonePermission: 'Разрешить HUB-IT записывать голосовые сообщения.',
        recordAudioAndroid: true,
        enableBackgroundRecording: false,
        enableBackgroundPlayback: false,
      },
    ],
    './plugins/withHubitIosShare',
    ['expo-sharing', {
      ios: {
        enabled: true,
        appGroupId: 'group.ru.zsgp.hubit.mobile',
        activationRule: {
          supportsText: true,
          supportsWebUrlWithMaxCount: 50,
          supportsImageWithMaxCount: 50,
          supportsMovieWithMaxCount: 50,
          supportsFileWithMaxCount: 50,
          supportsAttachmentsWithMaxCount: 50,
        },
      },
    }],
    [
      'expo-media-library',
      {
        photosPermission: 'Разрешить HUB-IT показывать и сохранять фото и видео.',
        savePhotosPermission: 'Разрешить HUB-IT сохранять вложения в галерею.',
      },
    ],
    [
      'expo-location',
      {
        locationAlwaysPermission: false,
        locationAlwaysAndWhenInUsePermission: false,
        locationWhenInUsePermission: 'Разрешить HUB-IT определять местоположение для отправки геопозиции.',
      },
    ],
    'expo-status-bar',
    [
      'expo-navigation-bar',
      {
        hidden: true,
        style: 'dark',
        enforceContrast: false,
      },
    ],
    [
      'expo-notifications',
      {
        defaultChannel: 'hubit_default',
        enableBackgroundRemoteNotifications: true,
      },
    ],
    [
      'expo-splash-screen',
      {
        image: './assets/splash.png',
        imageWidth: 220,
        resizeMode: 'contain',
        backgroundColor: '#f5f7fa',
        android: { backgroundColor: androidLaunchBackground },
      },
    ],
    [
      'expo-build-properties',
      {
        ios: {
          extraPods: [{ name: 'GoogleUtilities', modular_headers: true }],
        },
        android: {
          compileSdkVersion: 36,
          targetSdkVersion: 36,
          usesCleartextTraffic: false,
          buildArchs: ['armeabi-v7a', 'arm64-v8a'],
          enableMinifyInReleaseBuilds: true,
          enableShrinkResourcesInReleaseBuilds: true,
          networkInspector: false,
        },
      },
    ],
    './plugins/withHubitAndroidSecurity',
    './plugins/withAndroidSplashExit',
  ],
  extra: {
    apiUrl: process.env.EXPO_PUBLIC_API_URL || 'https://hubit.zsgp.ru/api/v1',
    webUrl: process.env.EXPO_PUBLIC_WEB_URL || 'https://hubit.zsgp.ru',
    ...(easProjectId ? { eas: { projectId: easProjectId } } : {}),
  },
};

export default config;
