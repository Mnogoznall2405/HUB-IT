import * as IntentLauncher from 'expo-intent-launcher';
import { Platform } from 'react-native';
import { openAndroidVpnSettings } from './androidVpnSettings';

jest.mock('expo-intent-launcher', () => ({
  ActivityAction: {
    VPN_SETTINGS: 'android.settings.VPN_SETTINGS',
  },
  startActivityAsync: jest.fn(async () => undefined),
}));

describe('Android VPN settings', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'android' });
  });

  it('opens the system VPN list without package data or side effects', async () => {
    await expect(openAndroidVpnSettings()).resolves.toEqual({ opened: true });
    expect(IntentLauncher.startActivityAsync).toHaveBeenCalledWith('android.settings.VPN_SETTINGS');
    expect(IntentLauncher.startActivityAsync).toHaveBeenCalledTimes(1);
  });
});
