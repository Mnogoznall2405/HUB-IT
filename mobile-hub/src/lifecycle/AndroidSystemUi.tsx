import { NavigationBar, type NavigationBarStyle } from 'expo-navigation-bar';
import { usePathname } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useEffect } from 'react';
import { AppState, Keyboard, Platform } from 'react-native';

type AndroidSystemUiProps = {
  navigationBarStyle: NavigationBarStyle;
};

export function AndroidSystemUi({ navigationBarStyle }: AndroidSystemUiProps) {
  const pathname = usePathname();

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
    if (Platform.OS !== 'android') return;
    // Returning from a native window can reset the icons without changing the React theme.
    const restoreIcons = () => StatusBar.setStyle(navigationBarStyle);
    const focus = AppState.addEventListener('focus', restoreIcons);
    const frame = requestAnimationFrame(restoreIcons);
    return () => {
      cancelAnimationFrame(frame);
      focus.remove();
    };
  }, [navigationBarStyle, pathname]);

  return <NavigationBar hidden style={navigationBarStyle} />;
}
