import * as IntentLauncher from 'expo-intent-launcher';
import { Platform } from 'react-native';

export type AndroidVpnSettingsResult = {
  opened: true;
};

/** Opens the system VPN list so the user can disconnect the active tunnel. */
export async function openAndroidVpnSettings(): Promise<AndroidVpnSettingsResult> {
  if (Platform.OS !== 'android') throw new Error('Android VPN settings are unavailable');
  await IntentLauncher.startActivityAsync(IntentLauncher.ActivityAction.VPN_SETTINGS);
  return { opened: true };
}
