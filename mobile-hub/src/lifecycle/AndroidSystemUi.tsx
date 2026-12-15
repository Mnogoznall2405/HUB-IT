import { NavigationBar, type NavigationBarStyle } from 'expo-navigation-bar';
import HubitDeviceHealthModule from '../../modules/hubit-device-health';
import { useEffect } from 'react';
import { AppState, Keyboard, Platform } from 'react-native';

type AndroidSystemUiProps = {
  navigationBarStyle: Extract<NavigationBarStyle, 'light' | 'dark'>;
};

export function AndroidSystemUi({ navigationBarStyle }: AndroidSystemUiProps) {
  useEffect(() => {
    if (Platform.OS !== 'android') return undefined;
    const hideNavigationBar = () => {
      NavigationBar.setHidden(true);
    };

    hideNavigationBar();
    const appStateSubscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') hideNavigationBar();
    });
    const keyboardSubscription = Keyboard.addListener('keyboardDidHide', hideNavigationBar);

    return () => {
      appStateSubscription.remove();
      keyboardSubscription.remove();
    };
  }, []);

  useEffect(() => {
    if (Platform.OS !== 'android' || Platform.Version < 30) return;
    // A native dialog can leave the activity with dark icons even after Expo restores its style.
    const restoreIcons = () => {
      void HubitDeviceHealthModule?.setDarkStatusBarIconsAsync?.(navigationBarStyle === 'dark')
        .catch(() => undefined);
    };
    const focus = AppState.addEventListener('focus', restoreIcons);
    const frame = requestAnimationFrame(restoreIcons);
    return () => {
      cancelAnimationFrame(frame);
      focus.remove();
    };
  }, [navigationBarStyle]);

  return <NavigationBar hidden style={navigationBarStyle} />;
}
