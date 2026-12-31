import iosPush from '../../modules/hubit-ios-push';
import * as IntentLauncher from 'expo-intent-launcher';
import * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';
import * as notificationApi from '../api/notificationApi';
import * as tokenStore from '../auth/tokenStore';
import { getChatDeviceLogSnapshot, resetChatDeviceLog } from '../diagnostics/chatDeviceLog';
import {
  ensureAndroidNotificationChannels,
  handlePushTokenRotation,
  HUBIT_NOTIFICATION_CHANNEL_GROUP,
  HUBIT_MAIL_MARK_READ_ACTION,
  HUBIT_MAIL_REPLY_ACTION,
  HUBIT_MAIL_MESSAGE_CATEGORY,
  openAndroidNotificationChannelSettings,
  revokeNativePushToken,
  syncNativePushToken,
} from './nativePush';

jest.mock('../../modules/hubit-ios-push', () => ({ __esModule: true, default: { getFcmTokenAsync: jest.fn() } }));

jest.mock('expo-application', () => ({ applicationId: 'ru.zsgp.hubit.mobile' }));

jest.mock('expo-intent-launcher', () => ({ startActivityAsync: jest.fn(async () => undefined) }));

jest.mock('../api/notificationApi', () => ({
  getNativePushRuntimeStatus: jest.fn(),
  registerNativePushToken: jest.fn(),
  deleteNativePushToken: jest.fn(),
}));

const getRuntimeStatus = notificationApi.getNativePushRuntimeStatus as jest.MockedFunction<
  typeof notificationApi.getNativePushRuntimeStatus
>;
const registerToken = notificationApi.registerNativePushToken as jest.MockedFunction<
  typeof notificationApi.registerNativePushToken
>;
const deleteToken = notificationApi.deleteNativePushToken as jest.MockedFunction<
  typeof notificationApi.deleteNativePushToken
>;
const originalPlatform = Object.getOwnPropertyDescriptor(Platform, 'OS');

beforeEach(async () => {
  await resetChatDeviceLog();
  Object.defineProperty(Platform, 'OS', { configurable: true, value: 'android' });
  getRuntimeStatus.mockResolvedValue({
    enabled: true,
    configured: true,
    storage_available: true,
    project_id_present: true,
    service_account_present: true,
  });
  registerToken.mockResolvedValue({
    ok: true,
    registered: true,
    push_enabled: true,
    configured: true,
    removed: false,
  });
  deleteToken.mockResolvedValue({
    ok: true,
    registered: false,
    push_enabled: true,
    configured: true,
    removed: true,
  });
});

afterAll(() => {
  if (originalPlatform) Object.defineProperty(Platform, 'OS', originalPlatform);
});

describe('native push lifecycle', () => {
  it('keeps all HUB-IT notification channels in one Android settings group', async () => {
    await ensureAndroidNotificationChannels();

    expect(Notifications.setNotificationChannelGroupAsync).toHaveBeenCalledWith(
      HUBIT_NOTIFICATION_CHANNEL_GROUP,
      expect.objectContaining({ name: 'HUB-IT' }),
    );
    expect(Notifications.setNotificationChannelAsync).toHaveBeenCalledTimes(6);
    for (const [, channel] of (Notifications.setNotificationChannelAsync as jest.Mock).mock.calls) {
      expect(channel).toEqual(expect.objectContaining({ groupId: HUBIT_NOTIFICATION_CHANNEL_GROUP }));
    }
    expect(Notifications.setNotificationCategoryAsync).toHaveBeenCalledWith(
      HUBIT_MAIL_MESSAGE_CATEGORY,
      [
        expect.objectContaining({
          identifier: HUBIT_MAIL_REPLY_ACTION,
          textInput: expect.objectContaining({ submitButtonTitle: 'Отправить' }),
          options: expect.objectContaining({ opensAppToForeground: false }),
        }),
        expect.objectContaining({ identifier: HUBIT_MAIL_MARK_READ_ACTION }),
      ],
    );
  });

  it('replaces a rotated token and registers it with the stable device id', async () => {
    await tokenStore.setNativePushToken('fcm-old');
    const deviceId = jest.spyOn(tokenStore, 'getOrCreateClientDeviceId')
      .mockResolvedValueOnce('mobile-device-1');
    (Notifications.getDevicePushTokenAsync as jest.Mock).mockResolvedValueOnce({
      type: 'fcm',
      data: 'fcm-new',
    });

    await expect(syncNativePushToken()).resolves.toEqual({
      status: 'registered',
      message: 'Push-уведомления включены',
    });

    expect(deleteToken).toHaveBeenCalledWith('fcm-old');
    expect(registerToken).toHaveBeenCalledWith('fcm-new', 'mobile-device-1');
    await expect(tokenStore.getNativePushToken()).resolves.toBe('fcm-new');
    deviceId.mockRestore();
  });

  it('does not register a token while backend FCM is disabled', async () => {
    getRuntimeStatus.mockResolvedValueOnce({
      enabled: false,
      configured: false,
      storage_available: true,
      project_id_present: false,
      service_account_present: false,
    });

    await expect(syncNativePushToken()).resolves.toEqual({
      status: 'disabled',
      message: 'Push пока не настроен на сервере HUB-IT',
    });
    expect(registerToken).not.toHaveBeenCalled();
  });

  it('does not request an FCM token when notification permission remains denied', async () => {
    (Notifications.getPermissionsAsync as jest.Mock).mockResolvedValueOnce({ status: 'denied' });
    (Notifications.requestPermissionsAsync as jest.Mock).mockResolvedValueOnce({ status: 'denied' });

    await expect(syncNativePushToken({ requestPermission: true })).resolves.toEqual({
      status: 'denied',
      message: 'Разрешение на уведомления не выдано',
    });
    expect(Notifications.getDevicePushTokenAsync).not.toHaveBeenCalled();
  });

  it('registers only the exchanged Firebase token for an iPhone', async () => {
    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'ios' });
    (Notifications.getDevicePushTokenAsync as jest.Mock).mockResolvedValueOnce({ type: 'ios', data: 'aabbcc' });
    (iosPush!.getFcmTokenAsync as jest.Mock).mockResolvedValueOnce('fcm-iphone');
    await expect(syncNativePushToken()).resolves.toMatchObject({ status: 'registered' });
    expect(iosPush!.getFcmTokenAsync).toHaveBeenCalledWith('aabbcc');
    expect(registerToken).toHaveBeenCalledWith('fcm-iphone', expect.any(String));
    expect(Notifications.setNotificationChannelAsync).not.toHaveBeenCalled();
    expect(Notifications.setNotificationCategoryAsync).toHaveBeenCalledWith(HUBIT_MAIL_MESSAGE_CATEGORY,
      expect.arrayContaining([expect.objectContaining({
        identifier: HUBIT_MAIL_REPLY_ACTION,
        options: expect.objectContaining({ opensAppToForeground: true, isAuthenticationRequired: true }),
      })]));
  });

  it('does not send an Apple device token to the Android FCM registration endpoint', async () => {
    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'ios' });
    await handlePushTokenRotation({ type: 'ios', data: 'test-apple-device' });
    expect(getRuntimeStatus).not.toHaveBeenCalled();
    expect(registerToken).not.toHaveBeenCalled();
  });

  it('coalesces an APNs echo but keeps a changed token received during Firebase registration', async () => {
    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'ios' });
    (Notifications.getDevicePushTokenAsync as jest.Mock).mockResolvedValueOnce({ type: 'ios', data: 'aabbcc' });
    const exchange = jest.mocked(iosPush!.getFcmTokenAsync);
    let started!: () => void;
    const waiting = new Promise<void>(resolve => { started = resolve; });
    let finish!: (value: string) => void;
    exchange.mockImplementationOnce(() => new Promise(resolve => {
      finish = resolve;
      started();
    })).mockResolvedValueOnce('fcm-second');
    const sync = syncNativePushToken();
    await waiting;
    const echo = handlePushTokenRotation({ type: 'ios', data: 'aabbcc' });
    const rotation = handlePushTokenRotation({ type: 'ios', data: 'ddeeff' });
    finish('fcm-first');
    await Promise.all([sync, echo, rotation]);
    expect(registerToken.mock.calls.map(([token]) => token)).toEqual(['fcm-first', 'fcm-second']);
    await expect(tokenStore.getNativePushToken()).resolves.toBe('fcm-second');
  });

  it.each(['device-token', 'runtime', 'delete', 'register'])(
    'does not resume stale push registration after switching sessions during %s', async stage => {
      let pause!: () => void;
      const started = new Promise<void>(resolve => { pause = resolve; });
      let resume!: () => void;
      const waiting = new Promise<void>(resolve => { resume = resolve; });
      const hold = async <T>(value: T) => { pause(); await waiting; return value; };
      await tokenStore.clearNativePushToken();
      if (stage === 'device-token') {
        Object.defineProperty(Platform, 'OS', { configurable: true, value: 'ios' });
        jest.mocked(Notifications.getDevicePushTokenAsync).mockImplementationOnce(() =>
          hold({ type: 'ios' as const, data: 'aabbcc' }));
      } else if (stage === 'runtime') {
        getRuntimeStatus.mockImplementationOnce(() => hold({
          enabled: true, configured: true, storage_available: true, project_id_present: true, service_account_present: true,
        }));
      } else if (stage === 'delete') {
        await tokenStore.setNativePushToken('fcm-old');
        deleteToken.mockImplementationOnce(() => hold({
          ok: true, registered: false, push_enabled: true, configured: true, removed: true,
        }));
      } else {
        registerToken.mockImplementationOnce(() => hold({
          ok: true, registered: true, push_enabled: true, configured: true, removed: false,
        }));
      }
      const registration = stage === 'runtime'
        ? handlePushTokenRotation({ type: 'android', data: 'fcm-stale' })
        : syncNativePushToken();
      await started;
      await tokenStore.clearTokens();
      if (stage !== 'register') await tokenStore.setNativePushToken('fcm-new-session');
      resume();
      await registration;
      if (stage === 'device-token') expect(iosPush!.getFcmTokenAsync).not.toHaveBeenCalled();
      expect(deleteToken).not.toHaveBeenCalledWith('fcm-new-session');
      expect(registerToken).toHaveBeenCalledTimes(stage === 'register' ? 1 : 0);
      await expect(tokenStore.getNativePushToken()).resolves.toBe(stage === 'register' ? null : 'fcm-new-session');
    },
  );

  it.each([true, false])('shares the foreground sync with settings only in the same session (switched: %s)', async switched => {
    let start!: () => void;
    const started = new Promise<void>(resolve => { start = resolve; });
    let resume!: () => void;
    const waiting = new Promise<void>(resolve => { resume = resolve; });
    getRuntimeStatus.mockImplementationOnce(async () => {
      start();
      await waiting;
      return { enabled: true, configured: true, storage_available: true, project_id_present: true, service_account_present: true };
    });
    const foreground = syncNativePushToken({ requestPermission: false });
    await started;
    if (switched) await tokenStore.clearTokens();
    const settings = syncNativePushToken();
    resume();
    await expect(Promise.all([foreground, settings])).resolves.toMatchObject([
      { status: switched ? 'disabled' : 'registered' }, { status: 'registered' },
    ]);
    expect(Notifications.getDevicePushTokenAsync).toHaveBeenCalledTimes(switched ? 2 : 1);
    expect(registerToken).toHaveBeenCalledTimes(1);
    await syncNativePushToken({ requestPermission: false });
    expect(registerToken).toHaveBeenCalledTimes(2);
  });

  it('does not swallow an explicit permission request during a passive sync', async () => {
    (Notifications.getPermissionsAsync as jest.Mock)
      .mockResolvedValueOnce({ status: 'denied' }).mockResolvedValueOnce({ status: 'denied' });
    const [passive, explicit] = await Promise.all([
      syncNativePushToken(), syncNativePushToken({ requestPermission: true }),
    ]);
    expect(passive.status).toBe('denied');
    expect(explicit.status).toBe('registered');
    expect(Notifications.requestPermissionsAsync).toHaveBeenCalledTimes(1);
  });

  it('resolves a failed token rotation and logs only stage and status', async () => {
    jest.spyOn(tokenStore, 'getOrCreateClientDeviceId').mockResolvedValueOnce('mobile-device-9');
    registerToken.mockRejectedValueOnce(Object.assign(
      new Error('503 from hub for token fcm-rotated-secret-value'),
      { isAxiosError: true, response: { status: 503 } },
    ));

    // The AppLifecycle listener is fire-and-forget: a rejection here would be
    // an unhandled promise rejection on the JS thread.
    await expect(handlePushTokenRotation({
      type: 'fcm',
      data: 'fcm-rotated-secret-value',
    } as Parameters<typeof handlePushTokenRotation>[0])).resolves.toBeUndefined();

    const events = getChatDeviceLogSnapshot().filter((entry) => entry.e === 'push_registration');
    expect(events).toHaveLength(1);
    expect(events[0].f).toEqual({ origin: 'rotation', stage: 'register', code: 'http503' });
    const serialized = JSON.stringify(getChatDeviceLogSnapshot());
    expect(serialized).not.toContain('fcm-rotated-secret-value');
    expect(serialized).not.toContain('from hub');
  });

  it('logs a sync failure at the device-token stage with the transport code only', async () => {
    (Notifications.getDevicePushTokenAsync as jest.Mock).mockRejectedValueOnce(
      Object.assign(new Error('fetch fcm-rotated-secret-value failed: device offline'), {
        code: 'ERR_NETWORK',
      }),
    );

    const state = await syncNativePushToken();
    expect(state.status).toBe('error');

    const events = getChatDeviceLogSnapshot().filter((entry) => entry.e === 'push_registration');
    expect(events).toHaveLength(1);
    expect(events[0].f).toEqual({ origin: 'sync', stage: 'device-token', code: 'ERR_NETWORK' });
    const serialized = JSON.stringify(getChatDeviceLogSnapshot());
    expect(serialized).not.toContain('fcm-rotated-secret-value');
    expect(serialized).not.toContain('device offline');
  });

  it('revokes the backend token and removes the local copy on logout', async () => {
    await tokenStore.setNativePushToken('fcm-current');

    await expect(revokeNativePushToken()).resolves.toBe(true);
    expect(deleteToken).toHaveBeenCalledWith('fcm-current');
    await expect(tokenStore.getNativePushToken()).resolves.toBeNull();
  });

  it('opens only an allowlisted Android notification channel', async () => {
    await openAndroidNotificationChannelSettings('hubit_chat');

    expect(IntentLauncher.startActivityAsync).toHaveBeenCalledWith(
      'android.settings.CHANNEL_NOTIFICATION_SETTINGS',
      { extra: {
        'android.provider.extra.APP_PACKAGE': 'ru.zsgp.hubit.mobile',
        'android.provider.extra.CHANNEL_ID': 'hubit_chat',
      } },
    );
    await expect(openAndroidNotificationChannelSettings('external_channel')).rejects
      .toThrow('Unknown HUB-IT notification channel');
  });
});
